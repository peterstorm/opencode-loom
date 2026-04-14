/**
 * Phase ordering and task execution validators.
 * Ported from:
 *   - claude-plugins/loom/engine/src/handlers/pre-tool-use/validate-phase-order.ts
 *   - claude-plugins/loom/engine/src/handlers/pre-tool-use/validate-task-execution.ts
 *   - claude-plugins/loom/engine/src/handlers/subagent-stop/advance-phase.ts
 *   - claude-plugins/loom/engine/src/handlers/helpers/complete-wave-gate.ts
 *
 * All functions are pure (take state, return results) — no I/O.
 * The tools call these and handle I/O at the edges.
 */

import { existsSync, readFileSync } from "node:fs";
import { match } from "ts-pattern";
import type {
  Phase, TaskGraph, Task, ArtifactState, WaveGate,
  GateCheck, SpecCheck,
} from "./types";
import {
  PHASE_AGENT_MAP, IMPL_AGENTS, REVIEW_AGENTS,
  UTILITY_AGENTS, VALID_TRANSITIONS, CLARIFY_THRESHOLD,
  PHASE_ORDER,
} from "./config";
import { findFile } from "./state";

// ============================================================
// Phase detection
// ============================================================

export function detectPhase(agent: string, prompt: string): Phase | "unknown" {
  if (PHASE_AGENT_MAP[agent]) return PHASE_AGENT_MAP[agent];
  if (IMPL_AGENTS.has(agent) || REVIEW_AGENTS.has(agent)) return "execute";

  // Fallback: check prompt for phase indicators
  if (/brainstorm|explore.*intent|refine.*idea/i.test(prompt)) return "brainstorm";
  if (/specify|specification|requirements|spec\.md/i.test(prompt)) return "specify";
  if (/clarify|resolve.*markers|NEEDS CLARIFICATION/i.test(prompt)) return "clarify";
  if (/architecture|design|plan\.md/i.test(prompt)) return "architecture";
  if (/plan[\s\-_]alignment|gap[\s\-_]report/i.test(prompt)) return "plan-alignment";

  return "unknown";
}

/** Check if agent is a utility agent (allowed through phase validation) */
export function isUtilityAgent(agent: string): boolean {
  return UTILITY_AGENTS.has(agent);
}

// ============================================================
// Artifact checks (pure)
// ============================================================

/** Count NEEDS CLARIFICATION markers in a file */
export function countMarkers(filePath: string): number {
  try {
    return (readFileSync(filePath, "utf-8").match(/NEEDS CLARIFICATION/g) ?? []).length;
  } catch {
    return CLARIFY_THRESHOLD + 1; // force clarify on read failure
  }
}

/** Check plan-alignment gate */
function checkPlanAlignmentGate(state: ArtifactState): string | null {
  const plan = state.phase_artifacts.architecture ?? state.plan_file;
  if (!plan || !existsSync(plan)) return "architecture (no plan.md found)";
  if (!state.skipped_phases.includes("plan-alignment")) {
    const specDir = state.spec_dir ?? ".claude/specs";
    if (!findFile(specDir, "plan-alignment.md")) {
      return "plan-alignment (no plan-alignment.md found)";
    }
  }
  return null;
}

/** Check artifact requirements for a target phase (pure except file existence checks) */
export function checkArtifacts(targetPhase: Phase, state: ArtifactState): string | null {
  return match(targetPhase)
    .with("specify", () => {
      if (state.skipped_phases.includes("brainstorm")) return null;
      const specDir = state.spec_dir ?? ".claude/specs";
      if (!findFile(specDir, "brainstorm.md")) {
        return `brainstorm (no brainstorm.md found in ${specDir})`;
      }
      return null;
    })
    .with("clarify", () => {
      const spec = state.phase_artifacts.specify ?? state.spec_file;
      if (!spec || !existsSync(spec)) return "specify (no spec.md found)";
      return null;
    })
    .with("architecture", () => {
      const spec = state.phase_artifacts.specify ?? state.spec_file;
      if (!spec || !existsSync(spec)) return "specify (no spec.md found)";
      if (!state.skipped_phases.includes("clarify")) {
        try {
          const content = readFileSync(spec, "utf-8");
          const markers = (content.match(/NEEDS CLARIFICATION/g) ?? []).length;
          if (markers > CLARIFY_THRESHOLD) return `clarify (${markers} markers > ${CLARIFY_THRESHOLD})`;
        } catch (e) {
          return `specify (spec.md unreadable: ${(e as Error).message})`;
        }
      }
      return null;
    })
    .with("plan-alignment", () => {
      const plan = state.phase_artifacts.architecture ?? state.plan_file;
      if (!plan || !existsSync(plan)) return "architecture (no plan.md found)";
      return null;
    })
    .with("decompose", () => checkPlanAlignmentGate(state))
    .with("execute", () => checkPlanAlignmentGate(state))
    .with("init", () => null)
    .with("brainstorm", () => null)
    .exhaustive();
}

