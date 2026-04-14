# Loom — Full Orchestration Skill

Orchestrates the COMPLETE feature lifecycle: brainstorm → specify → clarify → architecture → plan-alignment → decompose → execute.

**This is the SINGLE ENTRY POINT** for multi-step features. Uses loom tools to spawn specialized agents for each phase.

---

## Arguments

- `/loom "description"` - Start new plan (runs full flow)
- `/loom --skip-brainstorm "description"` - Skip brainstorm phase
- `/loom --skip-clarify "description"` - Skip clarify phase
- `/loom --skip-specify "description"` - Skip brainstorm/specify/clarify (use existing spec)
- `/loom --skip-plan-alignment "description"` - Skip plan-alignment phase
- `/loom --status` - Show current task graph status
- `/loom --complete` - Finalize, clean up state
- `/loom --abort` - Cancel mid-execution, clean state

**Note:** All phases are MANDATORY by default. Skip flags allow explicit bypass with user acknowledgment.

**Clarify threshold:** >3 `[NEEDS CLARIFICATION]` markers triggers mandatory clarify phase.

---

## Available Tools

| Tool | Purpose |
|------|---------|
| `loom-phase` | Initialize state, run phase agents (brainstorm through decompose) |
| `loom-impl` | Run implementation agents for wave tasks |
| `loom-review` | Run review agents on implemented tasks |
| `loom-gate` | Check wave gate (tests + reviews + spec alignment) |
| `loom-control` | Abort, complete, skip-phase, set-phase, override operations |
| `loom-state-query` | Read-only state inspection |

**CRITICAL: ALL work must go through these tools.** Do NOT use the Task tool, Write/Edit tools, or bash to modify state directly. The loom-guard plugin blocks these during orchestration.

---

## Full Orchestration Flow

```
/loom "feature description"
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 0: BRAINSTORM [MANDATORY]                     │
│   Tool: loom-phase run brainstorm                   │
│   Output: .claude/specs/{slug}/brainstorm.md        │
│   Skip: --skip-brainstorm                           │
└─────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 1: SPECIFY [MANDATORY]                        │
│   Tool: loom-phase run specify                      │
│   Output: .claude/specs/{slug}/spec.md              │
└─────────────────────────────────────────────────────┘
        │
        ▼ (if >3 markers, else skip to ARCHITECTURE)
┌─────────────────────────────────────────────────────┐
│ Phase 2: CLARIFY [MANDATORY if markers > 3]         │
│   Tool: loom-phase run clarify                      │
│   Skip: --skip-clarify                              │
└─────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 3: ARCHITECTURE                               │
│   Tool: loom-phase run architecture                 │
│   Output: .claude/plans/{slug}.md                   │
└─────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 3.5: PLAN ALIGNMENT                           │
│   Tool: loom-phase run plan-alignment               │
│   Loop: gaps found → re-run architecture            │
│   Skip: --skip-plan-alignment                       │
└─────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 4: DECOMPOSE                                  │
│   Tool: loom-phase run decompose                    │
│   Output: Task graph + GitHub Issue                 │
└─────────────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────────────┐
│ Phase 5: EXECUTE (wave by wave)                     │
│   Tool: loom-impl → loom-review → loom-gate         │
│   Output: Working implementation                    │
└─────────────────────────────────────────────────────┘
```

---

## Step 0: Parse Arguments

Parse `$ARGUMENTS` for flags and description:

```
Input: $ARGUMENTS
```

Extract:
- `--skip-brainstorm`, `--skip-clarify`, `--skip-specify`, `--skip-plan-alignment` flags
- `--status`, `--complete`, `--abort` for state operations
- Remaining text = feature description

**If `--status`:** Call `loom-state-query` with view "full" and display result. Stop.
**If `--complete`:** Call `loom-control` with operation "complete". Stop.
**If `--abort`:** Call `loom-control` with operation "abort". Stop.

---

## Step 1: Initialize State

Generate a `date_slug` in format `YYYY-MM-DD-feature-name` from the description.

Call `loom-phase` with:
- action: "init"
- date_slug: the generated slug
- feature_description: the user's description
- skip_brainstorm / skip_specify / skip_clarify / skip_plan_alignment: from parsed flags

---

## Phase 0: Brainstorm (MANDATORY)

**Skip if** `--skip-brainstorm` or `--skip-specify` provided.

Call `loom-phase` with:
- action: "run"
- phase: "brainstorm"
- feature_description: the user's description
- date_slug: from step 1

**Wait for completion.** Read the brainstorm summary from the response.

**User checkpoint:** Present summary, ask:
> "Approach: {selected approach}. Proceed to specification?"

If user wants changes → re-run brainstorm phase with feedback.
If approved → proceed to Phase 1.

---

## Phase 1: Specify

**Skip if** `--skip-specify` provided.

Call `loom-phase` with:
- action: "run"
- phase: "specify"
- feature_description: refined description from brainstorm
- date_slug: same as before

**Wait for completion.** The tool reports the spec file path and marker count.

If markers > 3: Proceed to Phase 2 (Clarify).
If markers <= 3: Skip to Phase 3 (Architecture). The tool auto-detects this.

---

## Phase 2: Clarify (MANDATORY if markers > 3)

**Skip if** `--skip-clarify` provided or markers <= 3.

