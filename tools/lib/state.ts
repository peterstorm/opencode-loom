/**
 * State manager for loom orchestration.
 * Ported from claude-plugins/loom/engine/src/state-manager.ts
 *
 * Simplified: no chmod 444 protection (plugin guard handles access control),
 * no subagent dir resolution. Uses simple atomic write with rename.
 */

import {
  readFileSync, writeFileSync, existsSync,
  renameSync, unlinkSync, mkdirSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { TaskGraph, Phase, SkipFlags } from "./types";
import { STATE_PATH } from "./config";

// --- File locking (simplified from loom's lock.ts) ---

const MAX_LOCK_ATTEMPTS = 50;
const LOCK_RETRY_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isStaleLock(lockDir: string): boolean {
  try {
    const pidFile = join(lockDir, "pid");
    if (!existsSync(pidFile)) return true;
    const pid = Number(readFileSync(pidFile, "utf-8").trim());
    if (isNaN(pid)) return true;
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ESRCH") {
      return true;
    }
    return false;
  }
}

async function withLock<T>(lockFile: string, fn: () => T | Promise<T>): Promise<T> {
  const lockDir = `${lockFile}.lock`;

  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}`);
      break;
    } catch {
      if (attempt === 0 && isStaleLock(lockDir)) {
        try {
          const { rmSync } = await import("node:fs");
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        } catch { /* ignore */ }
      }
      if (attempt === MAX_LOCK_ATTEMPTS - 1) {
        throw new Error(`Could not acquire lock after ${MAX_LOCK_ATTEMPTS} attempts: ${lockFile}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const { rmSync } = await import("node:fs");
      rmSync(lockDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

// --- Find file utility (ported from loom's find-file.ts) ---

export function findFile(dir: string, filename: string): string | null {
  if (!existsSync(dir)) return null;
  try {
    const { readdirSync } = require("node:fs");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === filename) return join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findFile(join(dir, entry.name), filename);
        if (found) return found;
      }
    }
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      process.stderr.write(`findFile error in ${dir}: [${code}] ${(e as Error).message}\n`);
    }
  }
  return null;
}

// --- State Manager ---

export class StateManager {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Create from the default state path */
  static fromDefault(): StateManager | null {
    return existsSync(STATE_PATH) ? new StateManager(STATE_PATH) : null;
  }

  /** Create from explicit path */
  static fromPath(path: string): StateManager | null {
    return existsSync(path) ? new StateManager(path) : null;
  }

  /** Get the state file path */
  getPath(): string {
    return this.path;
  }

  /** Load and validate state */
  load(): TaskGraph {
    const raw = readFileSync(this.path, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`Corrupt state file (invalid JSON): ${this.path} — ${(e as Error).message}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Corrupt state file (not an object): ${this.path}`);
    }
    const obj = parsed as Record<string, unknown>;
    if (!("current_phase" in obj)) throw new Error(`Corrupt state file (missing current_phase): ${this.path}`);
    if (!("phase_artifacts" in obj)) throw new Error(`Corrupt state file (missing phase_artifacts): ${this.path}`);
    if (!("tasks" in obj)) (obj as Record<string, unknown>).tasks = [];
    if (!("wave_gates" in obj)) (obj as Record<string, unknown>).wave_gates = {};
    return obj as unknown as TaskGraph;
  }

  /** Atomically update state via pure transform */
  async update(fn: (state: TaskGraph) => TaskGraph): Promise<void> {
    await this.atomicWrite(() => fn(this.load()));
  }

  /** Replace state entirely */
  async replace(state: TaskGraph): Promise<void> {
    await this.atomicWrite(() => state);
  }

  /** lock → produce → write tmp → rename → unlock */
  private async atomicWrite(produce: () => TaskGraph): Promise<void> {
    const lockFile = join(dirname(this.path), ".state");
    const tmp = `${this.path}.tmp`;
    await withLock(lockFile, () => {
      try {
        writeFileSync(tmp, JSON.stringify(produce(), null, 2));
        renameSync(tmp, this.path);
      } catch (e) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        throw e;
      }
    });
  }
}

// --- Initialization ---

/** Create initial state from skip flags */
export function resolveInitialState(flags: SkipFlags, specDir: string): TaskGraph {
  const skippedPhases: Phase[] = [];
  let currentPhase: Phase = "init";
  let specFile: string | null = null;

  if (flags.skipSpecify) {
    skippedPhases.push("brainstorm", "specify", "clarify");
    currentPhase = "architecture";
    specFile = findFile(specDir, "spec.md");
    if (!specFile) {
      throw new Error(`--skip-specify requires existing spec.md under ${specDir}, but none found`);
    }
  } else if (flags.skipBrainstorm) {
    skippedPhases.push("brainstorm");
    currentPhase = "specify";
  }

  if (flags.skipClarify && !skippedPhases.includes("clarify")) {
    skippedPhases.push("clarify");
  }

  if (flags.skipPlanAlignment && !skippedPhases.includes("plan-alignment")) {
    skippedPhases.push("plan-alignment");
  }

  return {
    current_phase: currentPhase,
    phase_artifacts: {},
    skipped_phases: skippedPhases,
    spec_dir: specDir,
    spec_file: specFile,
    plan_file: null,
    tasks: [],
    wave_gates: {},
  };
}

/** Initialize state file on disk */
export function initializeState(flags: SkipFlags, specDir: string): StateManager {
  const state = resolveInitialState(flags, specDir);
  const dir = dirname(STATE_PATH);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  return new StateManager(STATE_PATH);
}
