/**
 * Parsers for test evidence, artifacts, findings, and transcripts.
 * Consolidated from claude-plugins/loom/engine/src/parsers/*.ts
 *
 * Adapted for OpenCode: SDK message format instead of JSONL transcripts.
 * When used from custom tools, we get structured messages from the SDK
 * rather than raw JSONL files. But we keep JSONL parsing for compatibility
 * with any transcript files that may be written.
 */

import { existsSync, readFileSync } from "node:fs";
import { TEST_COMMAND_PATTERNS, FILE_MODIFYING_TOOLS, REVIEW_SUB_AGENTS } from "./config";
import type {
  TranscriptLine, ContentBlock, PhaseArtifacts, ParsedFindings,
  TestEvidence, NewTestEvidence, Task, ReviewStatus,
} from "./types";
import * as git from "./git";

// ============================================================
// Namespace utilities (ported from original)
// ============================================================

/** Strip namespace prefix from agent type (e.g. "loom-brainstorm" → "brainstorm") */
export function stripNamespace(agentType: string): string {
  return agentType.replace(/^loom-/, "")
}

/** Extract namespace from agent type (e.g. "loom-brainstorm" → "loom") */
export function extractNamespace(agentType: string): string | null {
  return agentType.startsWith("loom-") ? "loom" : null
}

// ============================================================
// JSONL transcript parsing (for backward compat / file-based)
// ============================================================

/** Parse JSONL content line by line */
export function* parseJsonl(content: string): Generator<TranscriptLine> {
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as TranscriptLine;
    } catch {
      // Skip invalid JSON lines
    }
  }
}

/** Extract content blocks from a transcript line */
export function getContentBlocks(line: TranscriptLine): ContentBlock[] {
  const content = line.message?.content;
  if (!content) return [];
  if (typeof content === "string") return [];
  return content;
}

// ============================================================
// Transcript text extraction
// ============================================================

function extractText(block: ContentBlock): string[] {
  const texts: string[] = [];
  if (block.type === "text" && block.text) {
    texts.push(block.text);
  } else if (block.type === "tool_result") {
    const content = block.content;
    if (typeof content === "string") {
      texts.push(content);
    } else if (Array.isArray(content)) {
      for (const sub of content) {
        if (sub.type === "text" && sub.text) {
          texts.push(sub.text);
        }
      }
    }
  }
  return texts;
}

export function parseTranscript(content: string): string {
  const texts: string[] = [];
  for (const line of parseJsonl(content)) {
    const msgContent = line.message?.content;
    if (typeof msgContent === "string") {
      texts.push(msgContent);
      continue;
    }
    for (const block of getContentBlocks(line)) {
      texts.push(...extractText(block));
    }
  }
  return texts.join("\n");
}

// ============================================================
// Phase artifact extraction (spec_file, plan_file from Write calls)
// ============================================================

export function parsePhaseArtifacts(content: string, specDir?: string | null): PhaseArtifacts {
  const artifacts: { spec_file?: string; plan_file?: string } = {};

  for (const line of parseJsonl(content)) {
    for (const block of getContentBlocks(line)) {
      if (block.type !== "tool_use") continue;
      const name = block.name ?? "";
      if (name !== "Write" && name !== "write") continue;

      const input = block.input as Record<string, unknown> | undefined;
      const filePath = (input?.file_path ?? input?.filePath) as string | undefined;
      if (typeof filePath !== "string") continue;

      if (filePath.includes(".claude/specs/") && filePath.endsWith("/spec.md")) {
        if (specDir && !filePath.includes(specDir)) continue;
        if (!artifacts.spec_file || filePath.length > artifacts.spec_file.length) {
          artifacts.spec_file = filePath;
        }
      }

      if (filePath.includes(".claude/plans/") && filePath.endsWith(".md")) {
        const isPlan = filePath.endsWith("/plan.md");
        const prevIsPlan = artifacts.plan_file?.endsWith("/plan.md") ?? false;
        if (!artifacts.plan_file || (isPlan && !prevIsPlan)
            || (isPlan === prevIsPlan && filePath.length > artifacts.plan_file!.length)) {
          artifacts.plan_file = filePath;
        }
      }
    }
  }

  return artifacts;
}

