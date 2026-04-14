---
name: loom-specify
description: "Specification skill for producing formal requirements (WHAT/WHY) before architecture."
---

# Specification Skill

## Process

### 1. Gather Input
- Read brainstorm output (if available)
- Understand feature intent, approach, constraints

### 2. Extract User Scenarios
For each scenario:
- **As a** {user type} **I want to** {action} **So that** {benefit}
- Priority: P1 (must-have) / P2 (should-have) / P3 (nice-to-have)
- Acceptance scenarios: Given/When/Then format
- Cover happy path + 2-3 edge cases

### 3. Define Functional Requirements
- Use RFC 2119: MUST / SHOULD / MAY
- Number: FR-001, FR-002...
- Focus on WHAT, never HOW
- Group: Core, Data, Integration

### 4. Define Success Criteria
- Measurable with specific numbers
- Number: SC-001, SC-002...
- Include measurement approach

### 5. Mark Uncertainties
- Syntax: `[NEEDS CLARIFICATION: {specific question}]`
- Categories: Business, Scope, Edge cases, Technical, UX
- Must be specific (not "need more info")

### 6. Document Scope
- Explicit Out of Scope section
- Dependencies
- Risks with impact assessment

## Output Location
`.claude/specs/{YYYY-MM-DD}-{slug}/spec.md`

## Anti-Patterns to Avoid
- Implementation leakage (mentioning specific tech)
- Vague requirements ("must be fast")
- Missing acceptance criteria
- HOW instead of WHAT
