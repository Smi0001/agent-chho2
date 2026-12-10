// The only provider-specific layer. Everything else (tools) comes from MCP,
// which is provider-neutral. Swap the brain by implementing ModelProvider.

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: ChatRole;
  content: string;
}

/** A tool exposed to the model, sourced from a connected MCP server. */
export interface ToolDef {
  name: string;
  description?: string;
  inputSchema: unknown; // JSON Schema
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheCreation?: number;
  total: number;
}

export interface RunStep {
  kind: "text" | "tool-call" | "tool-result";
  text?: string;
  toolName?: string;
}

/** An MCP server to launch for an agentic run (capability spec). */
export interface McpServerLaunch {
  name: string;
  command: string;
  args: string[];
}

/**
 * Normalized rate-limit/quota signal, surfaced by a provider while a run is in
 * progress (claude-agent's subscription rate_limit_event) or reconstructed from a
 * thrown error (vercel's APICallError headers). `resetAt` is exact when the
 * provider tells us; otherwise resume falls back to capped backoff polling.
 */
export interface RateLimitInfo {
  resetAt?: Date;
  retryAfterSec?: number;
  scope: "subscription-5h" | "subscription-7d" | "api-quota" | "unknown";
}

export interface PermissionVerdict {
  allow: boolean;
  message?: string;
  updatedInput?: Record<string, unknown>;
}

/** Consulted before each tool call; the orchestrator applies policy + audit here. */
export type PermissionFn = (
  toolName: string,
  input: Record<string, unknown>,
) => Promise<PermissionVerdict>;

export interface RunOptions {
  system: string;
  messages: Message[];
  /** Manual tool list (vercel adapter / future). Unused by the agentic claude path. */
  tools?: ToolDef[];
  callTool?: (name: string, args: unknown) => Promise<unknown>;
  /** MCP servers to connect for an agentic, multi-turn run. */
  mcpServers?: McpServerLaunch[];
  /**
   * Restrict the MCP tools exposed to the model to these canonical "<server>.<tool>"
   * names. When unset, all tools from the connected servers are exposed. Applied by
   * the vercel adapter (helps smaller models pick the right tool); the claude-agent
   * path leaves the full toolset to the model.
   */
  allowedTools?: string[];
  maxTurns?: number;
  /** Permission gate for tool calls (deny-by-default for dangerous tools). */
  permission?: PermissionFn;
  onStep?: (step: RunStep) => void;
  signal?: AbortSignal;
  /** claude-agent only: fires for every subscription rate_limit_event the SDK
   *  streams, with an exact reset time — used to schedule a resume. */
  onRateLimit?: (info: RateLimitInfo) => void;
  /** claude-agent only: the session id from the run's init message, needed to
   *  resume this exact conversation (via `resume: sessionId`) in a later process. */
  onSessionId?: (sessionId: string) => void;
  /** Resume a previous claude-agent session instead of starting a new one
   *  (ignored by providers that don't support cross-process session resume). */
  resumeSessionId?: string;
  /** vercel only: fires with the running transcript (initial messages + every
   *  completed step's generated messages) after each step, so the orchestrator
   *  always holds a resumable transcript even if a later step throws. Opaque to
   *  the orchestrator — round-tripped as-is into `resumeMessages` on a later run. */
  onMessages?: (messages: unknown[]) => void;
  /** vercel only: resume a prior run by replaying its saved transcript instead of
   *  starting a fresh `messages` array (paired with a continuation user turn in
   *  `messages`, appended after this). */
  resumeMessages?: unknown[];
}

export interface RunResult {
  text: string;
  usage: TokenUsage;
  /** Provider-reported cost in USD, when available. */
  costUsd?: number;
  /** Model context window size (tokens), when known. */
  contextWindow?: number;
  /** Peak context actually used in a turn (tokens) — for context-window %. */
  contextUsed?: number;
}

export interface ModelProvider {
  readonly id: string;
  /** Throw with a clear, actionable message if required credentials are missing. */
  ensureReady(): Promise<void>;
  run(opts: RunOptions): Promise<RunResult>;
}
