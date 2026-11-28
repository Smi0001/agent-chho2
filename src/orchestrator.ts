import { randomUUID } from "node:crypto";
import type { Config } from "./config/schema.js";
import type { Role, Task } from "./roles/types.js";
import { select, isCancel } from "@clack/prompts";
import { resolveCapabilities, missingRequiredEnv, isOutwardWrite, canonicalToolName } from "./mcp/registry.js";
import { unauthedInteractiveCaps } from "./mcp/auth.js";
import { decide } from "./permissions/policy.js";
import { approvedForRole, persistApproval } from "./permissions/approvals.js";
import { createProvider } from "./providers/registry.js";
import { AuditLogger, memSnapshot } from "./audit/logger.js";
import { makeNotifier } from "./notify/notifier.js";
import type {
  ModelProvider,
  PermissionFn,
  PermissionVerdict,
  RateLimitInfo,
  RunResult,
  RunStep,
  TokenUsage,
} from "./providers/types.js";
import type { WorkflowStep } from "./orchestration/types.js";
import { runWorkflow, WorkflowPauseError, type StepRunner, type WorkflowResult } from "./orchestration/engine.js";
import { estimateWorkflowTokens } from "./orchestration/estimate.js";
import { classifyRunError } from "./resume/detect.js";
import { writeRunState, readRunState, deleteRunState, type RunState, type ResumeHandle } from "./resume/state.js";
import { registerResume } from "./resume/scheduler.js";

// Tools that are never allowed, regardless of permission mode.
const HARD_DENY = [/run_code_unsafe/i];
// Built-in mutating tools — disabled; roles act through their MCP capabilities.
const MUTATING_BUILTINS = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

export interface RunTaskArgs {
  role: Role;
  task: Task;
  inputs: Record<string, string>;
  config: Config;
}

