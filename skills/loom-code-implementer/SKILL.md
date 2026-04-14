---
name: loom-code-implementer
description: "Implementation skill for FP, DDD, testability patterns."
---

# Code Implementer Skill

## Mandatory Workflow

1. **Read** the plan and understand the task
2. **Implement** following patterns below
3. **Write tests** for the implementation
4. **Run tests via Bash** — NON-NEGOTIABLE
5. **Fix and re-run** until 0 failures

## Patterns

### Functional Core / Imperative Shell
- Pure business logic in core (no I/O)
- I/O at edges only (services, handlers)
- Pattern: `fetch (I/O) → transform (pure) → persist (I/O)`

### Immutability First
- Default to immutable data
- Java: records, List.copyOf
- TypeScript: readonly, as const
- Mutation requires justification

### Error Handling
- Core: return Either/Result, never throw
- Shell: may throw at I/O boundaries
- No catch-all handlers
- No silent failures

### Parse, Don't Validate
- Return validated types, not booleans
- Constructor invariants enforce validity
- Invalid states unrepresentable

### Testing
- 90%+ unit testable without mocks
- Property tests for business rules
- Integration tests only at I/O boundaries
- MUST execute tests via Bash before completing

## Anti-Patterns to Avoid
- Business logic mixed with I/O
- Services with 5+ dependencies
- Mutable shared state
- Mock-heavy tests
- Catch-all exception handlers
