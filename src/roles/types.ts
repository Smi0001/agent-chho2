import { z } from "zod";
import { WorkflowSpecSchema } from "../orchestration/types.js";

export const TaskSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  /** Declared step plan; enables real progress + ETA (feature J). */
  steps: z.array(z.string()).default([]),
  /** Named inputs the shell will prompt for. */
  inputs: z.array(z.string()).default([]),
  /**
   * Optional subset of the role's capabilities this task actually needs. When set,
   * only these MCP servers are connected for the run (fewer servers to start, fewer
   * tools in context). Defaults to the role's full capability set when omitted.
   */
  capabilities: z.array(z.string()).optional(),
  /**
   * Optional allowlist of MCP tool names ("<server>.<tool>") this task should expose
   * to the model. When set, only these are offered (fewer tools = easier, more
   * reliable selection, especially for smaller models). Unset = all tools.
   */
  tools: z.array(z.string()).optional(),
  /**
   * Optional multi-agent fan-out for this task. When set, the task runs through
   * src/orchestration/engine.ts (pipeline or parallel sub-agents) instead of a
   * single provider.run() call. Declared purely in the role YAML — no core
   * changes needed to add a workflow to a new task.
   */
  workflow: WorkflowSpecSchema.optional(),
});
export type Task = z.infer<typeof TaskSchema>;

export const RoleSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().default(""),
  persona: z.string(),
  /** MCP server capabilities this role connects (e.g. playwright, github). */
  capabilities: z.array(z.string()).default([]),
  tasks: z.array(TaskSchema).default([]),
  guardrails: z
    .object({
      /** Outward write actions pre-approved under permissions.mode = allowlist. */
      allowWrites: z.array(z.string()).default([]),
    })
    .default({ allowWrites: [] }),
});
export type Role = z.infer<typeof RoleSchema>;
