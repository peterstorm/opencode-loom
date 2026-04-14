/**
 * Shared constants for loom orchestration.
 * Ported from claude-plugins/loom/engine/src/config.ts
 *
 * Adapted: agent names prefixed with "loom-", state path uses .loom/,
 * removed Claude Code-specific SUBAGENT_DIR/helpers.
 */

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Phase } from "./types";

/** Markers above this trigger mandatory clarify phase */
export const CLARIFY_THRESHOLD = 3;

/** Valid phase ordering */
export const PHASE_ORDER: readonly Phase[] = [
  "init",
  "brainstorm",
  "specify",
  "clarify",
  "architecture",
  "plan-alignment",
  "decompose",
  "execute",
] as const;

/**
 * Phase agents → map to their phase.
 * In OpenCode, agent names are prefixed with "loom-" for namespacing.
 * We map both bare and prefixed names for flexibility.
 */
export const PHASE_AGENT_MAP: Record<string, Phase> = {
  "loom-brainstorm": "brainstorm",
  "loom-specify": "specify",
  "loom-clarify": "clarify",
  "loom-architect": "architecture",
  "loom-plan-alignment": "plan-alignment",
  "loom-decompose": "decompose",
  // Bare names (for backward compat / user shortcuts)
  "brainstorm-agent": "brainstorm",
  "specify-agent": "specify",
  "clarify-agent": "clarify",
  "architecture-agent": "architecture",
  "plan-alignment-agent": "plan-alignment",
  "decompose-agent": "decompose",
};

/** Impl agents → all map to "execute" phase */
export const IMPL_AGENTS = new Set([
  "loom-code-impl",
  "loom-ts-test",
  "loom-frontend",
  "loom-security",
  "loom-dotfiles",
  // Bare names
  "code-implementer-agent",
  "ts-test-agent",
  "frontend-agent",
  "security-agent",
  "dotfiles-agent",
  "general",
]);

/** Known agents for task graph validation */
export const KNOWN_AGENTS = new Set([...IMPL_AGENTS, ...Object.keys(PHASE_AGENT_MAP)]);

/** Utility agents allowed through phase validation */
export const UTILITY_AGENTS = new Set(["Explore", "Plan", "explore", "plan"]);

/** Review sub-agents that produce findings per task */
export const REVIEW_SUB_AGENTS = new Set([
  "loom-code-reviewer",
  "loom-silent-failure-hunter",
  "loom-pr-test-analyzer",
  "loom-type-design-analyzer",
  "loom-comment-analyzer",
  "loom-code-simplifier",
  // Bare names
  "code-reviewer",
  "silent-failure-hunter",
  "pr-test-analyzer",
  "type-design-analyzer",
  "comment-analyzer",
  "code-simplifier",
]);

/** All review-related agents (sub-agents + spec-check invoker) */
export const REVIEW_AGENTS = new Set([
  ...REVIEW_SUB_AGENTS,
  "loom-spec-check-invoker",
  "spec-check-invoker",
]);

/** All agents that map to execute phase (impl + review) */
export const EXECUTE_AGENTS = new Set([...IMPL_AGENTS, ...REVIEW_AGENTS]);

/** Tools that modify files (for transcript parsing) */
export const FILE_MODIFYING_TOOLS = new Set(["write", "edit", "multi_edit", "Write", "Edit", "MultiEdit"]);

/** Test command patterns (for bash test output parsing) */
export const TEST_COMMAND_PATTERNS = [
  "mvn test", "mvn verify", "mvn -pl",
  "mvnw test", "mvnw verify",
  "./gradlew test", "./gradlew check",
  "gradle test", "gradle check",
  "npm test", "npm run test",
  "npx vitest", "npx jest",
  "yarn test", "pnpm test", "bun test",
  "pytest", "python -m pytest", "python3 -m pytest",
  "cargo test", "go test", "dotnet test",
  "mix test", "make test", "make check",
];

/** Valid phase transitions: from → allowed targets */
export const VALID_TRANSITIONS: Record<Phase, Phase[]> = {
  "init":           ["brainstorm", "specify", "architecture"],
  "brainstorm":     ["brainstorm", "specify"],
  "specify":        ["specify", "clarify", "architecture"],
  "clarify":        ["clarify", "architecture"],
  "architecture":   ["architecture", "plan-alignment", "decompose"],
  "plan-alignment": ["plan-alignment", "architecture", "decompose"],
  "decompose":      ["decompose", "execute"],
  "execute":        ["execute"],
};

/** State file patterns to guard (plugin uses this) */
export const STATE_FILE_PATTERNS = /\.loom\/state\.json/;

/** Write patterns to block on state files via bash */
export const WRITE_PATTERNS = /(?:^|\s)>>?(?!&)|(?:^|\s)rm |mv |cp |tee |sed -i|perl -i|(?:^|\s)dd |sponge |chmod |python3? .*(open|write)|node .*(writeFile|fs\.)/;

/** Relative path within a repo root */
const STATE_RELATIVE = ".loom/state.json";

/** Find state file by walking up from cwd to git root */
function findStatePath(): string {
  if (existsSync(STATE_RELATIVE)) return STATE_RELATIVE;

  try {
    const root = execSync("git rev-parse --show-toplevel", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    const abs = join(root, STATE_RELATIVE);
    if (existsSync(abs)) return abs;
  } catch {
    // Not in a git repo
  }

  return STATE_RELATIVE;
}

/** State file path — resolved from cwd or git root */
export const STATE_PATH = findStatePath();

/** Resolve git repo root */
export function resolveRepoRoot(): string | undefined {
  // Check OpenCode environment variable first
  const envDir = process.env.OPENCODE_PROJECT_DIR ?? process.env.OPENCODE_WORKTREE;
  if (envDir) return envDir;

  try {
    return execSync("git rev-parse --show-toplevel", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}
