import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { redact } from "../audit/logger.js";
import type { RateLimitInfo } from "../providers/types.js";
import type { ProviderConfig } from "../config/schema.js";

const DEFAULT_DIR = path.join(homedir(), ".chho2", "runs");

/** Where a paused workflow left off: the current step index and every completed
 *  step's output text, so a pipeline's "{{prior}}" and a parallel synthesis step
 *  can be reconstructed without re-running earlier steps. Absent for a plain
 *  (non-workflow) task. */
export interface WorkflowProgress {
  stepIndex: number;
  completedOutputs: Record<string, string>;
}

/** How to continue the exact paused conversation, not just restart the task. */
export type ResumeHandle =
  | { kind: "claude-session"; sessionId: string }
  | { kind: "message-transcript"; messages: unknown[] };

export interface RunState {
  runId: string;
  roleId: string;
  taskId: string;
  inputs: Record<string, string>;
  /** The provider config active when the run was paused — a resume honors this
   *  rather than whatever config.provider says now, so a mid-config-change resume
   *  still continues the same conversation with the same brain. */
  provider: ProviderConfig;
  workflow?: WorkflowProgress;
  rateLimit: RateLimitInfo;
  resume: ResumeHandle;
  pausedAt: string;
  status: "paused" | "resumed" | "done";
}

function filePath(runId: string, dir: string): string {
  return path.join(dir, `${runId}.json`);
}

/** Persist a paused run. Secret-shaped values anywhere in the state (e.g. a tool
 *  result that happened to echo a token) are redacted first, same as the audit log. */
export async function writeRunState(state: RunState, dir: string = DEFAULT_DIR): Promise<string> {
  const file = filePath(state.runId, dir);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, JSON.stringify(redact(state), null, 2) + "\n", "utf8");
  return file;
}

/** Null when there is no paused run with this id. Throws on a present-but-corrupt
 *  file — unlike approvals.json, this is the only record of in-flight work, so a
 *  corrupt file must surface rather than be silently treated as "nothing to resume". */
export async function readRunState(runId: string, dir: string = DEFAULT_DIR): Promise<RunState | null> {
  try {
    const raw = await fs.readFile(filePath(runId, dir), "utf8");
    const state = JSON.parse(raw) as RunState;
    // JSON has no Date type: resetAt comes back as an ISO string and must be
    // restored, or a later `.toISOString()`/arithmetic on it would throw.
    if (typeof (state.rateLimit as { resetAt?: unknown })?.resetAt === "string") {
      state.rateLimit.resetAt = new Date(state.rateLimit.resetAt as unknown as string);
    }
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Corrupt run-state file for ${runId}: ${(err as Error).message}`);
  }
}

export async function deleteRunState(runId: string, dir: string = DEFAULT_DIR): Promise<void> {
  await fs.rm(filePath(runId, dir), { force: true });
}
