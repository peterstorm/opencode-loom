/**
 * loom-gate: Wave gate checker.
 *
 * Runs 5 checks for current wave: test evidence, new tests, reviews,
 * spec alignment, critical findings. Marks tasks completed, advances
 * wave, updates state.
 *
 * Replaces Claude Code's complete-wave-gate.sh helper.
 */

import { tool } from "@opencode-ai/plugin"
import { StateManager } from "./lib/state"
import {
  checkTestEvidence, checkNewTests, checkReviews,
  checkSpecAlignment, checkCriticalFindings,
  computeNextWave, generateWaveGateSummary,
} from "./lib/validators"
import type { TaskGraph, WaveGate, Task } from "./lib/types"

export default tool({
  description: [
    "Check and enforce wave gate for the current loom wave.",
    "Runs 5 checks: test evidence, new tests, reviews, spec alignment, critical findings.",
    "If all pass: marks tasks completed, advances to next wave.",
    "If blocked: reports what needs fixing.",
  ].join(" "),
  args: {
    wave: tool.schema.number().optional().describe("Wave number to check (defaults to current wave)"),
  },
  async execute(args) {
    const sm = StateManager.fromDefault()
    if (!sm) return "ERROR: No loom state found."
    const state = sm.load()

    if (state.current_phase !== "execute") {
      return `DENIED: Wave gate only runs in 'execute' phase (current: ${state.current_phase}).`
    }

    const wave = args.wave ?? state.current_wave ?? 1
    const waveTasks = state.tasks.filter((t) => t.wave === wave)

    if (waveTasks.length === 0) {
      return `ERROR: No tasks found for wave ${wave}.`
    }

    // Check that all wave tasks are at least implemented
    const notReady = waveTasks.filter((t) => t.status === "pending" || t.status === "failed")
    if (notReady.length > 0) {
      return [
        `Wave ${wave} not ready for gate check.`,
        `Tasks not implemented: ${notReady.map((t) => `${t.id} (${t.status})`).join(", ")}`,
        "",
        "All tasks must be 'implemented' before running the gate.",
        notReady.some((t) => t.status === "failed")
          ? "Retry failed tasks with loom-impl, or fix and re-run."
          : "Run pending tasks with loom-impl.",
      ].join("\n")
    }

    // Run all gate checks atomically inside a single state update (matches original).
    // This prevents TOCTOU races where state could change between checks and update.
    let report: string[] = []
    let gateResult: "passed" | "blocked" = "blocked"

    await sm.update((s) => {
      const currentWaveTasks = s.tasks.filter((t) => t.wave === wave)

      const check1 = checkTestEvidence(currentWaveTasks)
      const check1b = checkNewTests(currentWaveTasks)
      const check2 = checkReviews(currentWaveTasks)
      const check3 = checkSpecAlignment(s, wave)
      const check4 = checkCriticalFindings(currentWaveTasks)

      const allChecks = [check1, check1b, check2, check3, check4]
      const allPassed = allChecks.every((c) => c.passed)

      report = [
        `## Wave ${wave} Gate Report`,
        "",
        ...allChecks.map((c) => c.message),
        "",
      ]

      if (allPassed) {
        gateResult = "passed"
        const nextWave = computeNextWave(s.tasks, wave)
        const gateSummary = generateWaveGateSummary(wave, currentWaveTasks, s.spec_check)

        const defaultGate: WaveGate = { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: false }

        // Mark all wave tasks as completed AND review_status: "passed" (original line 246)
        const updatedTasks = s.tasks.map((t) =>
          t.wave === wave && t.status === "implemented"
            ? { ...t, status: "completed" as const, review_status: "passed" as const }
            : t,
        )

        const updatedGates: Record<string, WaveGate> = {
          ...s.wave_gates,
          [String(wave)]: {
            ...(s.wave_gates[String(wave)] ?? defaultGate),
            tests_passed: true,
            reviews_complete: true,
            blocked: false,
          },
          // Initialize next wave gate if applicable
          ...(nextWave != null ? {
            [String(nextWave)]: {
              ...(s.wave_gates[String(nextWave)] ?? defaultGate),
            },
          } : {}),
        }

        report.push("GATE PASSED. All tasks marked completed.")
        if (nextWave) {
          report.push(`Advanced to wave ${nextWave}.`)
          const nextTasks = s.tasks.filter((t) => t.wave === nextWave)
          report.push(`Next wave tasks: ${nextTasks.map((t) => `${t.id}: ${t.description.slice(0, 50)}`).join("; ")}`)
        } else {
          report.push("No more waves. All implementation complete!")
          report.push("Run loom-control complete to finalize.")
        }

        return {
          ...s,
          tasks: updatedTasks,
          wave_gates: updatedGates,
          current_wave: nextWave ?? s.current_wave,
          updated_at: new Date().toISOString(),
        }
      } else {
        // Gate blocked
        gateResult = "blocked"
        const testsPassed = check1.passed && check1b.passed
        const reviewsComplete = check2.passed

        report.push("GATE BLOCKED. Fix issues above and re-run loom-gate.")
        if (!check1.passed) report.push("- Re-run tasks with failing/missing test evidence using loom-impl.")
        if (!check1b.passed) report.push("- Tasks need new tests written. Re-run loom-impl with guidance.")
        if (!check2.passed) report.push("- Run loom-review for unreviewed tasks.")
        if (!check3.passed) report.push("- Run spec-check for this wave, or override via loom-control.")
        if (!check4.passed) report.push("- Fix critical review findings. Spawn fix agents, then re-review.")

        return {
          ...s,
          wave_gates: {
            ...s.wave_gates,
            [String(wave)]: {
              impl_complete: true,
              tests_passed: testsPassed,
              reviews_complete: reviewsComplete,
              blocked: true,
            },
          },
          updated_at: new Date().toISOString(),
        }
      }
    })

    return report.join("\n")
  },
})
