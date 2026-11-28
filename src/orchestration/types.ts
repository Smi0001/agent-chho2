import { z } from "zod";

/**
 * One sub-agent in a task's workflow. `goal` is a template string: in pipeline
 * mode, the literal "{{prior}}" is substituted with the joined text of every
 * previous step's result before the step runs.
 */
export const WorkflowStepSchema = z.object({
  id: z.string(),
  label: z.string(),
  goal: z.string(),
  /** Overrides the role's capabilities/tools for this step only (same meaning as
   *  Task.capabilities/Task.tools). Defaults to the parent task's values. */
  capabilities: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
});
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowSpecSchema = z.object({
  /** "pipeline": steps run sequentially, each seeing prior steps' output via
   *  "{{prior}}". "parallel": steps run concurrently (capped by
   *  orchestration.maxConcurrentAgents), independent of each other. */
  mode: z.enum(["pipeline", "parallel"]),
  steps: z.array(WorkflowStepSchema).min(1),
  /** Parallel mode only: after all steps complete, run one more step (same shape,
   *  with "{{prior}}" = every step's output joined) to synthesize a single result. */
  synthesize: z.boolean().default(false),
});
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;
