/**
 * Core types for loom OpenCode port.
 *
 * Ported from claude-plugins/loom/engine/src/types.ts
 * Adapted: removed hook-specific types, added OpenCode tool result types.
 */

// --- Task Graph state ---

export type Phase =
  | "init"
  | "brainstorm"
  | "specify"
  | "clarify"
  | "architecture"
  | "plan-alignment"
  | "decompose"
  | "execute";

export type TaskStatus = "pending" | "implemented" | "completed" | "failed";

export type ReviewStatus = "pending" | "passed" | "blocked" | "evidence_capture_failed";

export interface Task {
  readonly id: string;
  readonly description: string;
  readonly agent: string;
  readonly wave: number;
  readonly status: TaskStatus;
  readonly depends_on: readonly string[];
  readonly spec_anchors?: readonly string[];
  readonly new_tests_required?: boolean;
  readonly tests_passed?: boolean;
  readonly test_evidence?: string;
  readonly new_tests_written?: boolean;
  readonly new_test_evidence?: string;
  readonly files_modified?: readonly string[];
  readonly review_status?: ReviewStatus;
  readonly review_error?: string;
  readonly critical_findings?: readonly string[];
  readonly advisory_findings?: readonly string[];
  readonly start_sha?: string;
  readonly failure_reason?: string;
  readonly retry_count?: number;
}

export interface WaveGate {
  readonly impl_complete: boolean;
  readonly tests_passed: boolean | null;
  readonly reviews_complete: boolean;
  readonly blocked: boolean;
}

export interface SpecCheck {
  readonly wave: number;
  readonly run_at: string;
  readonly critical_count?: number;
  readonly high_count?: number;
  readonly critical_findings?: readonly string[];
  readonly high_findings?: readonly string[];
  readonly medium_findings?: readonly string[];
  readonly verdict: string;
  readonly error?: string;
}

export interface TaskGraph {
  readonly current_phase: Phase;
  readonly phase_artifacts: Partial<Record<Phase, string>>;
  readonly skipped_phases: readonly Phase[];
  readonly spec_dir?: string | null;
  readonly spec_file: string | null;
  readonly plan_file: string | null;
  readonly plan_title?: string;
  readonly tasks: readonly Task[];
  readonly current_wave?: number;
  readonly executing_tasks?: readonly string[];
  readonly wave_gates: Record<string, WaveGate>;
  readonly github_issue?: number;
  readonly github_repo?: string;
  readonly spec_check?: SpecCheck;
  readonly updated_at?: string;
}

// --- Skip flags for initialization ---

export interface SkipFlags {
  readonly skipBrainstorm?: boolean;
  readonly skipClarify?: boolean;
  readonly skipSpecify?: boolean;
  readonly skipPlanAlignment?: boolean;
}

// --- Tool result types (replaces HookResult) ---

export type ToolResult =
  | { readonly kind: "success"; readonly data: string }
  | { readonly kind: "denied"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

// --- Parsed findings from review agents ---

export interface ParsedFindings {
  readonly critical: readonly string[];
  readonly advisory: readonly string[];
  readonly criticalCount: number | null;
}

// --- Test evidence ---

export interface TestEvidence {
  readonly passed: boolean;
  readonly evidence: string;
}

export interface NewTestEvidence {
  readonly written: boolean;
  readonly evidence: string;
}

export interface TestCount {
  readonly java: number;
  readonly ts: number;
  readonly python: number;
  readonly rust: number;
  readonly total: number;
}

// --- Artifact state (subset of TaskGraph for validation) ---

export interface ArtifactState {
  readonly skipped_phases: readonly Phase[];
  readonly phase_artifacts: Partial<Record<Phase, string>>;
  readonly spec_file: string | null;
  readonly plan_file: string | null;
  readonly spec_dir?: string | null;
}

// --- Phase artifacts from transcript parsing ---

export interface PhaseArtifacts {
  readonly spec_file?: string;
  readonly plan_file?: string;
}

// --- OpenCode SDK message types (for transcript parsing) ---

export interface TranscriptLine {
  readonly message?: {
    readonly role?: string;
    readonly content?: string | ContentBlock[];
  };
  readonly type?: string;
}

export interface ContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly id?: string;
  readonly tool_use_id?: string;
  readonly input?: Record<string, unknown>;
  readonly content?: string | ContentBlock[];
}

// --- Gate check result ---

export interface GateCheck {
  readonly passed: boolean;
  readonly message: string;
}