export async function runTask(args: RunTaskArgs): Promise<void> {
  const runId = `${isoNow().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  await runOrResume({ ...args, runId });
}

/**
 * Re-enter a run paused earlier for a rate limit: reconstructs the provider call
 * (session resume for claude-agent, transcript replay for vercel) and continues
 * from the paused workflow step, if any. Called by `agent-chho2 resume <runId>`
 * (direct or OS-scheduler-invoked) and by the in-process foreground-poll fallback.
 */
export async function resumeTask(runId: string, roles: Role[], config: Config): Promise<void> {
  const state = await readRunState(runId);
  if (!state) {
    console.error(`No paused run found for ${runId} (already resumed, or its state file is gone).`);
    process.exitCode = 1;
    return;
  }
  const role = roles.find((r) => r.id === state.roleId);
  const task = role?.tasks.find((t) => t.id === state.taskId);
  if (!role || !task) {
    console.error(`Paused run ${runId} refers to an unknown role/task (${state.roleId}/${state.taskId}).`);
    process.exitCode = 1;
    return;
  }
  // Honor the provider config recorded at pause time, not whatever config.provider
  // says now, so a mid-config-change resume still continues the same conversation
  // with the same brain.
  await runOrResume({
    role,
    task,
    inputs: state.inputs,
    config: { ...config, provider: state.provider },
    runId,
    resumeState: state,
  });
}

interface InternalRunArgs extends RunTaskArgs {
  runId: string;
  resumeState?: RunState;
  pollAttempt?: number;
}

type AggregatedResult = {
  text: string;
  usage: TokenUsage;
  costUsd?: number;
  contextWindow?: number;
  contextUsed?: number;
};

async function runOrResume({
  role,
  task,
  inputs,
  config,
  runId,
  resumeState,
  pollAttempt,
}: InternalRunArgs): Promise<void> {
  const audit = new AuditLogger(config.audit.dir, runId);
  const notifier = makeNotifier(config.notify);
  const provider = await createProvider(config.provider);
  await provider.ensureReady();

  console.log(`\n▶ ${role.label} / ${task.label}${resumeState ? " (resuming)" : ""}`);
  console.log(
    `  provider: ${config.provider.id} (${config.provider.model})  ·  outputStyle: ${config.outputStyle}`,
  );
  console.log(`  permissions: ${config.permissions.mode}`);

  const sessionGrants = new Set<string>();
  const permission = makePermission({ role, task, config, audit, notifier, sessionGrants });

  // Signals captured across however many sub-agent steps this run makes, read back
  // in the catch block below to classify (and resume from) a rate-limit pause.
  let capturedRateLimit: RateLimitInfo | undefined;
  let sessionId: string | undefined;
  let latestMessages: unknown[] | undefined;
  // Only the first step actually executed after a resume should replay the saved
  // session/transcript — every step after that starts its own fresh conversation.
  let resumeHandleConsumed = false;

  let stepNo = 0;
  const makeOnStep =
    (prefix: string) =>
    (step: RunStep): void => {
      if (step.kind === "tool-call" && step.toolName) {
        stepNo += 1;
        console.log(`  ⚙ [${prefix}${stepNo}] ${step.toolName}`);
      } else if (step.kind === "text" && step.text?.trim()) {
        console.log(`  · ${prefix}${truncate(step.text.trim().split("\n")[0] ?? "", 120)}`);
      }
    };

  const runOneStep = async (step: WorkflowStep, prefix: string): Promise<RunResult> => {
    const useResume = !resumeHandleConsumed && resumeState !== undefined;
    resumeHandleConsumed = true;
    return runAgentStep({
      role,
      task,
      step,
      config,
      provider,
      audit,
      permission,
      onStep: makeOnStep(prefix),
      onRateLimit: (info) => {
        capturedRateLimit = info;
      },
      onSessionId: (id) => {
        sessionId = id;
      },
      onMessages: (msgs) => {
        latestMessages = msgs;
      },
      resumeSessionId: useResume && resumeState!.resume.kind === "claude-session" ? resumeState!.resume.sessionId : undefined,
      resumeMessages:
        useResume && resumeState!.resume.kind === "message-transcript" ? resumeState!.resume.messages : undefined,
    });
  };

  const runStep: StepRunner = async (step) => {
    const r = await runOneStep(step, `${step.label}: `);
    return { text: r.text, usage: r.usage, costUsd: r.costUsd };
  };

  const startedMs = Date.now();
  try {
    let aggregated: AggregatedResult;
    if (task.workflow) {
      const decision = await maybeConfirmWorkflow(task.label, task.workflow, config, Boolean(resumeState));
      if (decision === "cancelled") {
        console.log("Cancelled.");
        return;
      }
      if (decision === "single") {
        aggregated = await runOneStep({ id: task.id, label: task.label, goal: buildGoal(task, inputs) }, "");
      } else {
        const wf: WorkflowResult = await runWorkflow(task.workflow, runStep, {
          maxConcurrentAgents: config.orchestration.maxConcurrentAgents,
          resumeFrom: resumeState?.workflow,
        });
        aggregated = wf;
      }
    } else {
      aggregated = await runOneStep({ id: task.id, label: task.label, goal: buildGoal(task, inputs) }, "");
    }
    await reportSuccess({ role, task, audit, notifier, startedMs, aggregated });
    await deleteRunState(runId);
  } catch (err) {
    const progress = err instanceof WorkflowPauseError ? err.progress : undefined;
    const cause = err instanceof WorkflowPauseError ? err.sourceError : err;
    const rateLimit = classifyRunError(config.provider.id, cause, capturedRateLimit);
    if (rateLimit && config.resume.enabled) {
      await pauseAndSchedule({
        runId,
        role,
        task,
        inputs,
        config,
        audit,
        notifier,
        rateLimit,
        sessionId,
        latestMessages,
        workflow: progress,
        pollAttempt: pollAttempt ?? 0,
      });
      return;
    }
    await reportFailure({ role, task, audit, notifier, err: cause });
  }
}

/** Shows the opt-in/skip prompt for a workflow task (estimated token usage bump),
 *  unless confirmation is off, there's no TTY to ask on, or this is a resume (never
 *  re-prompt mid-workflow). */
async function maybeConfirmWorkflow(
  taskLabel: string,
  spec: Task["workflow"],
  config: Config,
  isResuming: boolean,
): Promise<"run" | "single" | "cancelled"> {
  if (!spec) return "run";
  if (isResuming || !config.orchestration.confirmBeforeFanOut || !process.stdin.isTTY) return "run";
  const est = estimateWorkflowTokens(spec);
  const choice = await select({
    message:
      `"${taskLabel}" declares a ${spec.mode} workflow: ${est.agentCount} sub-agent` +
      `${est.agentCount === 1 ? "" : "s"}, ~${est.estTokens.toLocaleString()} tokens estimated (rough, not a billing figure). Proceed?`,
    options: [
      { value: "run" as const, label: "Run as planned" },
      { value: "single" as const, label: "Skip — run as a single agent instead" },
      { value: "cancel" as const, label: "Cancel" },
    ],
    initialValue: "run" as const,
  });
  if (isCancel(choice) || choice === "cancel") return "cancelled";
  return choice;
}

function makePermission({
  role,
  task,
  config,
  audit,
  notifier,
  sessionGrants,
}: {
  role: Role;
  task: Task;
  config: Config;
  audit: AuditLogger;
  notifier: ReturnType<typeof makeNotifier>;
  sessionGrants: Set<string>;
}): PermissionFn {
  return async (toolName: string, input: Record<string, unknown>): Promise<PermissionVerdict> => {
    if (HARD_DENY.some((re) => re.test(toolName))) {
      await audit.log({
        ts: isoNow(), role: role.id, task: task.id, action: toolName,
        mode: config.permissions.mode, payload: input, result: "skipped",
        error: "hard-denied (dangerous/RCE-equivalent tool)",
      });
      console.log(`  ⛔ denied ${toolName} (disabled: RCE-equivalent)`);
      return { allow: false, message: "This tool is disabled by chho2 (RCE-equivalent)." };
    }
    if (MUTATING_BUILTINS.has(toolName)) {
      await audit.log({
        ts: isoNow(), role: role.id, task: task.id, action: toolName,
        mode: config.permissions.mode, payload: input, result: "skipped",
        error: "mutating built-in not allowed for this task",
      });
      console.log(`  ⛔ denied ${toolName} (use MCP tools; file/shell mutation disabled)`);
      return { allow: false, message: "Use the role's MCP tools; built-in mutation is disabled." };
    }
    // Reads are always allowed (audited). Outward writes go through the permission
    // policy: pre-approved on the role's allowlist (or this run's grants), else the
    // configured mode decides — and an "ask" outcome prompts the user to approve.
    const action = canonicalToolName(toolName);
    const outward = isOutwardWrite(toolName);
    if (!outward) {
      await audit.log({
        ts: isoNow(), role: role.id, task: task.id, action,
        mode: config.permissions.mode, payload: input, result: "ok",
      });
      return { allow: true };
    }
    // Approvals the user persisted at an earlier prompt ("always for this role").
    // They pre-approve in every mode: extend the allowlist, and skip the ask prompt.
    const persisted = approvedForRole(role.id);
    const allowlist = [...role.guardrails.allowWrites, ...sessionGrants, ...persisted];
    let decision = decide(config.permissions, { action, outward, summary: action }, allowlist);
    if (decision === "ask" && persisted.includes(action)) decision = "allow";
    if (decision === "ask") {
      // Escalate: tell the user a run is waiting on their approval, then prompt.
      await notifier.send(
        `⏳ ${role.label} / ${task.label} — approval needed`,
        `Approval needed for outward write: ${action}`,
      );
      const choice = await confirmWrite(action, config.permissions);
      if (choice !== "deny") sessionGrants.add(action);
      if (choice === "always") persistApproval(role.id, action);
      decision = choice === "deny" ? "deny" : "allow";
    }
    await audit.log({
      ts: isoNow(), role: role.id, task: task.id, action,
      mode: config.permissions.mode, payload: input,
      result: decision === "allow" ? "ok" : "skipped",
      error: decision === "allow" ? undefined : "outward write not approved",
    });
    if (decision === "allow") {
      console.log(`  ✓ allowed write ${action}`);
      return { allow: true };
    }
    console.log(`  ⛔ denied write ${action} (not approved)`);
    return {
      allow: false,
      message:
        `Write "${action}" is not approved. Add it to the role's allowWrites and run ` +
        `with permissions.mode: allowlist, or approve it when prompted.`,
    };
  };
}

