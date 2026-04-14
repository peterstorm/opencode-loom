/**
 * loom-review: Run review agents for implemented tasks.
 *
 * Lifecycle: validate task is implemented → spawn review subagent via SDK →
 * parse Machine Summary / legacy findings → merge findings into task state.
 *
 * Replaces Claude Code's store-reviewer-findings (SubagentStop) hook.
 */

import { tool } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { StateManager } from "./lib/state"
import { REVIEW_SUB_AGENTS } from "./lib/config"
import {
  parseMachineSummary, parseLegacyFindings, mergeFindings,
} from "./lib/parsers"
import * as git from "./lib/git"
import type { Task, ParsedFindings } from "./lib/types"

// --- Review agent mapping ---

const REVIEW_AGENT_MAP: Record<string, string> = {
  "code-reviewer": "loom-code-reviewer",
  "silent-failure-hunter": "loom-silent-failure-hunter",
  "pr-test-analyzer": "loom-pr-test-analyzer",
  "type-design-analyzer": "loom-type-design-analyzer",
  "comment-analyzer": "loom-comment-analyzer",
  "code-simplifier": "loom-code-simplifier",
  // Already-mapped names pass through
  "loom-code-reviewer": "loom-code-reviewer",
  "loom-silent-failure-hunter": "loom-silent-failure-hunter",
  "loom-pr-test-analyzer": "loom-pr-test-analyzer",
  "loom-type-design-analyzer": "loom-type-design-analyzer",
  "loom-comment-analyzer": "loom-comment-analyzer",
  "loom-code-simplifier": "loom-code-simplifier",
}

// Default review agents to run for each task
const DEFAULT_REVIEWERS = ["loom-code-reviewer", "loom-silent-failure-hunter"]

// --- Build review prompt ---

function buildReviewPrompt(task: Task, state: { plan_file: string | null; spec_file: string | null }): string {
  const filesModified = task.files_modified ?? []
  const diff = git.collectDiff(filesModified, task.start_sha)
  const truncatedDiff = diff.length > 50000 ? diff.slice(0, 50000) + "\n\n... (diff truncated)" : diff

  return [
    `## Code Review: Task ${task.id}`,
    "",
    `**Description:** ${task.description}`,
    `**Files modified:** ${filesModified.join(", ") || "unknown"}`,
    state.plan_file ? `**Plan:** ${state.plan_file}` : "",
    state.spec_file ? `**Spec:** ${state.spec_file}` : "",
    "",
    "## Git Diff",
    "",
    "```diff",
    truncatedDiff,
    "```",
    "",
    "## Instructions",
    "",
    "Review the changes above. Produce findings in this format:",
    "",
    "### Machine Summary",
    "",
    "CRITICAL_COUNT: N",
    "CRITICAL: description of critical issue (one per line)",
    "ADVISORY: description of advisory finding (one per line)",
    "",
    "Use CRITICAL for issues that must be fixed before merging.",
    "Use ADVISORY for suggestions and improvements.",
    "If no findings, use CRITICAL_COUNT: 0",
  ].filter(Boolean).join("\n")
}

// --- Extract response text from SDK messages ---

function extractResponseText(messages: unknown[]): string {
  const texts: string[] = []
  for (const msg of messages) {
    const parts = (msg as any).parts ?? []
    for (const part of parts) {
      if (part.type === "text" && part.text) texts.push(part.text)
    }
  }
  return texts.join("\n")
}

// --- Main tool ---

