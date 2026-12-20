import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, atomicWriteAsync, createDirWake, identityAsync, paths } from "./job-files.js";
import type { Exit, Launch } from "./types";

const SUPERVISOR = join(import.meta.dir, "supervisor.ts");
const START_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_000;
const FALLBACK_POLL_MS = 250;

type CachedJobMeta = {
  pid: number;
  expectedIdentity: string | null;
};
const jobMetaCache = new Map<string, CachedJobMeta>();

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function existsAsync(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function validateExit(raw: string): Exit | null {
  try {
    const value = JSON.parse(raw) as Exit;
    if (typeof value.finishedAt !== "number" || !(value.code === null || typeof value.code === "number")) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

function parseExit(path: string): Exit | null {
  try {
    return validateExit(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function parseExitAsync(path: string): Promise<Exit | null> {
  try {
    return validateExit(await readFile(path, "utf8"));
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

async function readPidAsync(path: string): Promise<number | null> {
  try {
    const pid = Number((await readFile(path, "utf8")).trim());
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
  const initial = await jobExit(dir);
  if (initial || Date.now() >= deadline) return initial;
  const waiter = createDirWake(dir);
  try {
    while (Date.now() < deadline) {
      waiter.clear();
      const exit = await jobExit(dir);
      if (exit) return exit;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await waiter.wait(Math.min(FALLBACK_POLL_MS, remaining));
    }
    return jobExit(dir);
  } finally {
    waiter.close();
  }
}

// A separate user scope survives a restart that kills the Core service cgroup.
// Probe with a harmless command first. Never retry a real launch on failure.
let scopeRunnerPromise: Promise<string | null> | undefined;
async function probeScopeRunner(): Promise<string | null> {
  const runner = process.platform === "linux" ? Bun.which("systemd-run") : null;
  if (!runner) return null;
  try {
    const proc = Bun.spawn([runner, "--user", "--scope", "--quiet", "--", "/bin/true"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      proc.exited,
      new Promise<number>((resolve) => {
        timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Ignore if already exited.
          }
          resolve(-1);
        }, 1500);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return code === 0 ? runner : null;
  } catch {
    return null;
  }
}

async function supervisorCommand(dir: string): Promise<[string, string[]]> {
  const argv = [process.execPath, SUPERVISOR, dir];
  scopeRunnerPromise ??= probeScopeRunner();
  const runner = await scopeRunnerPromise;
  return runner ? [runner, ["--user", "--scope", "--quiet", "--", ...argv]] : [process.execPath, [SUPERVISOR, dir]];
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
  jobMetaCache.delete(dir);
  const file = paths(dir);
  for (const marker of [file.pid, file.childPid, file.ready, file.exit, file.stdin, file.stdinEof, file.kill, file.timeout]) {
    removeIfExists(marker);
  }
  writeFileSync(file.out, "", "utf8");
  atomicWrite(file.launch, JSON.stringify(launch));

  const waiter = createDirWake(dir);
  let supervisor: ReturnType<typeof spawn> | undefined;
  try {
    const [program, args] = await supervisorCommand(dir);
    supervisor = spawn(program, args, {
      cwd: dir,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      supervisor!.once("spawn", resolve);
      supervisor!.once("error", reject);
    });
    supervisor.once("exit", waiter.wake);
    supervisor.unref();

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      waiter.clear();
      if (existsSync(file.ready)) return;
      const exit = parseExit(file.exit);
      if (exit) throw new Error(exit.error ?? "job supervisor exited before the command started");
      if (supervisor.exitCode !== null || supervisor.signalCode !== null) {
        if (existsSync(file.ready)) return;
        throw new Error("Job supervisor exited before launch.");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await waiter.wait(Math.min(FALLBACK_POLL_MS, remaining));
    }
  } finally {
    supervisor?.off("exit", waiter.wake);
    waiter.close();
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
  const exit = await parseExitAsync(file.exit);
  if (exit) {
    jobMetaCache.delete(dir);
    return exit;
  }

  let meta = jobMetaCache.get(dir);
  if (!meta) {
    const pid = await readPidAsync(file.pid);
    if (pid !== null) {
      let expectedIdentity: string | null = null;
      try {
        expectedIdentity = await readFile(file.identity, "utf8");
      } catch {
        expectedIdentity = null;
      }
      meta = { pid, expectedIdentity };
      jobMetaCache.set(dir, meta);
    }
  }

  if (meta !== undefined && pidAlive(meta.pid) &&
      (meta.expectedIdentity === null || (await identityAsync(meta.pid)) === meta.expectedIdentity)) {
    return null;
  }
  // The exit record may have been renamed just after the first read.
  const finished = await parseExitAsync(file.exit);
  if (finished) {
    jobMetaCache.delete(dir);
    return finished;
  }

  jobMetaCache.delete(dir);
  const lost: Exit = {
    code: null,
    finishedAt: Date.now(),
    error: "job supervisor exited without writing an exit status",
  };
  if (await existsAsync(file.timeout)) lost.timedOut = true;
  await atomicWriteAsync(file.exit, JSON.stringify(lost));
  return (await parseExitAsync(file.exit)) ?? lost;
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
  jobMetaCache.delete(dir);
  const killed: Exit = {
    code: null,
    signal: "SIGKILL",
    finishedAt: Date.now(),
    error: "job supervisor did not stop after a kill request",
  };
  if (existsSync(file.timeout)) killed.timedOut = true;
  atomicWrite(file.exit, JSON.stringify(killed));
}