interface AgentStepArgs {
  role: Role;
  task: Task;
  step: WorkflowStep;
  config: Config;
  provider: ModelProvider;
  audit: AuditLogger;
  permission: PermissionFn;
  onStep: (step: RunStep) => void;
  onRateLimit: (info: RateLimitInfo) => void;
  onSessionId: (id: string) => void;
  onMessages: (msgs: unknown[]) => void;
  resumeSessionId?: string;
  resumeMessages?: unknown[];
}

/**
 * Runs exactly one sub-agent turn (a plain task's only step, or one workflow
 * step): resolves this step's capabilities, pre-flights interactive auth, and
 * drives the provider. Shared by the plain single-task path and every step of a
 * fan-out workflow, so permission/audit/rate-limit handling never diverges.
 */
async function runAgentStep({
  role,
  task,
  step,
  config,
  provider,
  audit,
  permission,
  onStep,
  onRateLimit,
  onSessionId,
  onMessages,
  resumeSessionId,
  resumeMessages,
}: AgentStepArgs): Promise<RunResult> {
  const capabilities = step.capabilities ?? task.capabilities ?? role.capabilities;
  const { resolved, unknown } = resolveCapabilities(capabilities);
  if (unknown.length) {
    console.warn(`  (skipping unconfigured capabilities: ${unknown.join(", ")})`);
  }
  const ready = resolved.filter((spec) => {
    const missing = missingRequiredEnv(spec);
    if (missing.length) {
      console.warn(`  (skipping ${spec.name}: missing ${missing.join(", ")} in env)`);
      return false;
    }
    return true;
  });

  const needAuth = unauthedInteractiveCaps(ready);
  if (needAuth.length) {
    const cmds = needAuth.map((n) => `agent-chho2 auth ${n}`).join("\n    ");
    await audit.log({
      ts: isoNow(), role: role.id, task: task.id, action: "task.preflight",
      mode: config.permissions.mode, result: "error",
      error: `not authenticated: ${needAuth.join(", ")}`,
    });
    throw new Error(`Not authenticated for: ${needAuth.join(", ")}. Authenticate once, then re-run:\n    ${cmds}`);
  }

  console.log(`  MCP: ${ready.map((r) => r.name).join(", ") || "none"}`);
  const capabilityHints = ready.map((s) => s.promptHint?.()).filter((h): h is string => Boolean(h));

  return provider.run({
    system: [buildSystemPrompt(role, task, config.outputStyle), ...capabilityHints].join("\n\n"),
    messages: [{ role: "user", content: step.goal }],
    mcpServers: ready.map((r) => ({ name: r.name, command: r.command, args: r.args })),
    allowedTools: step.tools ?? task.tools,
    maxTurns: 25,
    permission,
    onStep,
    onRateLimit,
    onSessionId,
    onMessages,
    resumeSessionId,
    resumeMessages,
  });
}