export default tool({
  description: [
    "Run review agents for an implemented loom task.",
    "Parses review findings (CRITICAL/ADVISORY) and merges into task state.",
    "Run after task is 'implemented', before wave gate.",
  ].join(" "),
  args: {
    task_id: tool.schema.string().describe("Task ID to review (e.g. T1, T2)"),
    reviewer: tool.schema.string().optional().describe("Specific review agent to use (e.g. loom-code-reviewer). Omit to run default reviewers."),
    all_wave: tool.schema.boolean().optional().describe("Review all implemented tasks in current wave"),
  },
  async execute(args, context) {
    // Load state
    const sm = StateManager.fromDefault()
    if (!sm) return "ERROR: No loom state found."
    const state = sm.load()

    if (state.current_phase !== "execute") {
      return `DENIED: Reviews only run in 'execute' phase (current: ${state.current_phase}).`
    }

    // Determine tasks to review
    let taskIds: string[]

    if (args.all_wave) {
      const currentWave = state.current_wave ?? 1
      taskIds = state.tasks
        .filter((t) => t.wave === currentWave && t.status === "implemented")
        .map((t) => t.id)

      if (taskIds.length === 0) {
        return `No implemented tasks in wave ${currentWave} to review.`
      }
    } else {
      taskIds = [args.task_id]
    }

    // Determine reviewers
    const reviewers = args.reviewer
      ? [REVIEW_AGENT_MAP[args.reviewer] ?? args.reviewer]
      : DEFAULT_REVIEWERS

    const client = createOpencodeClient({
      baseUrl: `http://localhost:${process.env.OPENCODE_PORT ?? "4096"}`,
    })

    const results: string[] = []

    for (const taskId of taskIds) {
      const task = state.tasks.find((t) => t.id === taskId)
      if (!task) {
        results.push(`${taskId}: not found in task graph`)
        continue
      }

      if (task.status !== "implemented") {
        results.push(`${taskId}: skipped (status: ${task.status}, need 'implemented')`)
        continue
      }

      let mergedFindings: ParsedFindings = { critical: [], advisory: [], criticalCount: 0 }

      for (const reviewerAgent of reviewers) {
        // Spawn review session
        const reviewPrompt = buildReviewPrompt(task, {
          plan_file: state.plan_file,
          spec_file: state.spec_file,
        })

        let sessionId: string
        try {
          const session = await client.session.create({
            body: { title: `loom-review: ${taskId} (${reviewerAgent})` },
          })
          sessionId = session.data!.id
        } catch (e) {
          results.push(`${taskId}/${reviewerAgent}: session creation failed: ${(e as Error).message}`)
          continue
        }

        let responseText = ""
        try {
          const result = await client.session.prompt({
            path: { id: sessionId },
            body: {
              parts: [{ type: "text", text: reviewPrompt }],
              agent: reviewerAgent,
            },
          })
          const parts = (result as any).data?.parts ?? (result as any).parts ?? []
          for (const part of parts) {
            if (part.type === "text" && part.text) responseText += part.text + "\n"
          }
        } catch (e) {
          results.push(`${taskId}/${reviewerAgent}: agent failed: ${(e as Error).message}`)
          continue
        }

        // Also try getting from messages
        if (!responseText.trim()) {
          try {
            const msgs = await client.session.messages({ path: { id: sessionId } })
            responseText = extractResponseText(((msgs as any).data ?? msgs ?? []) as unknown[])
          } catch {
            // non-fatal
          }
        }

        // Parse findings
        const machineFindings = parseMachineSummary(responseText)
        const findings = machineFindings ?? parseLegacyFindings(responseText)

        // Safety rail: if criticalCount is null (neither Machine Summary nor legacy
        // parsing could determine a count), mark evidence_capture_failed so the
        // gate doesn't silently pass an unreviewed task.
        if (findings.criticalCount === null || findings.criticalCount === undefined) {
          results.push(
            `${taskId}/${reviewerAgent}: evidence_capture_failed (could not parse CRITICAL_COUNT)`,
          )
          // Mark this task with evidence_capture_failed and continue to next reviewer
          await sm.update((s) => ({
            ...s,
            tasks: s.tasks.map((t) => {
              if (t.id !== taskId) return t
              return { ...t, review_status: "evidence_capture_failed" as const }
            }),
            updated_at: new Date().toISOString(),
          }))
          continue
        }

        // Merge
        mergedFindings = {
          critical: [...mergedFindings.critical, ...findings.critical],
          advisory: [...mergedFindings.advisory, ...findings.advisory],
          criticalCount: (mergedFindings.criticalCount ?? 0) + (findings.criticalCount ?? findings.critical.length),
        }

        results.push(
          `${taskId}/${reviewerAgent}: ${findings.critical.length} critical, ${findings.advisory.length} advisory`,
        )
      }

      // Update task with merged findings
      await sm.update((s) => ({
        ...s,
        tasks: s.tasks.map((t) => {
          if (t.id !== taskId) return t
          return mergeFindings(t, mergedFindings)
        }),
        updated_at: new Date().toISOString(),
      }))
    }

    // Summary
    const updatedState = sm.load()
    const currentWave = updatedState.current_wave ?? 1
    const waveTasks = updatedState.tasks.filter((t) => t.wave === currentWave)
    const allReviewed = waveTasks.every(
      (t) => t.review_status === "passed" || t.review_status === "blocked" || t.review_status === "evidence_capture_failed",
    )
    const blocked = waveTasks.filter((t) => t.review_status === "blocked")
    const evidenceFailed = waveTasks.filter((t) => t.review_status === "evidence_capture_failed")

    const summary = [
      "## Review Results",
      "",
      ...results,
      "",
      allReviewed
        ? "All wave tasks reviewed. Run loom-gate to check wave gate."
        : `Pending reviews: ${waveTasks.filter((t) => !t.review_status || t.review_status === "pending").map((t) => t.id).join(", ")}`,
      blocked.length > 0
        ? `BLOCKED tasks (critical findings): ${blocked.map((t) => t.id).join(", ")}`
        : "",
      evidenceFailed.length > 0
        ? `Evidence capture failed: ${evidenceFailed.map((t) => t.id).join(", ")}`
        : "",
    ].filter(Boolean).join("\n")

    return summary
  },
})
