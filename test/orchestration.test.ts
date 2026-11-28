import { test } from "node:test";
import assert from "node:assert/strict";
import { runWorkflow, WorkflowPauseError } from "../src/orchestration/engine.js";
import type { TokenUsage } from "../src/providers/types.js";

function usage(total: number): TokenUsage {
  return { input: total, output: 0, total };
}

test("pipeline: substitutes {{prior}} with the previous step's output", async () => {
  const seenGoals: string[] = [];
  const result = await runWorkflow(
    {
      mode: "pipeline",
      synthesize: false,
      steps: [
        { id: "a", label: "A", goal: "find things" },
        { id: "b", label: "B", goal: "given: {{prior}} — verify" },
      ],
    },
    async (step) => {
      seenGoals.push(step.goal);
      return { text: `${step.id}-result`, usage: usage(10) };
    },
    { maxConcurrentAgents: 2 },
  );
  assert.equal(seenGoals[0], "find things");
  assert.equal(seenGoals[1], "given: ## A\na-result — verify");
  assert.equal(result.text, "## A\na-result\n\n## B\nb-result");
  assert.equal(result.usage.total, 20);
  assert.equal(result.stepCount, 2);
});

test("parallel: respects maxConcurrentAgents (peak concurrency bound)", async () => {
  const steps = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, label: `S${i}`, goal: "go" }));
  let active = 0;
  let peak = 0;
  const result = await runWorkflow(
    { mode: "parallel", synthesize: false, steps },
    async (step) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return { text: step.id, usage: usage(1) };
    },
    { maxConcurrentAgents: 2 },
  );
  assert.ok(peak <= 2, `peak concurrency was ${peak}`);
  assert.equal(result.stepCount, 6);
  assert.equal(result.usage.total, 6);
});

test("parallel + synthesize: runs one more step over every step's joined output", async () => {
  const goals: string[] = [];
  const result = await runWorkflow(
    {
      mode: "parallel",
      synthesize: true,
      steps: [
        { id: "a", label: "A", goal: "a" },
        { id: "b", label: "B", goal: "b" },
      ],
    },
    async (step) => {
      goals.push(step.goal);
      return { text: `${step.id}-out`, usage: usage(1) };
    },
    { maxConcurrentAgents: 2 },
  );
  assert.equal(goals.length, 3);
  assert.ok(goals[2]!.includes("a-out") && goals[2]!.includes("b-out"));
  assert.equal(result.text, "__synthesis__-out");
  assert.equal(result.usage.total, 3);
});

test("pipeline: a failing step throws WorkflowPauseError with completed-so-far progress", async () => {
  await assert.rejects(
    runWorkflow(
      {
        mode: "pipeline",
        synthesize: false,
        steps: [
          { id: "a", label: "A", goal: "a" },
          { id: "b", label: "B", goal: "b" },
        ],
      },
      async (step) => {
        if (step.id === "b") throw new Error("rate limited");
        return { text: "a-out", usage: usage(5) };
      },
      { maxConcurrentAgents: 2 },
    ),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowPauseError);
      assert.equal(err.progress.stepIndex, 1);
      assert.deepEqual(err.progress.completedOutputs, { a: "a-out" });
      assert.equal((err.sourceError as Error).message, "rate limited");
      return true;
    },
  );
});

test("pipeline: resumeFrom skips already-completed steps", async () => {
  const seenIds: string[] = [];
  const result = await runWorkflow(
    {
      mode: "pipeline",
      synthesize: false,
      steps: [
        { id: "a", label: "A", goal: "a" },
        { id: "b", label: "B", goal: "b: {{prior}}" },
      ],
    },
    async (step) => {
      seenIds.push(step.id);
      return { text: `${step.id}-out`, usage: usage(1) };
    },
    { maxConcurrentAgents: 2, resumeFrom: { stepIndex: 1, completedOutputs: { a: "a-out" } } },
  );
  assert.deepEqual(seenIds, ["b"]);
  assert.equal(result.text, "## A\na-out\n\n## B\nb-out");
});

test("parallel: a failing step throws WorkflowPauseError and stops starting new steps", async () => {
  const started: string[] = [];
  await assert.rejects(
    runWorkflow(
      {
        mode: "parallel",
        synthesize: false,
        steps: [
          { id: "a", label: "A", goal: "a" },
          { id: "b", label: "B", goal: "b" },
          { id: "c", label: "C", goal: "c" },
        ],
      },
      async (step) => {
        started.push(step.id);
        if (step.id === "a") throw new Error("boom");
        await new Promise((r) => setTimeout(r, 10));
        return { text: `${step.id}-out`, usage: usage(1) };
      },
      { maxConcurrentAgents: 1 }, // serial: "a" fails before "b"/"c" ever start
    ),
    (err: unknown) => err instanceof WorkflowPauseError,
  );
  assert.deepEqual(started, ["a"]);
});