// ============================================================
// Phase transition validation
// ============================================================

export interface PhaseValidation {
  readonly allowed: boolean;
  readonly message?: string;
}

/** Validate phase transition */
export function validatePhaseTransition(
  currentPhase: Phase,
  targetPhase: Phase,
  state: ArtifactState,
): PhaseValidation {
  const allowed = VALID_TRANSITIONS[currentPhase] ?? [];
  if (!allowed.includes(targetPhase)) {
    const hint = match(currentPhase)
      .with("init", () => "Next: Run brainstorm phase (or --skip-brainstorm)")
      .with("brainstorm", () => "Next: Run specify phase")
      .with("specify", () => "Next: Run clarify or architecture phase")
      .with("clarify", () => "Next: Run architecture phase")
      .with("architecture", () => "Next: Run plan-alignment phase (or --skip-plan-alignment)")
      .with("plan-alignment", () => "Next: Run decompose phase or loop back to architecture")
      .with("decompose", () => "Next: Execute tasks")
      .with("execute", () => "")
      .exhaustive();

    return {
      allowed: false,
      message: [
        `DENIED: Invalid phase transition: ${currentPhase} → ${targetPhase}`,
        "",
        "Expected flow: brainstorm → specify → clarify → architecture → plan-alignment → decompose → execute",
        `Current phase: ${currentPhase}`,
        "",
        hint,
      ].join("\n"),
    };
  }

  const missing = checkArtifacts(targetPhase, state);
  if (missing) {
    return {
      allowed: false,
      message: [
        `DENIED: Missing prerequisite for ${targetPhase} phase`,
        "",
        `Required: ${missing}`,
        "",
        "Complete the prerequisite phase first, or use --skip-X flag.",
      ].join("\n"),
    };
  }

  return { allowed: true };
}

// ============================================================
// Task execution validation
// ============================================================

export interface TaskValidation {
  readonly allowed: boolean;
  readonly message?: string;
}

/** Validate task execution (wave order, deps, review gates) */
export function validateTaskExecution(
  taskId: string,
  state: TaskGraph,
): TaskValidation {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return { allowed: true }; // Not in graph — allow

  const currentWave = state.current_wave ?? 1;

  // Check 1: Wave order
  if (task.wave > currentWave) {
    return {
      allowed: false,
      message: `DENIED: Cannot execute ${taskId} (wave ${task.wave}) — current wave is ${currentWave}\nComplete all wave ${currentWave} tasks first.`,
    };
  }

  // Check 2: Dependencies complete
  for (const dep of task.depends_on) {
    const depTask = state.tasks.find((t) => t.id === dep);
    if (!depTask) {
      return {
        allowed: false,
        message: `DENIED: Cannot execute ${taskId} — dependency ${dep} not found in task graph`,
      };
    }
    if (depTask.status !== "completed") {
      return {
        allowed: false,
        message: `DENIED: Cannot execute ${taskId} — dependency ${dep} not complete (status: ${depTask.status})`,
      };
    }
  }

  // Check 3: Previous wave review gate
  if (task.wave === currentWave && currentWave > 1) {
    const prevWave = String(currentWave - 1);
    const gate = state.wave_gates[prevWave];

    if (gate && !gate.reviews_complete) {
      const lines = [`DENIED: Wave ${prevWave} review gate not passed.`, ""];
      if (gate.blocked) {
        lines.push(`Wave ${prevWave} is BLOCKED due to:`);
        if (gate.tests_passed === false) lines.push("  - Integration tests failed");
        const critCount = state.tasks
          .filter((t) => t.wave === currentWave - 1)
          .reduce((sum, t) => sum + ((t.critical_findings as readonly string[] | undefined)?.length ?? 0), 0);
        if (critCount > 0) lines.push(`  - ${critCount} critical review findings`);
      } else {
        lines.push(`Wave ${prevWave} gates not yet run.`);
      }
      lines.push("", "Run: loom-gate tool");
      return { allowed: false, message: lines.join("\n") };
    }
  }

  return { allowed: true };
}