// ============================================================
// Files modified extraction (Write/Edit tool calls)
// ============================================================

export function parseFilesModified(content: string): string[] {
  const files = new Set<string>();
  for (const line of parseJsonl(content)) {
    for (const block of getContentBlocks(line)) {
      if (block.type !== "tool_use") continue;
      const name = block.name ?? "";
      if (!FILE_MODIFYING_TOOLS.has(name)) continue;
      const input = block.input as Record<string, unknown> | undefined;
      const filePath = input?.file_path ?? input?.filePath;
      if (typeof filePath === "string") {
        files.add(filePath);
      }
    }
  }
  return [...files].sort();
}

// ============================================================
// Bash test output extraction (anti-spoofing)
// ============================================================

function isTestCommand(cmd: string): boolean {
  const cmdLower = cmd.toLowerCase().trim();
  return TEST_COMMAND_PATTERNS.some((p) => cmdLower.includes(p));
}

function resolvePersistedOutput(text: string): string {
  const match = text.match(/Full output saved to:\s*(\S+)/);
  if (match) {
    const filePath = match[1];
    if (existsSync(filePath)) {
      try {
        return readFileSync(filePath, "utf-8");
      } catch {
        // Fall through
      }
    }
  }
  return text;
}

function extractToolResultContent(block: ContentBlock): string[] {
  const results: string[] = [];
  const content = block.content;
  if (typeof content === "string") {
    results.push(resolvePersistedOutput(content));
  } else if (Array.isArray(content)) {
    for (const sub of content) {
      if (sub.type === "text" && sub.text) {
        results.push(resolvePersistedOutput(sub.text));
      }
    }
  }
  return results;
}

export function parseBashTestOutput(content: string): string {
  const pendingToolIds = new Set<string>();
  const results: string[] = [];

  for (const line of parseJsonl(content)) {
    for (const block of getContentBlocks(line)) {
      if (block.type === "tool_use" && (block.name === "Bash" || block.name === "bash")) {
        const input = block.input as Record<string, unknown> | undefined;
        const cmd = (input?.command as string) ?? "";
        if (isTestCommand(cmd) && block.id) {
          pendingToolIds.add(block.id);
        }
      }

      if (block.type === "tool_result") {
        const toolUseId = block.tool_use_id ?? "";
        if (pendingToolIds.has(toolUseId)) {
          results.push(...extractToolResultContent(block));
        }
      }
    }
  }

  return results.join("\n");
}

// ============================================================
// Test evidence extraction (from bash output text)
// ============================================================

interface MatchWithIndex extends RegExpMatchArray {
  index: number;
}

function lastMatch(str: string, regex: RegExp): MatchWithIndex | null {
  const matches = [...str.matchAll(new RegExp(regex.source, "g"))];
  if (matches.length === 0) return null;
  return matches[matches.length - 1] as MatchWithIndex;
}

