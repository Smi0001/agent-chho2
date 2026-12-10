import type { TokenUsage } from "../providers/types.js";
import type { WorkflowSpec, WorkflowStep } from "./types.js";

export interface StepRunResult {
  text: string;
  usage: TokenUsage;
  costUsd?: number;
}

/** Executes one sub-agent's goal. Supplied by the orchestrator so every sub-agent
 *  goes through the same permission/audit/provider plumbing as a plain task. */
export type StepRunner = (step: WorkflowStep) => Promise<StepRunResult>;

export interface WorkflowProgress {
  stepIndex: number;
  completedOutputs: Record<string, string>;
}

export interface WorkflowResult {
  text: string;
  usage: TokenUsage;
  costUsd?: number;
  stepCount: number;
}

/** Thrown when a step fails partway through a workflow; carries exactly enough to
 *  resume (completed steps' outputs) without re-running them. `cause` is the
 *  original error (e.g. a rate-limit-classifiable one). */
export class WorkflowPauseError extends Error {
  constructor(
    readonly sourceError: unknown,
    readonly progress: WorkflowProgress,
  ) {
    super(sourceError instanceof Error ? sourceError.message : String(sourceError));
    this.name = "WorkflowPauseError";
  }
}

function sumUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheCreation: (a.cacheCreation ?? 0) + (b.cacheCreation ?? 0),
    total: a.total + b.total,
  };
}

/** A tiny concurrency-limited runner. MCP servers (and the SDK's own agentic
 *  loop) spawn their own child processes per run, so unbounded Promise.all over
 *  many sub-agents can exhaust Docker/host resources — this caps how many run
 *  at once. */
function runLimited<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]!, i);
    }
  });
  return Promise.all(workers).then(() => undefined);
}

function substitutePrior(goal: string, prior: string): string {
  return goal.includes("{{prior}}") ? goal.replaceAll("{{prior}}", prior) : goal;
}

function joinOutputs(steps: WorkflowStep[], completed: Record<string, string>): string {
  return steps
    .filter((s) => s.id in completed)
    .map((s) => `## ${s.label}\n${completed[s.id]}`)
    .join("\n\n");
}

/**
 * Run a declared workflow (pipeline or parallel fan-out) through `runStep`.
 * `resumeFrom` lets a resumed run skip steps already completed before a pause.
 */
export async function runWorkflow(
  spec: WorkflowSpec,
  runStep: StepRunner,
  opts: { maxConcurrentAgents: number; resumeFrom?: WorkflowProgress },
): Promise<WorkflowResult> {
  const completedOutputs: Record<string, string> = { ...(opts.resumeFrom?.completedOutputs ?? {}) };
  let usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
  let costUsd: number | undefined;

  const accumulate = (r: StepRunResult) => {
    usage = sumUsage(usage, r.usage);
    if (r.costUsd !== undefined) costUsd = (costUsd ?? 0) + r.costUsd;
  };

  if (spec.mode === "pipeline") {
    const startAt = spec.steps.findIndex((s) => !(s.id in completedOutputs));
    for (let i = startAt === -1 ? spec.steps.length : startAt; i < spec.steps.length; i++) {
      const step = spec.steps[i]!;
      const prior = joinOutputs(spec.steps.slice(0, i), completedOutputs);
      try {
        const r = await runStep({ ...step, goal: substitutePrior(step.goal, prior) });
        accumulate(r);
        completedOutputs[step.id] = r.text;
      } catch (err) {
        throw new WorkflowPauseError(err, { stepIndex: Object.keys(completedOutputs).length, completedOutputs });
      }
    }
  } else {
    const pending = spec.steps.filter((s) => !(s.id in completedOutputs));
    let firstError: unknown;
    await runLimited(pending, opts.maxConcurrentAgents, async (step) => {
      if (firstError) return; // a sibling already failed; stop starting new steps
      try {
        const r = await runStep(step);
        accumulate(r);
        completedOutputs[step.id] = r.text;
      } catch (err) {
        firstError ??= err;
      }
    });
    if (firstError) {
      throw new WorkflowPauseError(firstError, {
        stepIndex: Object.keys(completedOutputs).length,
        completedOutputs,
      });
    }
    if (spec.synthesize) {
      const prior = joinOutputs(spec.steps, completedOutputs);
      try {
        const r = await runStep({
          id: "__synthesis__",
          label: "Synthesis",
          goal: `Synthesize a single, coherent result from these sub-agent outputs:\n\n${prior}`,
        });
        accumulate(r);
        completedOutputs.__synthesis__ = r.text;
      } catch (err) {
        throw new WorkflowPauseError(err, {
          stepIndex: Object.keys(completedOutputs).length,
          completedOutputs,
        });
      }
    }
  }

  const text = completedOutputs.__synthesis__ ?? joinOutputs(spec.steps, completedOutputs);
  return { text, usage, costUsd, stepCount: spec.steps.length };
}
