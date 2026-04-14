/**
 * loom-phase: Run phase agents (brainstorm → decompose).
 *
 * Lifecycle: validate transition → spawn subagent via SDK → parse artifacts
 * from response → advance phase in state → return summary.
 *
 * Replaces Claude Code's PreToolUse (validate-phase-order) + SubagentStop
 * (advance-phase) hooks with a single tool call.
 */

import { tool } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { readFileSync, existsSync } from "node:fs"
import { StateManager, initializeState, findFile } from "./lib/state"
import { STATE_PATH, PHASE_AGENT_MAP, VALID_TRANSITIONS, CLARIFY_THRESHOLD, KNOWN_AGENTS, PHASE_ORDER } from "./lib/config"
import { validatePhaseTransition, resolveTransition, countMarkers, detectPhase } from "./lib/validators"
import { parsePhaseArtifacts, parseFilesModified } from "./lib/parsers"
import type { Phase, TaskGraph, SkipFlags, Task, WaveGate } from "./lib/types"

// --- Agent name → phase mapping ---

const PHASE_TO_AGENT: Record<string, string> = {
  brainstorm: "loom-brainstorm",
  specify: "loom-specify",
  clarify: "loom-clarify",
  architecture: "loom-architect",
  "plan-alignment": "loom-plan-alignment",
  decompose: "loom-decompose",
}

// --- Template loading ---

function loadTemplate(templateName: string, worktree: string): string | null {
  // Templates live in references/phase-templates/ under the loom config dir
  // The worktree for tools is the project root; templates are in the loom config dir
  // We search relative to this tool file's location
  const candidates = [
    `${worktree}/.opencode/references/phase-templates/${templateName}.md`,
    `${worktree}/references/phase-templates/${templateName}.md`,
    // OPENCODE_CONFIG_DIR-based path (loom's own dir)
    `${process.env.OPENCODE_CONFIG_DIR ?? ""}/references/phase-templates/${templateName}.md`,
  ]
  for (const p of candidates) {
    if (p && existsSync(p)) {
      try {
        return readFileSync(p, "utf-8")
      } catch {
        // continue
      }
    }
  }

  // Fallback: look relative to this file (tools/loom-phase.ts → ../references/)
  const toolDir = new URL(".", import.meta.url).pathname
  const fallback = `${toolDir}/../references/phase-templates/${templateName}.md`
  if (existsSync(fallback)) {
    try {
      return readFileSync(fallback, "utf-8")
    } catch {
      // continue
    }
  }
  return null
}

