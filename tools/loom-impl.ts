/**
 * loom-impl: Run implementation agents for wave tasks.
 *
 * Lifecycle: validate task execution (wave order, deps, review gates) →
 * store baseline SHA → spawn impl subagent via SDK → extract test evidence +
 * new test verification + files modified → mark task "implemented" →
 * detect wave completion.
 *
 * Replaces Claude Code's validate-task-execution (PreToolUse) +
 * update-task-status (SubagentStop) hooks.
 */

import { tool } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { readFileSync, existsSync } from "node:fs"
import { StateManager } from "./lib/state"
import { IMPL_AGENTS } from "./lib/config"
import { validateTaskExecution } from "./lib/validators"
import {
  extractTaskId, extractTestEvidence, analyzeNewTests,
  parseBashTestOutput, parseFilesModified,
} from "./lib/parsers"
import * as git from "./lib/git"
import type { Task, TaskGraph } from "./lib/types"

// --- Agent mapping ---

const TASK_AGENT_TO_OPENCODE: Record<string, string> = {
  "code-implementer-agent": "loom-code-impl",
  "ts-test-agent": "loom-ts-test",
  "frontend-agent": "loom-frontend",
  "security-agent": "loom-security",
  "dotfiles-agent": "loom-dotfiles",
  "general": "general",
  // Already-mapped names pass through
  "loom-code-impl": "loom-code-impl",
  "loom-ts-test": "loom-ts-test",
  "loom-frontend": "loom-frontend",
  "loom-security": "loom-security",
  "loom-dotfiles": "loom-dotfiles",
}

// --- Template loading (same as loom-phase) ---