async function reportSuccess({
  role,
  task,
  audit,
  notifier,
  startedMs,
  aggregated,
}: {
  role: Role;
  task: Task;
  audit: AuditLogger;
  notifier: ReturnType<typeof makeNotifier>;
  startedMs: number;
  aggregated: AggregatedResult;
}): Promise<void> {
  const ms = Date.now() - startedMs;
  const mem = memSnapshot();
  const u = aggregated.usage;
  const cacheStr =
    u.cacheRead || u.cacheCreation ? ` (cache r${u.cacheRead ?? 0}/w${u.cacheCreation ?? 0})` : "";
  const ctxPct =
    aggregated.contextWindow && aggregated.contextUsed
      ? Math.round((aggregated.contextUsed / aggregated.contextWindow) * 100)
      : undefined;
  const ctxStr =
    ctxPct !== undefined ? ` · ctx ${ctxPct}% (${aggregated.contextUsed}/${aggregated.contextWindow})` : "";

  console.log("\n── result ──");
  console.log(aggregated.text.trim() || "(no text returned)");
  console.log(
    `\n◷ tokens in ${u.input}, out ${u.output}, total ${u.total}${cacheStr}` +
      (aggregated.costUsd !== undefined ? ` · $${aggregated.costUsd.toFixed(4)}` : "") +
      ` · mem ${mem.rssMB}MB · ${ms} ms${ctxStr}`,
  );
  await audit.log({
    ts: isoNow(), role: role.id, task: task.id, action: "task.complete",
    tokens: u, costEst: aggregated.costUsd, ctxPct, result: "ok",
  });
  console.log(`audit: ${audit.path}`);
  await notifier.send(
    `✅ ${role.label} / ${task.label} — done`,
    `${truncate(aggregated.text.trim() || "(no text returned)", 600)}\n\n` +
      `tokens ${u.total} · ${ms} ms · audit ${audit.path}`,
  );
}

