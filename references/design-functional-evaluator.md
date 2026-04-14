# Functional Evaluator — Universal Build-and-Run Verification

> Design doc — not yet implemented. Inspired by [Anthropic's harness design article](https://www.anthropic.com/engineering/harness-design-long-running-apps).

## Problem

Loom's current evaluators all operate by **reading code**:
- `spec-check` verifies FR alignment by reading source files
- `code-reviewer` checks quality/patterns by reading source files
- `silent-failure-hunter`, `pr-test-analyzer`, `type-design-analyzer`, `comment-analyzer` — all static

None of them answer: **"does the built artifact actually work?"**

You can pass every static reviewer and still have broken functionality — wrong API endpoint wiring, a state machine that deadlocks, stubbed-out methods that compile but do nothing.

## Core idea

Add a functional evaluator that **builds the project and exercises its behavior** against the spec's acceptance scenarios. Universality comes from the LLM's ability to adapt to any project type — not from hardcoded project-type logic.

## Architecture: Mirror the spec-check pattern

The functional evaluator follows the same per-wave, own-state, own-gate-check pattern as `spec-check-invoker`. This is the cleanest fit because:
- Functional tests often span multiple tasks (T1 creates model, T2 creates endpoint — you test via the endpoint)
- Building the project should happen once per wave, not once per task
- The infrastructure already has this exact pattern proven

```
                     wave-gate (loom-gate)
                          |
         +----------------+-----------------+
         |                |                 |
   spec-check       functional-check    review agents
   (per-wave)        (per-wave)         (per-task x 5)
         |                |                 |
   stored in         stored in         stored in
   state.spec_check  state.func_check  task.findings
         |                |                 |
         +-------+--------+--------+-------+
                 |                  |
           loom-gate (6 checks now)
```

## Changes required (not yet implemented)

### 1. New type: `FunctionalCheck` in types.ts

```typescript
export interface FunctionalCheck {
  wave: number;
  run_at: string;
  critical_count?: number;
  critical_findings?: string[];
  advisory_findings?: string[];
  verdict: string;  // "PASSED" | "BLOCKED" | "SKIPPED" | "EVIDENCE_CAPTURE_FAILED"
  error?: string;
  build_output?: string;  // truncated build log on failure
}
```

### 2. New agent: `agents/loom-functional-evaluator.md`

Key agent instructions:
- Read CLAUDE.md / package.json / pom.xml / Cargo.toml / Makefile to figure out build/run commands
- Build the project first (build failure = CRITICAL)
- For each acceptance scenario: write and execute a verification via Bash
- For APIs: start server in background, curl endpoints, kill server
- For CLIs: run with test inputs, check output
- For libraries: inline scripts that import and call
- If project type is unrecognizable or not runnable: emit `FUNCTIONAL_CHECK_VERDICT: SKIPPED`

### 3. New gate check in loom-gate tool

Add `checkFunctionalCheck(state, wave)` alongside existing 5 checks.

### 4. Graceful degradation

- No build command found → `SKIPPED` → gate passes
- Build succeeds but no acceptance scenarios → `SKIPPED`
- Build fails → `CRITICAL` → gate blocks
- Scenario verification fails → `CRITICAL` → gate blocks
- Agent output malformed → `EVIDENCE_CAPTURE_FAILED`

## Relationship to spec-check

| | Spec-check | Functional-check |
|---|---|---|
| Question | Does the code match the spec? | Does the code actually work? |
| Method | Reads source files | Builds and runs the artifact |
| Catches | Missing implementations, scope creep | Runtime failures, integration bugs, stubbed functionality |
| Medium | Static analysis | Dynamic execution |

## Open questions

- Should the functional evaluator also verify that **existing functionality** still works (regression)?
- Should there be a way for projects to declare a `functional_check.run_command` to short-circuit detection?
- Should the evaluator have a time budget (e.g., 5 min max)?