// ============================================================
// Phase transition resolution (advance-phase logic)
// ============================================================

export function resolveTransition(
  completedPhase: Phase,
  state: TaskGraph,
): { nextPhase: Phase; artifact: string; skipClarify?: boolean } | null {
  return match(completedPhase)
    .with("brainstorm", () => {
      const searchDir = state.spec_dir ?? ".claude/specs";
      const file = findFile(searchDir, "brainstorm.md");
      if (!file) return null;
      return { nextPhase: "specify" as Phase, artifact: file };
    })
    .with("specify", () => {
      const spec = state.spec_file;
      if (!spec || !existsSync(spec) || !spec.includes(".claude/specs/")) return null;
      const markers = countMarkers(spec);
      if (markers > CLARIFY_THRESHOLD) {
        return { nextPhase: "clarify" as Phase, artifact: spec };
      }
      return { nextPhase: "architecture" as Phase, artifact: spec, skipClarify: true };
    })
    .with("clarify", () => {
      const spec = state.spec_file;
      if (!spec || !existsSync(spec)) return null;
      const markers = countMarkers(spec);
      if (markers > 0) return null;
      return { nextPhase: "architecture" as Phase, artifact: spec };
    })
    .with("architecture", () => {
      const plan = state.plan_file;
      if (!plan || !existsSync(plan) || !plan.includes(".claude/plans/")) return null;
      if (state.skipped_phases.includes("plan-alignment")) {
        return { nextPhase: "decompose" as Phase, artifact: plan };
      }
      return { nextPhase: "plan-alignment" as Phase, artifact: plan };
    })
    .with("plan-alignment", () => {
      const specDir = state.spec_dir ?? ".claude/specs";
      const gapReport = findFile(specDir, "plan-alignment.md");
      if (!gapReport) return null;
      return { nextPhase: "decompose" as Phase, artifact: gapReport };
    })
    .with("decompose", () => {
      return { nextPhase: "execute" as Phase, artifact: "task_graph" };
    })
    .with("init", () => null)
    .with("execute", () => null)
    .exhaustive();
}

// ============================================================
// Wave gate checks (pure)
// ============================================================

/** Check 1: All tasks have test evidence */
export function checkTestEvidence(tasks: readonly Task[]): GateCheck {
  const missing = tasks.filter((t) => !t.tests_passed);
  if (missing.length > 0) {
    return {
      passed: false,
      message: `FAILED: Not all tasks have test evidence.\n  Missing: ${missing.map((t) => t.id).join(", ")}`,
    };
  }
  const lines = tasks.map((t) => `     ${t.id}: ${t.test_evidence ?? "evidence present"}`);
  return { passed: true, message: `1. Test evidence verified (${tasks.length}/${tasks.length} tasks):\n${lines.join("\n")}` };
}

/** Check 1b: New tests written or not required */
export function checkNewTests(tasks: readonly Task[]): GateCheck {
  const missing = tasks.filter((t) => t.new_tests_required !== false && !t.new_tests_written);
  if (missing.length > 0) {
    return {
      passed: false,
      message: `FAILED: Not all tasks satisfied new-test requirement.\n  Missing: ${missing.map((t) => t.id).join(", ")}`,
    };
  }
  const lines = tasks.map((t) => {
    const evidence = t.new_test_evidence ?? (t.new_tests_required === false ? "not required" : "new tests present");
    return `     ${t.id}: ${evidence}`;
  });
  return { passed: true, message: `   New tests verified (${tasks.length}/${tasks.length} tasks):\n${lines.join("\n")}` };
}

