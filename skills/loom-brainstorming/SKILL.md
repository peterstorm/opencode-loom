---
name: loom-brainstorming
description: "Exploration skill for understanding intent, refining ideas, and proposing approaches before specification."
---

# Brainstorming Skill

## Process

### 1. Explore Context
- Read project files, docs, recent commits
- Understand existing architecture and patterns
- Identify relevant prior art in the codebase

### 2. Question Phase
- Ask ONE question at a time
- Prefer multiple choice (2-5 options) over open-ended
- Focus on: purpose, constraints, success criteria, user expectations
- Maximum 5 questions before proposing

### 3. Propose Approaches
Present 2-3 approaches:
- **Name** each approach clearly
- **Description** in 1-2 sentences
- **Pros** (2-3 bullet points)
- **Cons** (2-3 bullet points)
- **Recommended?** Mark one as recommended with justification

### 4. Confirm
- Get explicit user confirmation on selected approach
- Summarize scope boundaries (in scope / out of scope)
- Note any open questions for later phases

## Output Format

Write to `.claude/specs/{date_slug}/brainstorm.md`:

```markdown
# Brainstorm Summary

**Building:** {1-2 sentences}
**Approach:** {selected approach}

**Key Constraints:**
- {constraint}

**In Scope:**
- {capability}

**Out of Scope:**
- {excluded item}

**Open Questions:**
- {unresolved question}
```

## Anti-Patterns
- Don't write code
- Don't create specifications (that's the specify phase)
- Don't design architecture (that's the architecture phase)
- Don't scope-creep — YAGNI ruthlessly
