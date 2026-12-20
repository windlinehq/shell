import { readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function paths(dir: string) {
  return {
    launch: join(dir, "runner.launch.json"),
    identity: join(dir, "runner.identity"),
    pid: join(dir, "runner.supervisor.pid"),
    childPid: join(dir, "runner.child.pid"),
    ready: join(dir, "runner.ready"),
    exit: join(dir, "runner.exit.json"),
    stdin: join(dir, "runner.stdin"),
    stdinEof: join(dir, "runner.stdin.eof"),
    kill: join(dir, "runner.kill"),
    timeout: join(dir, "runner.timeout"),
    out: join(dir, "out.log"),
  };
}

export function atomicWrite(path: string, contents: string): void {
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  renameSync(temporary, path);
}

export async function atomicWriteAsync(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

let cachedBootId: string | null | undefined;
function bootId(): string | null {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
      cachedBootId = null;
    }
  }
  return cachedBootId;
}

// A PID from a previous boot or a recycled PID must never authorize a signal.
export function identity(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  const boot = bootId();
  if (!boot) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return undefined;
    return boot + ":" + fields[19];
  } catch {
    return undefined;
  }
}

export async function identityAsync(pid: number): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  const boot = bootId();
  if (!boot) return undefined;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return undefined;
    return boot + ":" + fields[19];
  } catch {
    return undefined;
  }
}

export interface DirWake {
  wake(): void;
  clear(): void;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export function createDirWake(dir: string): DirWake {
  let notify: (() => void) | undefined;
  let dirty = false;
  let closed = false;
  const wake = () => {
    if (closed) return;
    dirty = true;
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, { persistent: false }, wake);
    watcher.on("error", wake);
  } catch {
    // Fall back to timer if fs.watch is unavailable for this directory.
  }
  return {
    wake,
    clear() {
      dirty = false;
    },
    wait(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (dirty || closed || ms <= 0) {
        dirty = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          dirty = false;
          clearTimeout(timer);
          if (notify === finish) notify = undefined;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (notify === finish) notify = undefined;
          reject(signal!.reason);
        };
        notify = finish;
        const timer = setTimeout(finish, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    close() {
      closed = true;
      const fn = notify;
      notify = undefined;
      fn?.();
      try {
        watcher?.close();
      } catch {
        // Ignore close errors.
      }
      watcher = undefined;
    },
  };
}
