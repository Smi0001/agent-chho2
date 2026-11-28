import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface ScheduleResult {
  method: "at" | "schtasks" | "foreground-timer";
  /** The exact command (or task definition) registered — always logged verbatim,
   *  never left implicit, per the "always notify + log" decision for this feature. */
  command: string;
}

const SAFETY_BUFFER_MS = 30_000;

/** Single-quote a shell argument (POSIX sh), escaping embedded quotes. */
function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** The exact command this process would need to run again to resume `runId`,
 *  from the same working directory, using this same node binary and entry script
 *  (not relying on `agent-chho2` being on PATH inside a cron/at/Task-Scheduler
 *  environment, which typically has a minimal PATH). */
function resumeCommand(runId: string): string {
  const execPath = process.execPath;
  const script = process.argv[1] ?? "bin/cli.js";
  const cwd = process.cwd();
  return `cd ${shq(cwd)} && ${shq(execPath)} ${shq(script)} resume ${shq(runId)}`;
}

function posixTime(d: Date): string {
  // `at -t` format: [[CC]YY]MMDDhhmm[.ss]
  const p = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `${p(d.getHours())}${p(d.getMinutes())}.${p(d.getSeconds())}`
  );
}

function commandExists(cmd: string): boolean {
  const res = spawnSync("sh", ["-c", `command -v ${cmd}`]);
  return res.status === 0;
}

/** `at`/`atd` path (Linux/macOS): a one-shot job that `atd` removes from its spool
 *  once it runs — no persistent crontab entry, lowest-blast-radius primitive for
 *  "run this once, later". */
function scheduleViaAt(runId: string, fireAt: Date): ScheduleResult | null {
  if (!commandExists("at")) return null;
  const command = resumeCommand(runId);
  const res = spawnSync("at", ["-t", posixTime(fireAt)], { input: command + "\n", encoding: "utf8" });
  if (res.status !== 0) return null;
  return { method: "at", command: `echo ${shq(command)} | at -t ${posixTime(fireAt)}` };
}

/** Windows Task Scheduler: a ONCE trigger with an end boundary and
 *  DeleteExpiredTaskAfter so the task removes itself after it fires, mirroring
 *  the `at` job's self-cleanup. Registered from an XML definition (schtasks'
 *  plain /sc once flags have no delete-after-run option). */
async function scheduleViaSchtasks(runId: string, fireAt: Date): Promise<ScheduleResult | null> {
  if (process.platform !== "win32" || !commandExists("schtasks")) return null;
  const command = resumeCommand(runId);
  const taskName = `chho2-resume-${runId}`;
  const start = fireAt.toISOString().replace(/\.\d+Z$/, "");
  const end = new Date(fireAt.getTime() + 600_000).toISOString().replace(/\.\d+Z$/, "");
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${start}</StartBoundary>
      <EndBoundary>${end}</EndBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Settings>
    <Enabled>true</Enabled>
    <DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>
    <StartWhenAvailable>true</StartWhenAvailable>
  </Settings>
  <Actions>
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/c ${command.replace(/&/g, "^&").replace(/"/g, "&quot;")}</Arguments>
    </Exec>
  </Actions>
</Task>`;
  const xmlFile = path.join(tmpdir(), `chho2-resume-${runId}.xml`);
  await fs.writeFile(xmlFile, xml, "utf16le");
  const res = spawnSync("schtasks", ["/create", "/tn", taskName, "/xml", xmlFile, "/f"], { encoding: "utf8" });
  await fs.rm(xmlFile, { force: true });
  if (res.status !== 0) return null;
  return { method: "schtasks", command: `schtasks /create /tn ${taskName} /xml <task-definition> /f  (runs: ${command})` };
}

/** Last resort when no OS scheduler is available: a detached, unref'd process that
 *  sleeps until fireAt then runs the resume command itself. Survives only as long
 *  as the machine stays up and nothing kills it — does not survive a reboot. */
function scheduleViaForegroundTimer(runId: string, fireAt: Date): ScheduleResult {
  const command = resumeCommand(runId);
  const delayMs = Math.max(0, fireAt.getTime() - Date.now());
  const child = spawn(
    process.execPath,
    ["-e", `setTimeout(()=>{require("child_process").execSync(process.argv[1],{shell:"/bin/sh"})},${delayMs})`, command],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  return { method: "foreground-timer", command: `(detached timer, ${Math.round(delayMs / 1000)}s) ${command}` };
}

/**
 * Register a one-shot job to resume `runId` at `resetAt` (plus a small safety
 * buffer). Tries the native OS scheduler first (`at` on Linux/macOS, Task
 * Scheduler on Windows); falls back to a detached in-process timer, with a clearly
 * logged caveat, only when neither is available.
 */
export async function registerResume(runId: string, resetAt: Date): Promise<ScheduleResult> {
  const fireAt = new Date(resetAt.getTime() + SAFETY_BUFFER_MS);
  const result =
    process.platform === "win32"
      ? await scheduleViaSchtasks(runId, fireAt)
      : scheduleViaAt(runId, fireAt);
  return result ?? scheduleViaForegroundTimer(runId, fireAt);
}
