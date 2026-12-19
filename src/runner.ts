import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { atomicWrite, identity, paths } from "./job-files.js";
import type { Exit, Launch } from "./types";

const SUPERVISOR = join(import.meta.dir, "supervisor.ts");
const START_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_000;
const POLL_MS = 25;

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parseExit(path: string): Exit | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Exit;
    if (typeof value.finishedAt !== "number" || !(value.code === null || typeof value.code === "number")) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

function readPid(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(ms: number): Promise<void> {
  await Bun.sleep(ms);
}

async function waitForExit(dir: string, timeoutMs: number): Promise<Exit | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exit = await jobExit(dir);
    if (exit) return exit;
    await waitFor(POLL_MS);
  }
  return jobExit(dir);
}

// A separate user scope survives a restart that kills the Core service cgroup.
// Probe with a harmless command first. Never retry a real launch on failure.
let scopeRunner: string | null | undefined;
function supervisorCommand(dir: string): [string, string[]] {
  const argv = [process.execPath, SUPERVISOR, dir];
  if (scopeRunner === undefined) {
    const runner = process.platform === "linux" && Bun.which("systemd-run");
    scopeRunner = runner && spawnSync(runner, ["--user", "--scope", "--quiet", "--", "/bin/true"],
      { stdio: "ignore", timeout: 1500 }).status === 0 ? runner : null;
  }
  return scopeRunner ? [scopeRunner, ["--user", "--scope", "--quiet", "--", ...argv]] : [process.execPath, [SUPERVISOR, dir]];
}

async function signalTree(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  if (process.platform === "win32") {
    try {
      const command = Bun.spawn(
        ["taskkill", "/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])],
        { stdio: ["ignore", "ignore", "ignore"], windowsHide: true },
      );
      await command.exited;
    } catch {
      // The process may have exited between reading its pid and signalling it.
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    // The process group may already be gone.
  }
}

/** Start a detached supervisor and return once it has launched the requested command. */
export async function startJob(dir: string, launch: Launch): Promise<void> {
  if (launch.argv.length === 0 || launch.argv[0] === "") throw new Error("launch.argv must contain a program");
  const file = paths(dir);
  for (const marker of [file.pid, file.childPid, file.ready, file.exit, file.stdin, file.stdinEof, file.kill, file.timeout]) {
    removeIfExists(marker);
  }
  writeFileSync(file.out, "", "utf8");
  atomicWrite(file.launch, JSON.stringify(launch));

  const [program, args] = supervisorCommand(dir);
  const supervisor = spawn(program, args, {
    cwd: dir,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    supervisor.once("spawn", resolve);
    supervisor.once("error", reject);
  });
  supervisor.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(file.ready)) return;
    const exit = parseExit(file.exit);
    if (exit) throw new Error(exit.error ?? "job supervisor exited before the command started");
    if (supervisor.exitCode !== null || supervisor.signalCode !== null) {
      if (existsSync(file.ready)) return;
      throw new Error("Job supervisor exited before launch.");
    }
    await waitFor(POLL_MS);
  }

  const pid = readPid(file.pid);
  if (pid !== null && !pidAlive(pid)) {
    const exit = await jobExit(dir);
    throw new Error(exit?.error ?? "job supervisor exited before the command started");
  }
  await killJob(dir);
  throw new Error("Timed out waiting for job supervisor to start the command.");
}

/** Return the durable exit record, or detect and record a supervisor that disappeared. */
export async function jobExit(dir: string): Promise<Exit | null> {
  const file = paths(dir);
  const exit = parseExit(file.exit);
  if (exit) return exit;

  const pid = readPid(file.pid);
  if (pid !== null && pidAlive(pid) &&
      (!existsSync(file.identity) || readFileSync(file.identity, "utf8") === identity(pid))) return null;
  // The exit record may have been renamed just after the first read.
  const finished = parseExit(file.exit);
  if (finished) return finished;

  const lost: Exit = {
    code: null,
    finishedAt: Date.now(),
    error: "job supervisor exited without writing an exit status",
  };
  if (existsSync(file.timeout)) lost.timedOut = true;
  atomicWrite(file.exit, JSON.stringify(lost));
  return parseExit(file.exit) ?? lost;
}

/** Append stdin for the supervisor to deliver; EOF is durable and ordered after `data`. */
export async function writeJob(dir: string, data: string, eof: boolean): Promise<void> {
  const file = paths(dir);
  if (await jobExit(dir)) throw new Error("job has already exited");

  if (readFileSync(file.ready, "utf8") !== "interactive") throw new Error("job was started without stdin");
  if (existsSync(file.stdinEof)) throw new Error("job stdin is already closed");
  if (data.length > 0) appendFileSync(file.stdin, data, "utf8");
  if (eof) {
    try {
      writeFileSync(file.stdinEof, `${Date.now()}\n`, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("job stdin is already closed");
      throw error;
    }
  }
}

/** Ask the supervisor to terminate the command tree, then force-kill if it does not comply. */
export async function killJob(dir: string, onRequested?: () => void): Promise<void> {
  const file = paths(dir);
  if (await jobExit(dir)) return;
  writeFileSync(file.kill, `${Date.now()}\n`);
  onRequested?.();

  const exit = await waitForExit(dir, KILL_GRACE_MS + 750);
  if (exit) return;

  const childPid = readPid(file.childPid);
  const supervisorPid = readPid(file.pid);
  if (childPid !== null) {
    await signalTree(childPid, "SIGTERM");
    await waitFor(250);
    await signalTree(childPid, "SIGKILL");
  }
  if (supervisorPid !== null) {
    await signalTree(supervisorPid, "SIGTERM");
    await waitFor(100);
    await signalTree(supervisorPid, "SIGKILL");
  }

  const finalExit = await waitForExit(dir, 500);
  if (finalExit) return;
  const killed: Exit = {
    code: null,
    signal: "SIGKILL",
    finishedAt: Date.now(),
    error: "job supervisor did not stop after a kill request",
  };
  if (existsSync(file.timeout)) killed.timedOut = true;
  atomicWrite(file.exit, JSON.stringify(killed));
}