Call `loom-phase` with:
- action: "run"
- phase: "clarify"

**Wait for completion.** Verify markers resolved.

If still >3 markers: Ask user to resolve remaining, or proceed with caveats.

---

## Phase 3: Architecture

Call `loom-phase` with:
- action: "run"
- phase: "architecture"
- feature_description: feature name
- date_slug: same as before
- gap_report_context: (only if re-running after plan-alignment gaps)

**Wait for completion.** The tool reports the plan file path.

---

## Phase 3.5: Plan Alignment

**Skip if** `--skip-plan-alignment` provided.

Call `loom-phase` with:
- action: "run"
- phase: "plan-alignment"

**Wait for completion.** Read gap report from response.

**If gaps found:** Present gap report to user. Ask:
> "N gaps found. Re-run architecture with this feedback, or proceed to decompose?"

- **If re-run:** Call `loom-control` with operation "set-phase", phase "architecture", clear_artifact "plan-alignment". Then re-run Phase 3 with `gap_report_context` set to the gap report content.
- **If proceed:** Continue to Phase 4.

**Loop-back warning:** If re-running architecture 2+ times, warn: "This is loop-back attempt N. Consider proceeding to decompose or refining the spec directly."

**If no gaps:** Proceed to Phase 4.

---

## Phase 4: Decompose

Call `loom-phase` with:
- action: "run"
- phase: "decompose"
- feature_description: feature name
- date_slug: same as before

**Wait for completion.** The tool validates the task graph JSON and populates state.

### 4a. User Approval

Present plan summary:
- Spec path
- Plan path
- Task breakdown with agents
- Wave schedule

Ask: "Proceed with this plan?"

### 4b. Create GitHub Issue

On approval:

```bash
gh issue create --title "Plan: {plan_title}" --body "$(cat .claude/plans/{slug}.md)"
```

Store the issue number. You can update state with the github info if needed.

### 4c. Context Checkpoint

> "Planning complete. All artifacts on disk. Consider running `/clear` to shed planning context before execution, or continue in current context."

---

## Phase 5: Execute

For each wave:

### 5a. Get Wave Tasks

Call `loom-state-query` with view "tasks" to see current wave's pending tasks.

### 5b. Spawn All Wave Tasks in Parallel

For each pending task in the current wave, call `loom-impl` with:
- task_id: the task ID (e.g., "T1")
- prompt: (optional, the tool builds from template)

**Call ALL wave tasks in parallel** (single message, multiple tool calls).

### 5c. Handle Failures

After all tasks complete, check for failed tasks (call `loom-state-query`).
Failed tasks with retry_count < 2: re-spawn with additional error context.

### 5d. Run Reviews

Call `loom-review` with action "batch" to review all implemented tasks in the wave.

### 5e. Run Wave Gate

Call `loom-gate` to run the 5 gate checks:
1. Test evidence for all tasks
2. New tests written (git diff analysis)
3. Reviews complete
4. Spec alignment (via spec-check invoker)
5. No critical findings

**If passed:** Wave advances automatically. Repeat from 5a for next wave.
**If blocked:** Fix issues, re-run gate.

### 5f. Fixing Blocked Waves

When blocked (critical findings):
1. **Re-spawn via loom-impl** — create fix task with findings context
2. **Re-run gate** — `loom-gate` re-checks
3. **Override false positives** — `loom-control` with operation "override-review" or "override-spec-check"

---

## State Management

State lives at `.loom/state.json` (managed exclusively by loom tools).

### State File Lifecycle

1. Created by `loom-phase init` (tools activate loom-guard plugin)
2. Phase agents advance state automatically (via loom-phase tool)
3. Decompose populates task graph
4. Execute phase: impl/review/gate tools manage task states
5. Removed by `loom-control complete` or `loom-control abort`

### Status Transitions

```
pending → implemented    (loom-impl completes, extracts test evidence)
implemented → completed  (loom-gate passes: tests + review + no critical findings)
pending → failed         (agent crash, retry_count incremented)
failed → pending         (auto-retry if retry_count < 2)
```

---

## Constraints

- **ALL phases via loom-phase tool** — brainstorm through decompose
- **ALL implementation via loom-impl** — direct edits blocked
- **ALL state writes via tools** — bash writes blocked
- **NEVER skip phases** unless explicit `--skip-X` flag provided
- **NEVER proceed with >3 unresolved markers** without user acknowledgment or `--skip-clarify`
- Only ONE active plan at a time

---

## Plan Limits

- **Max tasks:** 8-12 (split if larger)
- **Max waves:** 4-5
- **Max parallel tasks per wave:** 4-6

---

## Error Recovery

| Failure | Recovery |
|---------|----------|
| Brainstorm agent unclear | Re-run loom-phase with more specific prompt |
| Specify agent too technical | Re-run with "focus on WHAT not HOW" |
| Clarify agent stuck | Ask user to resolve remaining markers |
| Architecture agent off-spec | Re-run referencing spec requirements |
| Plan-alignment gaps unresolvable | Use `--skip-plan-alignment` or amend plan |
| Implementation agent fails tests | Auto-retry via loom-impl (up to 2x) |
| Wave gate blocked | Fix issues, re-run loom-gate |
| State corrupted | loom-control abort, restart |