/** Check 2: All tasks reviewed */
export function checkReviews(tasks: readonly Task[]): GateCheck {
  const reviewed = tasks.filter((t) => t.review_status === "passed" || t.review_status === "blocked");
  if (reviewed.length !== tasks.length) {
    const unreviewed = tasks.filter((t) => !t.review_status || t.review_status === "pending").map((t) => t.id);
    const failed = tasks.filter((t) => t.review_status === "evidence_capture_failed").map((t) => t.id);
    const parts = ["FAILED: Not all tasks have been reviewed."];
    if (failed.length > 0) parts.push(`  Evidence capture failed: ${failed.join(", ")}`);
    if (unreviewed.length > 0) parts.push(`  Unreviewed: ${unreviewed.join(", ")}`);
    return { passed: false, message: parts.join("\n") };
  }
  const lines = tasks.map((t) => `     ${t.id}: ${t.review_status}`);
  return { passed: true, message: `2. Reviews verified (${tasks.length}/${tasks.length} tasks):\n${lines.join("\n")}` };
}

/** Check 3: Spec alignment */
export function checkSpecAlignment(state: TaskGraph, wave: number): GateCheck {
  if (!state.spec_check) {
    return { passed: true, message: "3. Spec alignment: skipped (no spec-check data)." };
  }
  if (state.spec_check.wave !== wave) {
    return { passed: false, message: `FAILED: Spec alignment was run for wave ${state.spec_check.wave}, not ${wave}. Re-run spec-check for wave ${wave}.` };
  }
  if ((state.spec_check.critical_count ?? 0) > 0) {
    const findings = (state.spec_check.critical_findings ?? []).map((f) => `  - ${f}`).join("\n");
    return { passed: false, message: `FAILED: Spec alignment has ${state.spec_check.critical_count} critical findings.\n${findings}` };
  }
  return { passed: true, message: `3. Spec alignment verified (verdict: ${state.spec_check.verdict}).` };
}

/** Check 4: No critical code review findings */
export function checkCriticalFindings(tasks: readonly Task[]): GateCheck {
  const totalCritical = tasks.reduce(
    (sum, t) => sum + ((t.critical_findings as readonly string[] | undefined)?.filter((f) => f.trim() !== "").length ?? 0),
    0,
  );
  if (totalCritical > 0) {
    const details = tasks
      .filter((t) => ((t.critical_findings as readonly string[] | undefined)?.filter((f) => f.trim() !== "").length ?? 0) > 0)
      .map((t) => `  ${t.id}: ${(t.critical_findings as readonly string[]).filter((f) => f.trim() !== "").join(", ")}`)
      .join("\n");
    return { passed: false, message: `FAILED: ${totalCritical} critical code review findings.\n${details}` };
  }
  return { passed: true, message: "4. No critical code review findings." };
}

/** Compute next wave from actual wave numbers */
export function computeNextWave(tasks: readonly Task[], currentWave: number): number | null {
  const allWaves = [...new Set(tasks.map((t) => t.wave))].sort((a, b) => a - b);
  return allWaves.find((w) => w > currentWave) ?? null;
}

/** Generate wave gate summary markdown */
export function generateWaveGateSummary(
  wave: number,
  tasks: readonly Task[],
  specCheck?: SpecCheck,
): string {
  const lines: string[] = [`## Wave ${wave} — Gate Passed\n`];

  if (specCheck) {
    lines.push(`### Spec Alignment: ${specCheck.verdict} (${specCheck.critical_count ?? 0} critical)`);
    if (specCheck.medium_findings?.length) {
      specCheck.medium_findings.forEach((f) => lines.push(`- MEDIUM: ${f}`));
    }
    lines.push("");
  }

  lines.push("### Code Review\n");
  for (const task of tasks) {
    const critCount = (task.critical_findings as readonly string[] | undefined)?.length ?? 0;
    const advCount = (task.advisory_findings as readonly string[] | undefined)?.length ?? 0;
    lines.push(`#### ${task.id}: ${task.description?.slice(0, 60) ?? ""}`);
    lines.push(`**Status:** ${task.review_status} — ${critCount} critical, ${advCount} advisory`);

    if ((task.advisory_findings as readonly string[] | undefined)?.length) {
      lines.push("<details>");
      lines.push(`<summary>${advCount} advisories</summary>\n`);
      (task.advisory_findings as readonly string[]).forEach((a) => lines.push(`- ${a}`));
      lines.push("</details>");
    }
    lines.push("");
  }

  lines.push("### Tests");
  for (const task of tasks) {
    lines.push(`- ${task.id}: ${task.test_evidence ?? "no evidence"}`);
  }

  return lines.join("\n");
}