async function reportFailure({
  role,
  task,
  audit,
  notifier,
  err,
}: {
  role: Role;
  task: Task;
  audit: AuditLogger;
  notifier: ReturnType<typeof makeNotifier>;
  err: unknown;
}): Promise<void> {
  const message = (err as Error).message;
  await audit.log({
    ts: isoNow(), role: role.id, task: task.id, action: "task.run", result: "error", error: message,
  });
  console.error(`\n✗ ${message}`);
  console.log(`audit: ${audit.path}`);
  await notifier.send(`🚨 ${role.label} / ${task.label} — ERROR`, `${message}\n\naudit ${audit.path}`);
  process.exitCode = 1;
}

/**
 * Persist a rate-limited run and either schedule an OS-level job to resume it at
 * the exact reset time, or — when there is no exact reset time, or scheduleMethod
 * is "foreground-poll" — keep this process alive and poll with capped backoff.
 */
async function pauseAndSchedule({
  runId,
  role,
  task,
  inputs,
  config,
  audit,
  notifier,
  rateLimit,
  sessionId,
  latestMessages,
  workflow,
  pollAttempt,
}: {
  runId: string;
  role: Role;
  task: Task;
  inputs: Record<string, string>;
  config: Config;
  audit: AuditLogger;
  notifier: ReturnType<typeof makeNotifier>;
  rateLimit: RateLimitInfo;
  sessionId?: string;
  latestMessages?: unknown[];
  workflow?: RunState["workflow"];
  pollAttempt: number;
}): Promise<void> {
  const resume: ResumeHandle = sessionId
    ? { kind: "claude-session", sessionId }
    : { kind: "message-transcript", messages: latestMessages ?? [] };
  const state: RunState = {
    runId, roleId: role.id, taskId: task.id, inputs, provider: config.provider,
    workflow, rateLimit, resume, pausedAt: isoNow(), status: "paused",
  };
  const file = await writeRunState(state);

  const scopeLabel =
    rateLimit.scope === "subscription-5h" ? "5-hour subscription limit"
    : rateLimit.scope === "subscription-7d" ? "7-day subscription limit"
    : rateLimit.scope === "api-quota" ? "API rate limit"
    : "rate limit";
  await audit.log({
    ts: isoNow(), role: role.id, task: task.id, action: "task.pause",
    result: "skipped", error: `rate-limited (${rateLimit.scope})`,
  });

  if (config.resume.scheduleMethod === "os-scheduler" && rateLimit.resetAt) {
    const scheduled = await registerResume(runId, rateLimit.resetAt);
    console.log(`\n⏸ paused — ${scopeLabel}. Resuming ~${rateLimit.resetAt.toISOString()}.`);
    console.log(`  scheduled (${scheduled.method}): ${scheduled.command}`);
    console.log(`  state: ${file}`);
    await audit.log({
      ts: isoNow(), role: role.id, task: task.id, action: "resume.scheduled", result: "ok",
      payload: { method: scheduled.method, command: scheduled.command, resetAt: rateLimit.resetAt.toISOString() },
    });
    await notifier.send(
      `⏸ ${role.label} / ${task.label} — paused (${scopeLabel})`,
      `Resuming automatically around ${rateLimit.resetAt.toISOString()}.\n` +
        `Scheduled via ${scheduled.method}: ${scheduled.command}\n` +
        `Run state: ${file}\nManual resume: agent-chho2 resume ${runId}`,
    );
    return;
  }

  // No exact reset time (classifyRunError couldn't determine one), or
  // scheduleMethod is "foreground-poll": stay alive and retry with backoff instead
  // of scheduling an OS job for an unknown — or deliberately not OS-scheduled — time.
  const backoff = config.resume.pollBackoff;
  const delayMs = Math.min(backoff.initialSeconds * 2 ** pollAttempt, backoff.maxSeconds) * 1000;
  console.log(`\n⏸ paused — ${scopeLabel}. Polling in the foreground (attempt ${pollAttempt + 1}, next in ~${Math.round(delayMs / 1000)}s).`);
  console.log(`  state: ${file}`);
  if (pollAttempt === 0) {
    await notifier.send(
      `⏸ ${role.label} / ${task.label} — paused (${scopeLabel})`,
      `Polling in the foreground to resume automatically.\nRun state: ${file}\nManual resume: agent-chho2 resume ${runId}`,
    );
  }
  await sleep(delayMs);
  await runOrResume({ role, task, inputs, config, runId, resumeState: state, pollAttempt: pollAttempt + 1 });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSystemPrompt(role: Role, task: Task, outputStyle: Config["outputStyle"]): string {
  const style =
    outputStyle === "terse"
      ? "Be extremely terse: sentence fragments, abbreviations, no filler. Preserve technical accuracy."
      : outputStyle === "concise"
        ? "Be concise: short, direct sentences; no preamble."
        : "";
  return [
    role.persona.trim(),
    task.steps.length
      ? "Follow these steps:\n" + task.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")
      : "",
    "Use ONLY the provided MCP tools to interact with the system. Do not use shell or file-mutation tools.",
    "When finished, report a clear, structured result (pass/fail or summary).",
    style,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildGoal(task: Task, inputs: Record<string, string>): string {
  const lines: string[] = [task.description || task.label];
  const entries = Object.entries(inputs);
  if (entries.length) {
    lines.push("\nInputs:");
    for (const [k, v] of entries) lines.push(`- ${k}: ${v}`);
  }
  const missing = task.inputs.filter((i) => !(i in inputs));
  if (missing.length) lines.push(`\n(Missing inputs: ${missing.join(", ")} — proceed with what you have.)`);
  return lines.join("\n");
}

export type WriteChoice = "once" | "always" | "deny";

/** What a prompt timeout (or no-TTY run) resolves to under the onTimeout policy. */
export function timeoutChoice(onTimeout: Config["permissions"]["onTimeout"]): WriteChoice {
  return onTimeout === "proceed" ? "once" : "deny";
}

/** The prompt's headline. When a deadline applies it carries the seconds left, so the
 *  same text works for the first paint and for every countdown tick. */
export function writePromptMessage(
  toolName: string,
  perms: Pick<Config["permissions"], "onTimeout" | "promptTimeoutSeconds">,
  remainingSeconds: number = perms.promptTimeoutSeconds,
): string {
  const q = `Allow outward write "${toolName}"?`;
  if (perms.onTimeout === "wait") return q;
  const outcome = timeoutChoice(perms.onTimeout) === "deny" ? "denied" : "allowed once";
  return `${q} (no answer in ${Math.max(0, remainingSeconds)}s = ${outcome})`;
}

/**
 * Arm the approval prompt's deadline and its once-a-second countdown, and return a
 * stop function. Under `onTimeout: "wait"` nothing is armed and stop is a no-op.
 *
 * The deadline timer owns the decision and the ticker only repaints, so paint drift
 * cannot move the deadline. Repainting works by rewriting `opts.message` (clack reads
 * it on every render) and emitting the output stream's `resize` event, which is
 * clack's own re-render trigger; its frame diff rewrites just the headline line.
 */
export function armWriteCountdown(
  perms: Pick<Config["permissions"], "onTimeout" | "promptTimeoutSeconds">,
  toolName: string,
  opts: { message: string },
  onExpire: () => void,
  output: Pick<NodeJS.EventEmitter, "emit"> = process.stdout,
): () => void {
  if (perms.onTimeout === "wait") return () => {};
  const totalMs = perms.promptTimeoutSeconds * 1000;
  const deadline = Date.now() + totalMs;
  const ticker = setInterval(() => {
    opts.message = writePromptMessage(toolName, perms, Math.ceil((deadline - Date.now()) / 1000));
    output.emit("resize");
  }, 1000);
  const timer = setTimeout(() => {
    clearInterval(ticker);
    onExpire();
  }, totalMs);
  return () => {
    clearInterval(ticker);
    clearTimeout(timer);
  };
}

/** Prompt to approve an outward write: deny, allow for this run, or allow always for
 *  this role (persisted to ~/.chho2/approvals.json). Under onTimeout "deny"/"proceed"
 *  the prompt resolves that way after promptTimeoutSeconds; "wait" waits indefinitely.
 *  With no interactive terminal (e.g. CI) there is no prompt: the timeout policy
 *  decides immediately, and only "proceed" lets the write through. */
async function confirmWrite(toolName: string, perms: Config["permissions"]): Promise<WriteChoice> {
  if (!process.stdin.isTTY) return timeoutChoice(perms.onTimeout);
  const controller = new AbortController();
  let timedOut = false;
  // Mutable so the countdown can rewrite the headline: @clack/prompts reads
  // `message` from this object on every render.
  const opts = {
    message: writePromptMessage(toolName, perms),
    options: [
      { value: "deny" as const, label: "No" },
      { value: "once" as const, label: "Yes, for this run" },
      { value: "always" as const, label: "Yes, always for this role (persisted)" },
    ],
    initialValue: "deny" as WriteChoice,
    signal: controller.signal,
  };
  const stopCountdown = armWriteCountdown(perms, toolName, opts, () => {
    timedOut = true;
    controller.abort();
  });
  const res = await select<WriteChoice>(opts);
  stopCountdown();
  if (timedOut) {
    const choice = timeoutChoice(perms.onTimeout);
    console.log(`  ◷ no answer in ${perms.promptTimeoutSeconds}s — ${choice === "deny" ? "denying" : "proceeding"} (permissions.onTimeout: ${perms.onTimeout})`);
    return choice;
  }
  // A cancelled prompt (Ctrl+C) yields clack's cancel symbol, not a value: deny.
  return res === "once" || res === "always" ? res : "deny";
}

function isoNow(): string {
  return new Date().toISOString();
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
