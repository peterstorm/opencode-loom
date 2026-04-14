---
name: loom-clarify
description: "Uncertainty resolution skill for systematically resolving [NEEDS CLARIFICATION] markers."
---

# Clarify Skill

## Process

### 1. Extract Markers
- Find all `[NEEDS CLARIFICATION: ...]` in the spec
- Scan for implicit ambiguities (vague terms, missing edge cases)

### 2. Prioritize
- Rank by Impact x Uncertainty
- Categories: Business rules, Scope boundaries, Edge cases, UX expectations
- Technical uncertainties → defer to architecture phase

### 3. Question
- Max 5 questions per session
- Multiple choice (2-5 options) when possible
- Open-ended answers must be ≤5 words
- Batch related questions (max 4 per batch)

### 4. Update
- Update spec IMMEDIATELY after each answer
- Log each decision to clarifications/log.md
- Include rationale for chosen option

### 5. Report
- Remaining marker count
- Categories: Resolved / Deferred / Outstanding
- Ready for architecture: Yes/No

## Rules
- MUST ask the user — never resolve markers yourself
- Technical uncertainties (HOW) → flag for architecture, don't ask
- Deferred items must have unblock conditions