function substituteVars(template: string, vars: Record<string, string>): string {
  let result = template
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{${key}}`, value)
  }
  return result
}

// Detect unsubstituted template variables (anti-spoofing from original)
function hasUnsubstituted(text: string): string | null {
  const match = text.match(/\{(feature_description|date_slug|spec_file_path|plan_file_path|spec_dir|prior_context|marker_count|task_id|wave|agent_type|dependencies|task_description|spec_anchors_formatted|plan_context|file_list)\}/)
  return match ? match[0] : null
}

// --- Task graph validation for decompose output ---

function validateDecomposeOutput(raw: string): { valid: boolean; tasks?: Task[]; plan_title?: string; error?: string } {
  let parsed: Record<string, unknown>
  try {
    // Strip markdown code fences if present
    const cleaned = raw.replace(/^```(?:json)?\s*\n?/m, "").replace(/\n?```\s*$/m, "").trim()
    parsed = JSON.parse(cleaned) as Record<string, unknown>
  } catch (e) {
    return { valid: false, error: `Invalid JSON: ${(e as Error).message}` }
  }

  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    return { valid: false, error: "Missing or empty 'tasks' array" }
  }

  const tasks = parsed.tasks as Record<string, unknown>[]
  const ids = new Set<string>()
  const errors: string[] = []

  for (const t of tasks) {
    if (typeof t.id !== "string" || !/^T\d+$/.test(t.id)) {
      errors.push(`Invalid task id: ${JSON.stringify(t.id)}`)
      continue
    }
    if (ids.has(t.id)) errors.push(`Duplicate task id: ${t.id}`)
    ids.add(t.id)

    if (typeof t.description !== "string" || !t.description.trim()) errors.push(`${t.id}: missing description`)

    // Known agent check (matches original validate-task-graph.ts:82)
    if (typeof t.agent !== "string" || !t.agent.trim()) {
      errors.push(`${t.id}: missing agent`)
    } else if (!KNOWN_AGENTS.has(t.agent as string)) {
      errors.push(`${t.id}: unknown agent '${t.agent}'`)
    }

    if (typeof t.wave !== "number" || t.wave < 1) errors.push(`${t.id}: invalid wave (must be >= 1)`)
    if (!Array.isArray(t.depends_on)) errors.push(`${t.id}: missing depends_on array`)
    else {
      for (const dep of t.depends_on as string[]) {
        // Self-dependency check (matches original validate-task-graph.ts:95)
        if (dep === t.id) {
          errors.push(`${t.id}: self-dependency`)
          continue
        }
        const depTask = tasks.find((other) => other.id === dep)
        if (!depTask) {
          // Dep not found — will be caught below in final pass
        } else if (typeof depTask.wave === "number" && typeof t.wave === "number" && depTask.wave >= t.wave) {
          errors.push(`${t.id}: dependency ${dep} is in wave ${depTask.wave} (must be < ${t.wave})`)
        }
      }
    }
  }

  // Verify all deps exist
  for (const t of tasks) {
    for (const dep of (t.depends_on as string[]) ?? []) {
      if (dep !== t.id && !ids.has(dep)) errors.push(`${t.id}: dependency ${dep} not found in tasks`)
    }
  }

  // Wave contiguity check — waves must be consecutive 1,2,3 not 1,3,5
  // (matches original validate-task-graph.ts:120-128)
  const waves = [...new Set(tasks.map((t) => t.wave as number))]
    .filter((w): w is number => typeof w === "number" && Number.isInteger(w))
    .sort((a, b) => a - b)
  for (let i = 1; i < waves.length; i++) {
    if (waves[i] !== waves[i - 1] + 1) {
      errors.push(`Wave gap: ${waves[i - 1]} → ${waves[i]} (waves must be contiguous)`)
    }
  }

  if (errors.length > 0) {
    return { valid: false, error: `Task graph validation errors:\n${errors.join("\n")}` }
  }

  return {
    valid: true,
    tasks: tasks.map((t) => ({
      id: t.id as string,
      description: t.description as string,
      agent: t.agent as string,
      wave: t.wave as number,
      status: "pending" as const,
      depends_on: (t.depends_on as string[]) ?? [],
      spec_anchors: (t.spec_anchors as string[]) ?? [],
      new_tests_required: t.new_tests_required as boolean | undefined,
    })),
    plan_title: typeof parsed.plan_title === "string" ? parsed.plan_title : undefined,
  }
}

// --- Build initial wave gates from tasks ---

function buildWaveGates(tasks: Task[]): Record<string, WaveGate> {
  const waves = [...new Set(tasks.map((t) => t.wave))].sort((a, b) => a - b)
  const gates: Record<string, WaveGate> = {}
  for (const w of waves) {
    gates[String(w)] = { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: false }
  }
  return gates
}

// --- Main tool ---

export default tool({
  description: [
    "Run a loom phase agent (brainstorm, specify, clarify, architecture, plan-alignment, decompose).",
    "Validates phase transition, spawns the agent via SDK, parses artifacts, advances state.",
    "Use 'init' action to initialize loom state before first phase.",
  ].join(" "),
  args: {
    action: tool.schema
      .enum(["init", "run"])
      .describe("'init' to create state file, 'run' to execute a phase agent"),
    phase: tool.schema
      .enum(["brainstorm", "specify", "clarify", "architecture", "plan-alignment", "decompose"])
      .optional()
      .describe("Phase to run (required for 'run' action)"),
    prompt: tool.schema.string().optional().describe("Prompt to send to the phase agent (template variables will be auto-substituted)"),
    feature_description: tool.schema.string().optional().describe("Feature description (for init and template substitution)"),
    date_slug: tool.schema.string().optional().describe("Date slug for spec/plan dirs (e.g. 2025-01-29-user-auth)"),
    skip_brainstorm: tool.schema.boolean().optional().describe("Skip brainstorm phase"),
    skip_specify: tool.schema.boolean().optional().describe("Skip brainstorm+specify+clarify phases (requires existing spec)"),
    skip_clarify: tool.schema.boolean().optional().describe("Skip clarify phase"),
    skip_plan_alignment: tool.schema.boolean().optional().describe("Skip plan-alignment phase"),
    prior_context: tool.schema.string().optional().describe("Prior context for brainstorm phase"),
    gap_report_context: tool.schema.string().optional().describe("Gap report from plan-alignment to append to architecture prompt"),
  },
  async execute(args, context) {
    const { action } = args

    // ============================================================
    // INIT: Create state file
    // ============================================================
    if (action === "init") {
      if (StateManager.fromDefault()) {
        return "ERROR: Loom state already exists. Use loom-control to abort/complete first."
      }

      const specDir = args.date_slug
        ? `.claude/specs/${args.date_slug}`
        : ".claude/specs"

      const flags: SkipFlags = {
        skipBrainstorm: args.skip_brainstorm,
        skipSpecify: args.skip_specify,
        skipClarify: args.skip_clarify,
        skipPlanAlignment: args.skip_plan_alignment,
      }

      try {
        const sm = initializeState(flags, specDir)
        const state = sm.load()
        return [
          "Loom state initialized.",
          `Current phase: ${state.current_phase}`,
          `Skipped phases: ${state.skipped_phases.length > 0 ? state.skipped_phases.join(", ") : "none"}`,
          state.spec_file ? `Spec file: ${state.spec_file}` : "",
          `State file: ${sm.getPath()}`,
        ].filter(Boolean).join("\n")
      } catch (e) {
        return `ERROR: ${(e as Error).message}`
      }
    }

    // ============================================================
    // RUN: Execute a phase agent
    // ============================================================
    const { phase, feature_description, date_slug } = args
    if (!phase) return "ERROR: 'phase' is required for 'run' action."

    // Load state
    const sm = StateManager.fromDefault()
    if (!sm) return "ERROR: No loom state found. Run 'init' first."
    const state = sm.load()

    // Validate transition
    const targetPhase = phase as Phase

    // Guard: skip if phase already advanced past this one
    // (matches original advance-phase.ts:98-105 — prevents re-advancing on late events)
    const currentIdx = PHASE_ORDER.indexOf(state.current_phase)
    const targetIdx = PHASE_ORDER.indexOf(targetPhase)
    if (targetIdx >= 0 && currentIdx > targetIdx) {
      return `SKIP: Phase '${targetPhase}' already past (current: ${state.current_phase}).`
    }

    const validation = validatePhaseTransition(state.current_phase, targetPhase, {
      skipped_phases: state.skipped_phases,
      phase_artifacts: state.phase_artifacts,
      spec_file: state.spec_file,
      plan_file: state.plan_file,
      spec_dir: state.spec_dir,
    })

    if (!validation.allowed) {
      return `DENIED: ${validation.message}`
    }

    // Resolve agent name
    const agentName = PHASE_TO_AGENT[phase]
    if (!agentName) return `ERROR: No agent mapped for phase '${phase}'.`

    // Build prompt from template + user prompt
    let prompt = args.prompt ?? ""
    const templateName = `phase-${phase === "plan-alignment" ? "plan-alignment" : phase}`

    // If no custom prompt, try loading template
    if (!prompt.trim()) {
      const template = loadTemplate(templateName, context.worktree)
      if (template) {
        const vars: Record<string, string> = {
          feature_description: feature_description ?? "(feature description not provided)",
          date_slug: date_slug ?? new Date().toISOString().split("T")[0] + "-feature",
          prior_context: args.prior_context ?? "",
          spec_file_path: state.spec_file ?? state.phase_artifacts.specify ?? "",
          plan_file_path: state.plan_file ?? state.phase_artifacts.architecture ?? "",
          spec_dir: state.spec_dir ?? ".claude/specs",
          marker_count: "",
        }

        // Compute marker count for clarify
        if (phase === "clarify" && vars.spec_file_path) {
          const markers = countMarkers(vars.spec_file_path)
          vars.marker_count = String(markers)
        }

        prompt = substituteVars(template, vars)

        // Append gap report context for architecture re-run
        if (phase === "architecture" && args.gap_report_context) {
          prompt += `\n\n---\n\n## Gap Report (from plan-alignment)\n\n${args.gap_report_context}`
        }
      } else {
        // Minimal fallback prompt
        prompt = `Run the ${phase} phase for: ${feature_description ?? "(no description)"}. Follow loom orchestration rules.`
      }
    }

    // Validate no unsubstituted template variables
    const unsub = hasUnsubstituted(prompt)
    if (unsub) {
      return `ERROR: Unsubstituted template variable ${unsub} in prompt. Provide the required argument.`
    }

    // --- Spawn agent via SDK ---
    const client = createOpencodeClient({
      baseUrl: `http://localhost:${process.env.OPENCODE_PORT ?? "4096"}`,
    })

    let sessionId: string
    try {
      const session = await client.session.create({
        body: { title: `loom: ${phase}` },
      })
      sessionId = session.data!.id
    } catch (e) {
      return `ERROR: Failed to create session: ${(e as Error).message}`
    }

    let responseText = ""
    try {
      const result = await client.session.prompt({
        path: { id: sessionId },
        body: {
          parts: [{ type: "text", text: prompt }],
          agent: agentName,
        },
      })
      // Extract text from response parts
      const parts = (result as any).data?.parts ?? (result as any).parts ?? []
      for (const part of parts) {
        if (part.type === "text" && part.text) {
          responseText += part.text + "\n"
        }
      }
      if (!responseText.trim()) {
        // Try alternative response shapes
        const info = (result as any).data?.info ?? (result as any).info
        if (info?.content) {
          responseText = typeof info.content === "string"
            ? info.content
            : JSON.stringify(info.content)
        }
      }
    } catch (e) {
      return `ERROR: Agent '${agentName}' failed: ${(e as Error).message}`
    }

    // --- Parse messages for artifacts (Write tool calls → spec_file, plan_file) ---
    let specFile = state.spec_file
    let planFile = state.plan_file

    try {
      const messages = await client.session.messages({ path: { id: sessionId } })
      const messageList = (messages as any).data ?? messages ?? []
      for (const msg of messageList) {
        const parts = msg.parts ?? []
        for (const part of parts) {
          if (part.type === "tool-invocation" && (part.toolName === "write" || part.toolName === "Write")) {
            const filePath = part.args?.filePath ?? part.args?.file_path
            if (typeof filePath === "string") {
              if (filePath.includes(".claude/specs/") && filePath.endsWith("/spec.md")) {
                specFile = filePath
              }
              if (filePath.includes(".claude/plans/") && filePath.endsWith(".md")) {
                planFile = filePath
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal: artifacts can be detected via other means
    }

    // Also try extracting from response text (agents often report file paths)
    const specMatch = responseText.match(/(?:spec|specification).*?:\s*`?([^\s`]+spec\.md)/i)
    if (specMatch && !specFile) specFile = specMatch[1]
    const planMatch = responseText.match(/(?:plan|architecture).*?:\s*`?([^\s`]+\.md)/i)
    if (planMatch && !planFile && planMatch[1].includes(".claude/plans/")) planFile = planMatch[1]

    // --- Advance phase in state ---
    const transition = resolveTransition(targetPhase, {
      ...state,
      spec_file: specFile,
      plan_file: planFile,
    })

    // Note: artifact path is set later from resolveTransition() result.
    // For decompose, we set it immediately since the transition is handled inline.
    const updates: Partial<TaskGraph> = {
      spec_file: specFile,
      plan_file: planFile,
      updated_at: new Date().toISOString(),
    }

    // Handle decompose phase: parse task graph from response
    if (phase === "decompose") {
      const decompose = validateDecomposeOutput(responseText)
      if (!decompose.valid) {
        // Don't advance phase on invalid decompose output
        return [
          `Phase '${phase}' completed but task graph validation failed:`,
          decompose.error,
          "",
          "Re-run the decompose phase to get valid output.",
        ].join("\n")
      }

      await sm.update((s) => ({
        ...s,
        ...updates,
        phase_artifacts: {
          ...s.phase_artifacts,
          [targetPhase]: "task_graph",
        },
        current_phase: "execute" as Phase,
        tasks: decompose.tasks!,
        current_wave: 1,
        executing_tasks: [],
        plan_title: decompose.plan_title ?? s.plan_title,
        wave_gates: buildWaveGates(decompose.tasks!),
      }))

      return [
        `Phase 'decompose' completed successfully.`,
        `Tasks: ${decompose.tasks!.length}`,
        `Waves: ${Math.max(...decompose.tasks!.map((t) => t.wave))}`,
        `Plan title: ${decompose.plan_title ?? "(none)"}`,
        `State advanced to: execute (wave 1)`,
        "",
        "Next: Create GitHub issue, then execute wave 1 tasks using loom-impl.",
      ].join("\n")
    }

    // Normal phase advancement
    if (transition) {
      const nextPhase = transition.nextPhase
      const artifact = transition.artifact

      // Handle skipClarify auto-detection
      const skipClarify = transition.skipClarify && !state.skipped_phases.includes("clarify")
      const newSkipped = skipClarify
        ? [...state.skipped_phases, "clarify" as Phase]
        : state.skipped_phases

      await sm.update((s) => ({
        ...s,
        ...updates,
        phase_artifacts: {
          ...s.phase_artifacts,
          [targetPhase]: artifact,
        },
        current_phase: nextPhase,
        skipped_phases: newSkipped,
      }))

      const summary = [
        `Phase '${phase}' completed successfully.`,
        specFile ? `Spec file: ${specFile}` : "",
        planFile ? `Plan file: ${planFile}` : "",
        skipClarify ? "Clarify auto-skipped (markers <= threshold)." : "",
        `State advanced to: ${nextPhase}`,
      ].filter(Boolean).join("\n")

      return summary
    }

    // Phase completed but no transition detected (artifact not found)
    await sm.update((s) => ({
      ...s,
      spec_file: specFile,
      plan_file: planFile,
      updated_at: new Date().toISOString(),
    }))

    return [
      `Phase '${phase}' agent completed.`,
      "WARNING: Could not detect expected artifact for auto-advance.",
      `Current phase remains: ${state.current_phase}`,
      specFile ? `Spec file: ${specFile}` : "",
      planFile ? `Plan file: ${planFile}` : "",
      "",
      "Check agent output and re-run if needed, or use loom-control set-phase to advance manually.",
    ].filter(Boolean).join("\n")
  },
})
