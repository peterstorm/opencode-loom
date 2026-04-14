/**
 * loom-state-query: Read-only state inspection.
 *
 * Provides formatted views of the loom state without modifying anything.
 */

import { tool } from "@opencode-ai/plugin"
import { StateManager } from "./lib/state"

export default tool({
  description: [
    "Query loom orchestration state (read-only).",
    "Shows current phase, task statuses, wave progress, gate results.",
  ].join(" "),
  args: {
    view: tool.schema
      .enum(["status", "tasks", "wave", "gates", "full"])
      .optional()
      .describe("View type: status (default), tasks, wave, gates, full"),
    task_id: tool.schema.string().optional().describe("Specific task ID to inspect"),
  },
  async execute(args) {
    const sm = StateManager.fromDefault()
    if (!sm) return "No active loom state. Use loom-phase init to start."
    const state = sm.load()

    const view = args.view ?? "status"

    // ============================================================
    // STATUS: Overview
    // ============================================================
    if (view === "status") {
      const totalTasks = state.tasks.length
      const completed = state.tasks.filter((t) => t.status === "completed").length
      const implemented = state.tasks.filter((t) => t.status === "implemented").length
      const failed = state.tasks.filter((t) => t.status === "failed").length
      const pending = state.tasks.filter((t) => t.status === "pending").length

      const lines = [
        `## Loom Status`,
        "",
        `**Phase:** ${state.current_phase}`,
        state.plan_title ? `**Plan:** ${state.plan_title}` : "",
        state.github_issue ? `**Issue:** #${state.github_issue}${state.github_repo ? ` (${state.github_repo})` : ""}` : "",
        state.spec_file ? `**Spec:** ${state.spec_file}` : "",
        state.plan_file ? `**Plan file:** ${state.plan_file}` : "",
        `**Skipped phases:** ${state.skipped_phases.length > 0 ? state.skipped_phases.join(", ") : "none"}`,
      ]

      if (totalTasks > 0) {
        const currentWave = state.current_wave ?? 1
        const maxWave = Math.max(...state.tasks.map((t) => t.wave))
        lines.push(
          "",
          `**Wave:** ${currentWave}/${maxWave}`,
          `**Tasks:** ${completed}/${totalTasks} complete, ${implemented} implemented, ${failed} failed, ${pending} pending`,
        )
      }

      const artifacts = Object.entries(state.phase_artifacts)
        .filter(([_, v]) => v)
        .map(([k, v]) => `  ${k}: ${v}`)
      if (artifacts.length > 0) {
        lines.push("", "**Phase artifacts:**", ...artifacts)
      }

      return lines.filter(Boolean).join("\n")
    }

    // ============================================================
    // TASKS: Task list with details
    // ============================================================
    if (view === "tasks") {
      if (args.task_id) {
        const task = state.tasks.find((t) => t.id === args.task_id)
        if (!task) return `Task '${args.task_id}' not found.`
        return JSON.stringify(task, null, 2)
      }

      if (state.tasks.length === 0) {
        return "No tasks in task graph. Run decompose phase first."
      }

      const lines: string[] = ["## Task Graph", ""]
      const waves = [...new Set(state.tasks.map((t) => t.wave))].sort((a, b) => a - b)

      for (const wave of waves) {
        const waveTasks = state.tasks.filter((t) => t.wave === wave)
        const currentWave = state.current_wave ?? 1
        const marker = wave === currentWave ? " (current)" : wave < currentWave ? " (done)" : ""
        lines.push(`### Wave ${wave}${marker}`, "")

        for (const t of waveTasks) {
          const status = t.status === "completed" ? "[x]"
            : t.status === "implemented" ? "[~]"
            : t.status === "failed" ? "[!]"
            : "[ ]"

          const review = t.review_status
            ? ` | review: ${t.review_status}`
            : ""

          const tests = t.tests_passed !== undefined
            ? ` | tests: ${t.tests_passed ? "PASS" : "FAIL"}`
            : ""

          lines.push(`${status} **${t.id}**: ${t.description.slice(0, 60)} (${t.agent})${tests}${review}`)
        }
        lines.push("")
      }

      return lines.join("\n")
    }

    // ============================================================
    // WAVE: Current wave detail
    // ============================================================
    if (view === "wave") {
      const currentWave = state.current_wave ?? 1
      const waveTasks = state.tasks.filter((t) => t.wave === currentWave)

      if (waveTasks.length === 0) {
        return `No tasks in wave ${currentWave}.`
      }

      const lines = [
        `## Wave ${currentWave}`,
        "",
      ]

      for (const t of waveTasks) {
        lines.push(
          `### ${t.id}: ${t.description}`,
          `- Status: ${t.status}`,
          `- Agent: ${t.agent}`,
          `- Dependencies: ${t.depends_on.length > 0 ? t.depends_on.join(", ") : "none"}`,
          t.tests_passed !== undefined ? `- Tests: ${t.tests_passed ? "PASS" : "FAIL"} (${t.test_evidence ?? ""})` : "",
          t.new_tests_written !== undefined ? `- New tests: ${t.new_tests_written ? "yes" : "no"} (${t.new_test_evidence ?? ""})` : "",
          t.review_status ? `- Review: ${t.review_status}` : "",
          t.critical_findings && t.critical_findings.length > 0
            ? `- Critical findings: ${t.critical_findings.join("; ")}`
            : "",
          t.files_modified && t.files_modified.length > 0
            ? `- Files: ${t.files_modified.join(", ")}`
            : "",
          "",
        )
      }

      return lines.filter(Boolean).join("\n")
    }

    // ============================================================
    // GATES: Wave gate results
    // ============================================================
    if (view === "gates") {
      const entries = Object.entries(state.wave_gates)
      if (entries.length === 0) {
        return "No wave gates recorded yet."
      }

      const lines = ["## Wave Gates", ""]
      for (const [w, gate] of entries.sort(([a], [b]) => Number(a) - Number(b))) {
        lines.push(
          `### Wave ${w}`,
          `- Impl complete: ${gate.impl_complete}`,
          `- Tests passed: ${gate.tests_passed}`,
          `- Reviews complete: ${gate.reviews_complete}`,
          `- Blocked: ${gate.blocked}`,
          "",
        )
      }

      if (state.spec_check) {
        lines.push(
          "### Spec Check",
          `- Wave: ${state.spec_check.wave}`,
          `- Verdict: ${state.spec_check.verdict}`,
          `- Critical: ${state.spec_check.critical_count ?? 0}`,
          `- Run at: ${state.spec_check.run_at}`,
        )
      }

      return lines.join("\n")
    }

    // ============================================================
    // FULL: Raw JSON dump
    // ============================================================
    if (view === "full") {
      return JSON.stringify(state, null, 2)
    }

    return `Unknown view: ${view}`
  },
})