export function extractTestEvidence(bashOutput: string): TestEvidence {
  // Java/Maven
  if (/BUILD SUCCESS/.test(bashOutput)) {
    const cleaned = bashOutput.replace(/\*\*/g, "");
    const maven = lastMatch(cleaned, /Tests run: \d+, Failures: 0, Errors: 0/);
    if (maven) return { passed: true, evidence: `maven: ${maven[0]}` };
  }

  // Node/Mocha
  const passing = lastMatch(bashOutput, /(\d+) passing/);
  if (passing) {
    const failMatch = lastMatch(bashOutput, /(\d+) failing/);
    if (!failMatch || failMatch[1] === "0" || failMatch.index < passing.index) {
      return { passed: true, evidence: `node: ${passing[0]}` };
    }
  }

  // Vitest
  const vitest = lastMatch(bashOutput, /Tests?\s+\d+ passed/);
  if (vitest) {
    const vitestFailed = lastMatch(bashOutput, /Tests?\s+\d+ failed/);
    if (!vitestFailed || vitestFailed.index < vitest.index) {
      return { passed: true, evidence: `vitest: ${vitest[0]}` };
    }
  }

  // Rust/cargo
  const cargoTest = lastMatch(bashOutput, /test result: ok\. (\d+) passed/);
  if (cargoTest) {
    const cargoFail = lastMatch(bashOutput, /test result:.*(\d+) failed/);
    if (!cargoFail || cargoFail[1] === "0" || cargoFail.index < cargoTest.index) {
      return { passed: true, evidence: `cargo: ${cargoTest[1]} passed` };
    }
  }

  // pytest
  const pytest = lastMatch(bashOutput, /(\d+) passed/);
  if (pytest) {
    const pyFail = lastMatch(bashOutput, /(\d+) failed/);
    if (!pyFail || pyFail[1] === "0" || pyFail.index < pytest.index) {
      return { passed: true, evidence: `pytest: ${pytest[0]}` };
    }
  }

  // Bun
  const bunPass = lastMatch(bashOutput, /(\d+) pass\b/);
  if (bunPass) {
    const bunFail = lastMatch(bashOutput, /(\d+) fail\b/);
    if (!bunFail || bunFail[1] === "0" || bunFail.index < bunPass.index) {
      return { passed: true, evidence: `bun: ${bunPass[0]}` };
    }
  }

  return { passed: false, evidence: "" };
}

/** Analyze new tests from a diff */
export function analyzeNewTests(
  diffContent: string,
  newTestsRequired: boolean | undefined,
): NewTestEvidence {
  if (newTestsRequired === false) {
    return { written: false, evidence: "new_tests_required=false (skipped)" };
  }

  const tests = git.countNewTests(diffContent);
  const assertions = tests.total > 0 ? git.countAssertions(diffContent) : 0;

  if (tests.total > 0 && assertions > 0) {
    const details = [
      tests.java > 0 ? `java: ${tests.java} @Test/@Property` : "",
      tests.ts > 0 ? `ts: ${tests.ts} it/test/describe` : "",
      tests.python > 0 ? `python: ${tests.python} test functions` : "",
      tests.rust > 0 ? `rust: ${tests.rust} #[test]` : "",
    ].filter(Boolean).join("; ");
    return {
      written: true,
      evidence: `${tests.total} new test methods, ${assertions} assertions (${details})`,
    };
  }

  if (tests.total > 0 && assertions === 0) {
    return { written: false, evidence: `${tests.total} test methods but 0 assertions (empty stubs?)` };
  }

  return { written: false, evidence: "" };
}

// ============================================================
// Task ID extraction
// ============================================================

const TASK_ID_PATTERNS: Array<{ re: RegExp; extract: (m: RegExpMatchArray) => string }> = [
  { re: /\*\*Task ID:\*\* ?(T\d+)/, extract: (m) => m[1] },
  { re: /Task ID:? ?(T\d+)/i, extract: (m) => m[1] },
  { re: /Task:? ?(T\d+)/i, extract: (m) => m[1] },
  { re: /^(T\d+)[: -]/, extract: (m) => m[1] },
  { re: /(?:implement|fix|complete|execute|run|start|do|work on|working on) (T\d+)/i, extract: (m) => m[1] },
  { re: /(T\d+) [A-Z]/, extract: (m) => m[1] },
  { re: /\b(T\d+)\b/, extract: (m) => m[1] },
];

export function extractTaskId(prompt: string): string | null {
  for (const { re, extract } of TASK_ID_PATTERNS) {
    const m = prompt.match(re);
    if (m) return extract(m);
  }
  return null;
}

