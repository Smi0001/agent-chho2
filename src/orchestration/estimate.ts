import type { WorkflowSpec } from "./types.js";

/** Rough per-sub-agent token footprint, used only to size the opt-in prompt's
 *  estimate — not a billing figure. Based on typical single-task runs observed in
 *  this project's audit logs (a handful of tool calls plus narration/report text). */
const EST_TOKENS_PER_STEP = 20_000;

export interface WorkflowEstimate {
  stepCount: number;
  /** +1 when parallel mode's synthesize step adds one more agent call. */
  agentCount: number;
  estTokens: number;
}

export function estimateWorkflowTokens(spec: WorkflowSpec): WorkflowEstimate {
  const agentCount = spec.steps.length + (spec.mode === "parallel" && spec.synthesize ? 1 : 0);
  return { stepCount: spec.steps.length, agentCount, estTokens: agentCount * EST_TOKENS_PER_STEP };
}
