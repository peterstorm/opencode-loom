---
name: loom-spec-check
description: "Spec alignment verification skill for wave-gate checks."
---

# Spec-Check Skill

## Process

### 1. Load Artifacts
- Read the spec file
- Identify tasks in the current wave and their spec_anchors
- Read implementation files for those tasks

### 2. Check Coverage
For each spec anchor (FR-xxx, SC-xxx, US-xxx):
- Does the implementation satisfy the requirement?
- Is the implementation consistent with the spec's intent?
- Any scope creep (code doing things not in spec)?

### 3. Classify Findings
- **CRITICAL**: Requirement not implemented, or contradicts spec
- **HIGH**: Acceptance criteria not met, terminology drift
- **MEDIUM**: Minor inconsistency, partial coverage

### 4. Report
```
SPEC_CHECK_WAVE: {wave}

CRITICAL: {finding}
HIGH: {finding}
MEDIUM: {finding}

SPEC_CHECK_CRITICAL_COUNT: N
SPEC_CHECK_HIGH_COUNT: M
SPEC_CHECK_VERDICT: PASSED | BLOCKED
```

## Rules
- PASSED = 0 critical findings
- BLOCKED = 1+ critical findings
- Always include counts even if zero
- Semantic matching — check meaning, not literal text
