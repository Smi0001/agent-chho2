import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyRunError } from "../src/resume/detect.js";
import { ClaudeAgentRunError } from "../src/providers/claude-agent.js";
import type { RateLimitInfo } from "../src/providers/types.js";

test("classifyRunError: a captured signal always wins, regardless of the error", () => {
  const captured: RateLimitInfo = { scope: "subscription-5h", resetAt: new Date("2030-01-01T00:00:00Z") };
  assert.deepEqual(classifyRunError("claude-agent", new Error("whatever"), captured), captured);
  assert.deepEqual(classifyRunError("vercel", null, captured), captured);
});

test("classifyRunError: claude-agent coarse rate_limit/overloaded signal -> api-quota, no exact reset", () => {
  const rl = classifyRunError(
    "claude-agent",
    new ClaudeAgentRunError("failed", { status: 429, kind: "rate_limit" }),
  );
  assert.deepEqual(rl, { scope: "api-quota" });

  const overloaded = classifyRunError(
    "claude-agent",
    new ClaudeAgentRunError("failed", { status: null, kind: "overloaded" }),
  );
  assert.deepEqual(overloaded, { scope: "api-quota" });
});

test("classifyRunError: claude-agent non-rate-limit errors are not a pause", () => {
  assert.equal(
    classifyRunError("claude-agent", new ClaudeAgentRunError("failed", { status: 400, kind: "invalid_request" })),
    null,
  );
  assert.equal(classifyRunError("claude-agent", new Error("plain failure")), null);
});

test("classifyRunError: vercel 429 reads retry-after as a relative delta", () => {
  const rl = classifyRunError("vercel", {
    statusCode: 429,
    responseHeaders: { "retry-after": "30" },
  });
  assert.equal(rl?.scope, "api-quota");
  assert.ok(rl?.resetAt);
  const deltaMs = rl!.resetAt!.getTime() - Date.now();
  assert.ok(Math.abs(deltaMs - 30_000) < 2000, `expected ~30s ahead, got ${deltaMs}ms`);
});

test("classifyRunError: vercel 429 reads an anthropic reset header as an absolute epoch", () => {
  const resetEpochSec = Math.floor(Date.now() / 1000) + 3600;
  const rl = classifyRunError("vercel", {
    statusCode: 429,
    responseHeaders: { "anthropic-ratelimit-requests-reset": String(resetEpochSec) },
  });
  assert.equal(rl?.scope, "api-quota");
  assert.equal(rl?.resetAt?.getTime(), resetEpochSec * 1000);
});

test("classifyRunError: vercel retryable non-429 has no reset-time concept", () => {
  const rl = classifyRunError("vercel", { statusCode: 503, isRetryable: true });
  assert.deepEqual(rl, { scope: "unknown" });
});

test("classifyRunError: vercel non-retryable errors are not a pause", () => {
  assert.equal(classifyRunError("vercel", { statusCode: 400, isRetryable: false }), null);
  assert.equal(classifyRunError("vercel", new Error("not an APICallError")), null);
});

test("classifyRunError: unknown provider id never pauses", () => {
  assert.equal(classifyRunError("some-other-provider", new Error("x")), null);
});
