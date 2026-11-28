import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeRunState, readRunState, deleteRunState, type RunState } from "../src/resume/state.js";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "chho2-runstate-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sampleState(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: "run-1",
    roleId: "qa",
    taskId: "verify-ticket",
    inputs: { ticket: "PROJ-1" },
    provider: { id: "claude-agent", model: "claude-opus-4-8" },
    rateLimit: { scope: "subscription-5h", resetAt: new Date("2030-01-01T00:00:00.000Z") },
    resume: { kind: "claude-session", sessionId: "sess-123" },
    pausedAt: "2029-12-31T23:00:00.000Z",
    status: "paused",
    ...overrides,
  };
}

test("readRunState: missing run returns null", async () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.equal(await readRunState("nope", dir), null);
  } finally {
    cleanup();
  }
});

test("writeRunState/readRunState: round-trips exactly, resetAt restored as a Date", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const state = sampleState();
    await writeRunState(state, dir);
    const back = await readRunState("run-1", dir);
    assert.ok(back!.rateLimit.resetAt instanceof Date);
    assert.equal(back!.rateLimit.resetAt!.getTime(), state.rateLimit.resetAt!.getTime());
    assert.deepEqual({ ...back, rateLimit: undefined }, { ...state, rateLimit: undefined });
  } finally {
    cleanup();
  }
});

test("writeRunState: redacts secret-shaped keys anywhere in the state", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const state = sampleState({
      resume: {
        kind: "message-transcript",
        messages: [{ role: "tool", content: [{ type: "tool-result", apiKey: "sk-super-secret" }] }],
      },
    });
    await writeRunState(state, dir);
    const back = await readRunState("run-1", dir);
    const msg = (back!.resume as { messages: unknown[] }).messages[0] as { content: Array<Record<string, unknown>> };
    assert.equal(msg.content[0]!.apiKey, "[redacted]");
  } finally {
    cleanup();
  }
});

test("readRunState: a corrupt file throws instead of silently returning null", async () => {
  const { dir, cleanup } = tempDir();
  try {
    writeFileSync(path.join(dir, "run-2.json"), "not json {{{");
    await assert.rejects(readRunState("run-2", dir), /Corrupt run-state file/);
  } finally {
    cleanup();
  }
});

test("deleteRunState: removes the file; a missing file is a no-op", async () => {
  const { dir, cleanup } = tempDir();
  try {
    await writeRunState(sampleState(), dir);
    assert.ok(await readRunState("run-1", dir));
    await deleteRunState("run-1", dir);
    assert.equal(await readRunState("run-1", dir), null);
    await deleteRunState("run-1", dir); // no-op, must not throw
  } finally {
    cleanup();
  }
});
