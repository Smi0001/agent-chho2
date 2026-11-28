import { z } from "zod";

export const ProviderConfigSchema = z.object({
  id: z.enum(["claude-agent", "vercel"]).default("claude-agent"),
  vendor: z.enum(["anthropic", "openai", "google", "ollama"]).optional(),
  model: z.string().default("claude-opus-4-8"),
  baseURL: z.string().url().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const PermissionsConfigSchema = z.object({
  mode: z.enum(["ask", "allowlist", "auto"]).default("ask"),
  promptTimeoutSeconds: z.number().int().positive().default(10),
  onTimeout: z.enum(["wait", "deny", "proceed"]).default("wait"),
});
export type PermissionsConfig = z.infer<typeof PermissionsConfigSchema>;

export const NotifyConfigSchema = z.object({
  /** Channels to notify on task completion/failure. Env-gated: a channel whose secret
   *  (CHHO2_SMTP_URL / CHHO2_SLACK_WEBHOOK_URL) is unset is skipped, so the effective
   *  channels are those you have configured. Set to [] to turn notifications off. */
  channels: z.array(z.enum(["email", "slack"])).default(["email", "slack"]),
  /** Email recipient (non-secret). Falls back to CHHO2_NOTIFY_EMAIL. */
  email: z.string().email().optional(),
});
export type NotifyConfig = z.infer<typeof NotifyConfigSchema>;

export const AuditConfigSchema = z.object({
  dir: z.string().default("~/.chho2/logs"),
  format: z.literal("jsonl").default("jsonl"),
});
export type AuditConfig = z.infer<typeof AuditConfigSchema>;

export const OrchestrationConfigSchema = z.object({
  /** Cap on concurrently-running sub-agents in a workflow task. Each sub-agent may
   *  spawn its own MCP server child processes (Docker containers, OAuth bridges),
   *  so this bounds host resource usage, not just API concurrency. */
  maxConcurrentAgents: z.number().int().positive().default(3),
  /** Ask (opt-in/skip) before fanning a workflow task out to sub-agents, showing an
   *  estimated token-usage bump. Set to false to always run the declared workflow. */
  confirmBeforeFanOut: z.boolean().default(true),
});
export type OrchestrationConfig = z.infer<typeof OrchestrationConfigSchema>;

export const ResumeConfigSchema = z.object({
  /** Auto-pause and schedule a resume when a run hits a provider rate-limit or
   *  subscription-quota error, instead of failing the run outright. */
  enabled: z.boolean().default(true),
  /** "os-scheduler" registers a one-shot at/schtasks job for the exact reset time;
   *  "foreground-poll" keeps the process alive and polls with backoff instead (no
   *  OS-scheduler mutation, but only survives as long as the process does). */
  scheduleMethod: z.enum(["os-scheduler", "foreground-poll"]).default("os-scheduler"),
  /** Backoff used only when a provider gives no exact reset time (e.g. a raw
   *  API-key 429 via claude-agent) — polled in-process regardless of scheduleMethod. */
  pollBackoff: z
    .object({
      initialSeconds: z.number().int().positive().default(60),
      maxSeconds: z.number().int().positive().default(1800),
    })
    .default({ initialSeconds: 60, maxSeconds: 1800 }),
});
export type ResumeConfig = z.infer<typeof ResumeConfigSchema>;

export const ConfigSchema = z.object({
  provider: ProviderConfigSchema.default({ id: "claude-agent", model: "claude-opus-4-8" }),
  outputStyle: z.enum(["normal", "concise", "terse"]).default("normal"),
  permissions: PermissionsConfigSchema.default({ mode: "ask", promptTimeoutSeconds: 10, onTimeout: "wait" }),
  notify: NotifyConfigSchema.default({ channels: ["email", "slack"] }),
  audit: AuditConfigSchema.default({ dir: "~/.chho2/logs", format: "jsonl" }),
  orchestration: OrchestrationConfigSchema.default({ maxConcurrentAgents: 3, confirmBeforeFanOut: true }),
  resume: ResumeConfigSchema.default({
    enabled: true,
    scheduleMethod: "os-scheduler",
    pollBackoff: { initialSeconds: 60, maxSeconds: 1800 },
  }),
  roleDirs: z.array(z.string()).default([]),
});
export type Config = z.infer<typeof ConfigSchema>;