// ============================================================
// Review findings parsing
// ============================================================

/** Check if an agent type is a recognized review agent */
export function isReviewAgent(agentType: string): boolean {
  return REVIEW_SUB_AGENTS.has(agentType);
}

/** Extract CRITICAL/ADVISORY lines and CRITICAL_COUNT */
function extractFindings(block: string): ParsedFindings {
  const cleaned = block.replace(/^```\w*$/gm, "");
  const critical: string[] = [];
  const advisory: string[] = [];

  for (const line of cleaned.split("\n")) {
    const critMatch = line.match(/^[\s\-*]*\*{0,2}CRITICAL(?!_COUNT):?\*{0,2}\s*(.*)/);
    if (critMatch) {
      const text = critMatch[1].trim();
      if (text !== "") critical.push(text);
    }
    const advMatch = line.match(/^[\s\-*]*\*{0,2}ADVISORY(?!_COUNT):?\*{0,2}\s*(.*)/);
    if (advMatch) {
      const text = advMatch[1].trim();
      if (text !== "") advisory.push(text);
    }
  }

  const countMatch = cleaned.match(/^\*{0,2}CRITICAL_COUNT:?\*{0,2}\s*(\d+)/m);
  const criticalCount = countMatch ? Number(countMatch[1]) : null;

  return { critical, advisory, criticalCount };
}

/** Parse Machine Summary block for structured findings */
export function parseMachineSummary(output: string): ParsedFindings | null {
  const headingPattern = /^(?:#{2,4}\s*\*{0,2}Machine Summary\*{0,2}|MACHINE[_ ]SUMMARY)/gim;

  let lastMatchResult: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = headingPattern.exec(output)) !== null) {
    lastMatchResult = m;
  }
  if (!lastMatchResult) return null;

  let block = output.slice(lastMatchResult.index);
  const nextHeading = block.match(/\n#{2,4}\s+[^#]/);
  if (nextHeading && nextHeading.index! > 0) block = block.slice(0, nextHeading.index!);

  return extractFindings(block);
}

/** Legacy fallback: scan entire output for CRITICAL/ADVISORY lines */
export function parseLegacyFindings(output: string): ParsedFindings {
  const critical: string[] = [];
  const advisory: string[] = [];

  const critSection = output.match(/###?\s*Critical(?:\s+Findings)?[\s\S]*?(?=###? |$)/);
  if (critSection) {
    for (const m of critSection[0].matchAll(/^- (?:\*\*)?(.+?)(?:\*\*)?$/gm)) {
      if (m[1] !== "None") critical.push(m[1]);
    }
  }

  const advSection = output.match(/###?\s*Advisory(?:\s+Findings)?[\s\S]*?(?=###? |$)/);
  if (advSection) {
    for (const m of advSection[0].matchAll(/^- (?:\*\*)?(.+?)(?:\*\*)?$/gm)) {
      if (m[1] !== "None") advisory.push(m[1]);
    }
  }

  if (critical.length === 0 && advisory.length === 0) {
    return extractFindings(output);
  }

  const countMatch = output.match(/\*{0,2}CRITICAL_COUNT:?\*{0,2}\s*(\d+)/);
  const criticalCount = countMatch ? Number(countMatch[1]) : null;

  return { critical, advisory, criticalCount };
}

/** Merge new findings into a task (pure, accumulates) */
export function mergeFindings(task: Task, findings: ParsedFindings): Task {
  const newStatus: ReviewStatus = (findings.criticalCount ?? 0) > 0 ? "blocked" : "passed";
  const reviewStatus: ReviewStatus = task.review_status === "blocked" ? "blocked" : newStatus;

  return {
    ...task,
    review_status: reviewStatus,
    critical_findings: [...(task.critical_findings ?? []), ...findings.critical],
    advisory_findings: [...(task.advisory_findings ?? []), ...findings.advisory],
  };
}