function loadImplTemplate(worktree: string): string | null {
  const candidates = [
    `${worktree}/.opencode/references/phase-templates/impl-agent-context.md`,
    `${worktree}/references/phase-templates/impl-agent-context.md`,
    `${process.env.OPENCODE_CONFIG_DIR ?? ""}/references/phase-templates/impl-agent-context.md`,
  ]
  for (const p of candidates) {
    if (p && existsSync(p)) {
      try { return readFileSync(p, "utf-8") } catch { /* continue */ }
    }
  }
  const toolDir = new URL(".", import.meta.url).pathname
  const fallback = `${toolDir}/../references/phase-templates/impl-agent-context.md`
  if (existsSync(fallback)) {
    try { return readFileSync(fallback, "utf-8") } catch { /* continue */ }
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

// --- Extract files modified from SDK messages ---

function extractFilesFromMessages(messages: unknown[]): string[] {
  const files = new Set<string>()
  const FILE_TOOLS = new Set(["write", "edit", "multi_edit", "Write", "Edit", "MultiEdit"])

  for (const msg of messages) {
    const parts = (msg as any).parts ?? []
    for (const part of parts) {
      if (part.type === "tool-invocation" && FILE_TOOLS.has(part.toolName)) {
        const filePath = part.args?.filePath ?? part.args?.file_path
        if (typeof filePath === "string") files.add(filePath)
      }
    }
  }
  return [...files].sort()
}

// --- Extract bash test output from SDK messages ---

function extractBashOutputFromMessages(messages: unknown[]): string {
  const TEST_PATTERNS = [
    "mvn test", "mvn verify", "mvn -pl", "mvnw test", "mvnw verify",
    "./gradlew test", "./gradlew check", "gradle test", "gradle check",
    "npm test", "npm run test", "npx vitest", "npx jest",
    "yarn test", "pnpm test", "bun test",
    "pytest", "python -m pytest", "python3 -m pytest",
    "cargo test", "go test", "dotnet test",
    "mix test", "make test", "make check",
  ]

  const results: string[] = []
  const pendingBashIds = new Set<string>()

  for (const msg of messages) {
    const parts = (msg as any).parts ?? []
    for (const part of parts) {
      if (part.type === "tool-invocation" && (part.toolName === "bash" || part.toolName === "Bash")) {
        const cmd = (part.args?.command as string) ?? ""
        const isTest = TEST_PATTERNS.some((p) => cmd.toLowerCase().includes(p))
        if (isTest && part.id) pendingBashIds.add(part.id)
      }
      if (part.type === "tool-result" && pendingBashIds.has(part.toolInvocationId ?? "")) {
        if (typeof part.content === "string") results.push(part.content)
        else if (Array.isArray(part.content)) {
          for (const c of part.content) {
            if (typeof c === "string") results.push(c)
            else if (c?.text) results.push(c.text)
          }
        }
      }
    }
  }
  return results.join("\n")
}

// --- Main tool ---

export default tool({
  description: [
    "Run a loom implementation agent for a wave task.",
    "Validates wave order and dependencies, spawns the impl agent via SDK,",
    "extracts test evidence + files modified, marks task as implemented or failed.",
  ].join(" "),
  args: {
    task_id: tool.schema.string().describe("Task ID to implement (e.g. T1, T2)"),
    prompt: tool.schema.string().optional().describe("Additional prompt context (appended to template)"),
    retry_context: tool.schema.string().optional().describe("Error context for retry attempts"),
  },
  async execute(args, context) {
    const { task_id } = args

    // Load state
    const sm = StateManager.fromDefault()
    if (!sm) return "ERROR: No loom state found. Run loom-phase init first."
    const state = sm.load()

    if (state.current_phase !== "execute") {
      return `DENIED: Cannot run implementation in phase '${state.current_phase}'. Must be in 'execute' phase.`
    }

    // Find task
    const task = state.tasks.find((t) => t.id === task_id)
    if (!task) {
      return `ERROR: Task '${task_id}' not found in task graph. Available: ${state.tasks.map((t) => t.id).join(", ")}`
    }

    // Skip already completed/implemented
    if (task.status === "completed") {
      return `SKIP: Task '${task_id}' already completed.`
    }
    if (task.status === "implemented") {
      return `SKIP: Task '${task_id}' already implemented. Run loom-gate to advance.`
    }

    // Check retry limit
    if (task.status === "failed" && (task.retry_count ?? 0) >= 2) {
      return `DENIED: Task '${task_id}' has failed ${task.retry_count} times (max 2 retries). Manual intervention required.`
    }

    // Validate execution (wave order, deps, review gates)
    const validation = validateTaskExecution(task_id, state)
    if (!validation.allowed) {
      return validation.message ?? `DENIED: Task '${task_id}' cannot be executed.`
    }

    // Store baseline SHA
    const startSha = git.headSha()

    // Mark task as executing
    await sm.update((s) => ({
      ...s,
      tasks: s.tasks.map((t) =>
        t.id === task_id
          ? { ...t, start_sha: startSha ?? undefined, retry_count: t.status === "failed" ? (t.retry_count ?? 0) + 1 : t.retry_count }
          : t,
      ),
      executing_tasks: [...(s.executing_tasks ?? []).filter((id) => id !== task_id), task_id],
      updated_at: new Date().toISOString(),
    }))

    // Resolve agent name
    const agentName = TASK_AGENT_TO_OPENCODE[task.agent] ?? task.agent

    // Build prompt
    let prompt = ""
    const template = loadImplTemplate(context.worktree)
    if (template) {
      // Format spec anchors
      let specAnchorsFormatted = "None specified."
      if (task.spec_anchors && task.spec_anchors.length > 0) {
        // Try to load spec file and extract anchor text
        const specFile = state.spec_file
        let specContent = ""
        if (specFile && existsSync(specFile)) {
          try { specContent = readFileSync(specFile, "utf-8") } catch { /* ignore */ }
        }
        specAnchorsFormatted = task.spec_anchors.map((anchor) => {
          const anchorRegex = new RegExp(`\\*\\*${anchor}\\*\\*[:\\s]*(.*?)(?:\\n|$)`, "i")
          const match = specContent.match(anchorRegex)
          return match ? `- **${anchor}**: ${match[1].trim()}` : `- **${anchor}**`
        }).join("\n")
      }

      // Format dependencies
      const depsFormatted = task.depends_on.length > 0
        ? task.depends_on.map((dep) => {
            const depTask = state.tasks.find((t) => t.id === dep)
            return depTask ? `${dep}: ${depTask.description} (${depTask.status})` : dep
          }).join(", ")
        : "None"

      // Format file list
      const fileListFormatted = (task as any).file_list && (task as any).file_list.length > 0
        ? (task as any).file_list.map((f: string) => `- ${f}`).join("\n")
        : "See plan for details."

      const vars: Record<string, string> = {
        task_id: task.id,
        wave: String(task.wave),
        agent_type: task.agent,
        dependencies: depsFormatted,
        task_description: task.description,
        spec_anchors_formatted: specAnchorsFormatted,
        plan_context: (task as any).plan_context ?? "See plan file for full context.",
        file_list: fileListFormatted,
        plan_file_path: state.plan_file ?? "",
      }

      prompt = substituteVars(template, vars)
    } else {
      // Fallback minimal prompt
      prompt = [
        `## Task ${task.id}: ${task.description}`,
        `Wave: ${task.wave}`,
        `Agent: ${task.agent}`,
        task.depends_on.length > 0 ? `Dependencies: ${task.depends_on.join(", ")}` : "",
        "",
        "Implement this task following the plan. Write tests. Run tests via Bash.",
        state.plan_file ? `Plan: ${state.plan_file}` : "",
      ].filter(Boolean).join("\n")
    }

    // Append retry context if retrying
    if (args.retry_context) {
      prompt += `\n\n---\n\n## RETRY (attempt ${(task.retry_count ?? 0) + 1})\n\n${args.retry_context}`
    }

    // Append additional user context
    if (args.prompt) {
      prompt += `\n\n---\n\n## Additional Context\n\n${args.prompt}`
    }

    // --- Spawn agent via SDK ---
    const client = createOpencodeClient({
      baseUrl: `http://localhost:${process.env.OPENCODE_PORT ?? "4096"}`,
    })

    let sessionId: string
    try {
      const session = await client.session.create({
        body: { title: `loom: ${task_id} (${task.description.slice(0, 40)})` },
      })
      sessionId = session.data!.id
    } catch (e) {
      // Mark as failed
      await sm.update((s) => ({
        ...s,
        tasks: s.tasks.map((t) =>
          t.id === task_id
            ? { ...t, status: "failed" as const, failure_reason: `Session create failed: ${(e as Error).message}` }
            : t,
        ),
        executing_tasks: (s.executing_tasks ?? []).filter((id) => id !== task_id),
        updated_at: new Date().toISOString(),
      }))
      return `ERROR: Failed to create session for ${task_id}: ${(e as Error).message}`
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
      const parts = (result as any).data?.parts ?? (result as any).parts ?? []
      for (const part of parts) {
        if (part.type === "text" && part.text) responseText += part.text + "\n"
      }
    } catch (e) {
      // Mark as failed
      await sm.update((s) => ({
        ...s,
        tasks: s.tasks.map((t) =>
          t.id === task_id
            ? { ...t, status: "failed" as const, failure_reason: `Agent failed: ${(e as Error).message}` }
            : t,
        ),
        executing_tasks: (s.executing_tasks ?? []).filter((id) => id !== task_id),
        updated_at: new Date().toISOString(),
      }))
      return `ERROR: Agent '${agentName}' failed for ${task_id}: ${(e as Error).message}`
    }

    // --- Parse messages for evidence ---
    let messages: unknown[] = []
    try {
      const resp = await client.session.messages({ path: { id: sessionId } })
      messages = ((resp as any).data ?? resp ?? []) as unknown[]
    } catch {
      // Non-fatal
    }

    // Extract files modified
    const filesModified = extractFilesFromMessages(messages)

    // Extract test evidence from bash outputs
    const bashOutput = extractBashOutputFromMessages(messages)
    const testEvidence = extractTestEvidence(bashOutput)

    // Analyze new tests from git diff
    const diffContent = git.collectDiff(filesModified, startSha ?? undefined)
    const newTestEvidence = analyzeNewTests(diffContent, task.new_tests_required)

    // --- Update task status ---
    // Always mark as "implemented" — the wave gate evaluates test evidence later.
    // This matches the original behavior: the gate is responsible for quality checks,
    // not the impl tool.
    await sm.update((s) => {
      const updatedTasks = s.tasks.map((t) => {
        if (t.id !== task_id) return t
        return {
          ...t,
          status: "implemented" as const,
          tests_passed: testEvidence.passed,
          test_evidence: testEvidence.evidence,
          new_tests_written: newTestEvidence.written,
          new_test_evidence: newTestEvidence.evidence,
          files_modified: filesModified,
        }
      })

      return {
        ...s,
        tasks: updatedTasks,
        executing_tasks: (s.executing_tasks ?? []).filter((id) => id !== task_id),
        updated_at: new Date().toISOString(),
      }
    })

    // Check if all wave tasks are now implemented
    const updatedState = sm.load()
    const currentWave = updatedState.current_wave ?? 1
    const waveTasks = updatedState.tasks.filter((t) => t.wave === currentWave)
    const allImplemented = waveTasks.every((t) => t.status === "implemented" || t.status === "completed")

    const summary = [
      `Task ${task_id}: implemented`,
      `Test evidence: ${testEvidence.evidence || "none"}`,
      `New tests: ${newTestEvidence.evidence || "none"}`,
      `Files modified: ${filesModified.length > 0 ? filesModified.join(", ") : "none detected"}`,
    ]

    if (allImplemented) {
      // Set impl_complete on the wave gate (matches original lines 262-273)
      await sm.update((s) => ({
        ...s,
        wave_gates: {
          ...s.wave_gates,
          [String(currentWave)]: {
            ...(s.wave_gates[String(currentWave)] ?? { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: false }),
            impl_complete: true,
          },
        },
      }))

      summary.push("", `All wave ${currentWave} tasks implemented. Run loom-gate to check wave gate.`)
    } else {
      const pending = waveTasks.filter((t) => t.status === "pending")
      if (pending.length > 0) {
        summary.push("", `Remaining wave ${currentWave} tasks: ${pending.map((t) => t.id).join(", ")}`)
      }
    }

    return summary.join("\n")
  },
})
