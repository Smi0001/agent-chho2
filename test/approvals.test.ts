import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadApprovals, approvedForRole, persistApproval } from "../src/permissions/approvals.js";
import { timeoutChoice, writePromptMessage, armWriteCountdown } from "../src/orchestrator.js";

function tempFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "chho2-approvals-"));
  return { file: path.join(dir, "approvals.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("approvals: missing file means none", () => {
  const { file, cleanup } = tempFile();
  try {
    assert.deepEqual(loadApprovals(file), {});
    assert.deepEqual(approvedForRole("qa", file), []);
  } finally {
    cleanup();
  }
});

test("approvals: persist round-trips, dedupes, sorts, scopes per role", () => {
  const { file, cleanup } = tempFile();
  try {
    persistApproval("qa", "atlassian.addCommentToJiraIssue", file);
    persistApproval("qa", "github.add_issue_comment", file);
    persistApproval("qa", "atlassian.addCommentToJiraIssue", file); // duplicate
    persistApproval("dev", "github.create_pull_request", file);
    assert.deepEqual(approvedForRole("qa", file), [
      "atlassian.addCommentToJiraIssue",
      "github.add_issue_comment",
    ]);
    // Per-role scope: qa's approval does not leak to dev.
    assert.deepEqual(approvedForRole("dev", file), ["github.create_pull_request"]);
    assert.equal(approvedForRole("dev", file).includes("atlassian.addCommentToJiraIssue"), false);
  } finally {
    cleanup();
  }
});

test("approvals: corrupt or wrong-shape file counts as none and is recoverable", () => {
  const { file, cleanup } = tempFile();
  try {
    writeFileSync(file, "not json {{{");
    assert.deepEqual(loadApprovals(file), {});
    writeFileSync(file, JSON.stringify(["a", "b"]));
    assert.deepEqual(loadApprovals(file), {});
    writeFileSync(file, JSON.stringify({ qa: "not-a-list", dev: ["ok.tool", 42] }));
    assert.deepEqual(loadApprovals(file), { dev: ["ok.tool"] });
    // A persist after corruption rewrites a valid file.
    persistApproval("qa", "atlassian.addCommentToJiraIssue", file);
    assert.deepEqual(approvedForRole("qa", file), ["atlassian.addCommentToJiraIssue"]);
  } finally {
    cleanup();
  }
});

test("timeoutChoice: proceed allows once, wait and deny both deny", () => {
  assert.equal(timeoutChoice("proceed"), "once");
  assert.equal(timeoutChoice("deny"), "deny");
  assert.equal(timeoutChoice("wait"), "deny");
});

test("armWriteCountdown repaints each second and expires on the deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const opts = { message: "" };
  const repaints: string[] = [];
  const output = {
    emit: () => {
      repaints.push(opts.message);
      return true;
    },
  };
  let expired = 0;
  const stop = armWriteCountdown(
    { onTimeout: "deny", promptTimeoutSeconds: 3 },
    "atlassian.addCommentToJiraIssue",
    opts,
    () => {
      expired += 1;
    },
    output,
  );

  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(expired, 0, "must not expire before the deadline");
  assert.deepEqual(
    repaints.map((m) => m.match(/in (\d+)s/)?.[1]),
    ["2", "1"],
    "headline counts down once a second",
  );

  t.mock.timers.tick(1000);
  assert.equal(expired, 1, "expires on the deadline");
  // The ticker stops with the deadline: no repaint after expiry.
  const paintedAtExpiry = repaints.length;
  t.mock.timers.tick(5000);
  assert.equal(repaints.length, paintedAtExpiry);
  assert.equal(expired, 1, "expires exactly once");
  stop();
});

test("armWriteCountdown arms nothing when onTimeout is wait", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const opts = { message: "unchanged" };
  let expired = 0;
  const stop = armWriteCountdown(
    { onTimeout: "wait", promptTimeoutSeconds: 3 },
    "atlassian.addCommentToJiraIssue",
    opts,
    () => {
      expired += 1;
    },
    { emit: () => true },
  );
  t.mock.timers.tick(60_000);
  assert.equal(expired, 0);
  assert.equal(opts.message, "unchanged");
  stop();
});

test("armWriteCountdown stop() cancels both the deadline and the repaints", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const opts = { message: "" };
  let repaints = 0;
  let expired = 0;
  const stop = armWriteCountdown(
    { onTimeout: "deny", promptTimeoutSeconds: 5 },
    "tool",
    opts,
    () => {
      expired += 1;
    },
    {
      emit: () => {
        repaints += 1;
        return true;
      },
    },
  );
  t.mock.timers.tick(1000);
  stop();
  t.mock.timers.tick(60_000);
  assert.equal(repaints, 1, "no repaint after stop");
  assert.equal(expired, 0, "no expiry after stop (the user answered)");
});

test("writePromptMessage states the deadline only when one applies", () => {
  const tool = "atlassian.addCommentToJiraIssue";
  assert.equal(
    writePromptMessage(tool, { onTimeout: "wait", promptTimeoutSeconds: 10 }),
    `Allow outward write "${tool}"?`,
  );
  assert.equal(
    writePromptMessage(tool, { onTimeout: "deny", promptTimeoutSeconds: 10 }),
    `Allow outward write "${tool}"? (no answer in 10s = denied)`,
  );
  assert.equal(
    writePromptMessage(tool, { onTimeout: "proceed", promptTimeoutSeconds: 30 }),
    `Allow outward write "${tool}"? (no answer in 30s = allowed once)`,
  );
});
