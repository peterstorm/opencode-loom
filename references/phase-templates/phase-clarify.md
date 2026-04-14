# Clarify Phase Context

Template for spawning clarify-agent. All template variables must be substituted before use.

---

## CRITICAL: You MUST Ask the User

**Every `[NEEDS CLARIFICATION]` marker requires a user decision.** You are NOT allowed to resolve markers on your own or accept pre-resolved answers from the orchestrator.

- Present multiple-choice options with clear trade-offs for each marker
- Only update the spec AFTER receiving user answers
- Technical uncertainties (HOW not WHAT) should be flagged for architecture phase, not asked here

---

## Clarify: {spec_file_path}

Resolve uncertainties in the specification.

**Marker count:** {marker_count} `[NEEDS CLARIFICATION]` markers found

**Your output must include:**
- Updated spec.md with markers resolved
- Remaining marker count
- Summary of decisions made
