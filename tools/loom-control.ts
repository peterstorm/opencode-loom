/**
 * loom-control: Abort, complete, skip-phase, set-phase operations.
 *
 * Provides manual override capabilities for the orchestrator.
 */

import { tool } from "@opencode-ai/plugin"
import { existsSync, unlinkSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import { StateManager } from "./lib/state"
import { STATE_PATH, PHASE_ORDER } from "./lib/config"
import type { Phase, TaskGraph } from "./lib/types"

export default tool({
  description: [
    "Loom control operations: abort, complete, skip-phase, set-phase,",
    "override-review, override-spec-check.",
    "Use for manual intervention when automated flow needs adjustment.",
  ].join(" "),
  args: {
    action: tool.schema
      .enum(["abort", "complete", "skip-phase", "set-phase", "override-review", "override-spec-check"])
      .describe("Control action to perform"),
    phase: tool.schema
      .enum(["brainstorm", "specify", "clarify", "architecture", "plan-alignment", "decompose", "execute"])
      .optional()
      .describe("Phase for set-phase/skip-phase actions"),
    task_id: tool.schema.string().optional().describe("Task ID for override-review"),
    clear_artifact: tool.schema.string().optional().describe("Phase artifact to clear when setting phase (e.g. 'plan-alignment')"),
    spec_check_verdict: tool.schema.string().optional().describe("Override verdict for spec-check (e.g. 'PASSED')"),
    spec_check_wave: tool.schema.number().optional().describe("Wave number for spec-check override"),
    findings_override: tool.schema.string().optional().describe("Override findings text for review override"),
  },
  async execute(args) {
    const { action } = args

    // ============================================================
    // ABORT: Remove state file, deactivate enforcement
    // ============================================================
    if (action === "abort") {
      if (!existsSync(STATE_PATH)) {
        return "No active loom state to abort."
      }

      try {
        unlinkSync(STATE_PATH)
        // Clean up lock dir if present
        const lockDir = `${dirname(STATE_PATH)}/.state.lock`
        if (existsSync(lockDir)) {
          rmSync(lockDir, { recursive: true, force: true })
        }
      } catch (e) {
        return `ERROR: Failed to remove state file: ${(e as Error).message}`
      }

      return "Loom state aborted. State file removed. Hook enforcement deactivated."
    }

    // ============================================================
    // COMPLETE: Verify all tasks done, remove state
    // ============================================================
    if (action === "complete") {
      const sm = StateManager.fromDefault()
      if (!sm) return "No active loom state to complete."
      const state = sm.load()

      const incomplete = state.tasks.filter((t) => t.status !== "completed")
      if (incomplete.length > 0 && state.current_phase === "execute") {
        return [
          "Cannot complete: not all tasks are done.",
          `Incomplete: ${incomplete.map((t) => `${t.id} (${t.status})`).join(", ")}`,
          "",
          "Use loom-control abort to force-remove state, or complete remaining tasks.",
        ].join("\n")
      }

      try {
        unlinkSync(STATE_PATH)
        const lockDir = `${dirname(STATE_PATH)}/.state.lock`
        if (existsSync(lockDir)) {
          rmSync(lockDir, { recursive: true, force: true })
        }
      } catch (e) {
        return `ERROR: Failed to remove state file: ${(e as Error).message}`
      }

      return [
        "Loom orchestration complete!",
        state.github_issue ? `GitHub Issue: #${state.github_issue}` : "",
        state.plan_title ? `Plan: ${state.plan_title}` : "",
        `Total tasks: ${state.tasks.length}`,
        "State file removed.",
      ].filter(Boolean).join("\n")
    }

    // ============================================================
    // SKIP-PHASE: Add phase to skipped_phases
    // ============================================================
    if (action === "skip-phase") {
      const phase = args.phase as Phase | undefined
      if (!phase) return "ERROR: 'phase' is required for skip-phase action."

      const sm = StateManager.fromDefault()
      if (!sm) return "ERROR: No loom state found."
      const state = sm.load()

      if (state.skipped_phases.includes(phase)) {
        return `Phase '${phase}' is already skipped.`
      }

      await sm.update((s) => ({
        ...s,
        skipped_phases: [...s.skipped_phases, phase],
        updated_at: new Date().toISOString(),
      }))

      return `Phase '${phase}' added to skipped_phases.`
    }

    // ============================================================
    // SET-PHASE: Manually set current phase
    // ============================================================
    if (action === "set-phase") {
      const phase = args.phase as Phase | undefined
      if (!phase) return "ERROR: 'phase' is required for set-phase action."

      const sm = StateManager.fromDefault()
      if (!sm) return "ERROR: No loom state found."

      await sm.update((s) => {
        const base = {
          ...s,
          current_phase: phase,
          updated_at: new Date().toISOString(),
        }

        // Clear artifact if requested (for architecture re-run from plan-alignment)
        if (args.clear_artifact) {
          const artifacts = { ...s.phase_artifacts }
          delete artifacts[args.clear_artifact as Phase]
          return { ...base, phase_artifacts: artifacts }
        }

        return base
      })

      return [
        `Phase set to: ${phase}`,
        args.clear_artifact ? `Cleared artifact: ${args.clear_artifact}` : "",
      ].filter(Boolean).join("\n")
    }

    // ============================================================
    // OVERRIDE-REVIEW: Override review findings for a task
    // ============================================================
    if (action === "override-review") {
      const taskId = args.task_id
      if (!taskId) return "ERROR: 'task_id' required for override-review."

      const sm = StateManager.fromDefault()
      if (!sm) return "ERROR: No loom state found."

      await sm.update((s) => ({
        ...s,
        tasks: s.tasks.map((t) => {
          if (t.id !== taskId) return t
          return {
            ...t,
            review_status: "passed" as const,
            critical_findings: [],
            advisory_findings: args.findings_override
              ? [args.findings_override]
              : t.advisory_findings,
          }
        }),
        updated_at: new Date().toISOString(),
      }))

      return `Review for ${taskId} overridden to PASSED.${args.findings_override ? ` Advisory: ${args.findings_override}` : ""}`
    }

    // ============================================================
    // OVERRIDE-SPEC-CHECK: Override spec alignment check
    // ============================================================
    if (action === "override-spec-check") {
      const sm = StateManager.fromDefault()
      if (!sm) return "ERROR: No loom state found."
      const state = sm.load()

      const wave = args.spec_check_wave ?? state.current_wave ?? 1

      await sm.update((s) => ({
        ...s,
        spec_check: {
          wave,
          run_at: new Date().toISOString(),
          critical_count: 0,
          verdict: args.spec_check_verdict ?? "PASSED (override)",
        },
        updated_at: new Date().toISOString(),
      }))

      return `Spec-check for wave ${wave} overridden to: ${args.spec_check_verdict ?? "PASSED (override)"}`
    }

    return `ERROR: Unknown action '${action}'.`
  },
})
