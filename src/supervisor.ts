import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
  watch,
  writeSync,
  type FSWatcher,
} from "node:fs";
import { join } from "node:path";
import { atomicWrite, identity, paths } from "./job-files.js";
import type { Exit, Launch } from "./types";

const dir = process.argv[2];
const FALLBACK_POLL_MS = 500;

function signalTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])];
    spawnSync("taskkill", args, { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The process group may already have exited.
  }
}

function signalName(signal: NodeJS.Signals | number | null): string | undefined {
  if (typeof signal === "string") return signal;
  if (typeof signal !== "number") return undefined;
  return ({ 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 9: "SIGKILL", 15: "SIGTERM" } as Record<number, string>)[signal];
}

async function main(): Promise<void> {
  if (!dir) throw new Error("missing job directory");
  const file = paths(dir);
  const id = identity(process.pid);
  if (id) atomicWrite(file.identity, id);
  atomicWrite(file.pid, `${process.pid}\n`);
  const launch = JSON.parse(await Bun.file(file.launch).text()) as Launch;
  unlinkSync(file.launch);
  if (launch.argv.length === 0 || !launch.argv[0]) throw new Error("launch.argv must contain a program");

  if (existsSync(file.kill)) {
    const exit: Exit = { code: null, signal: "SIGTERM", finishedAt: Date.now() };
    atomicWrite(file.exit, JSON.stringify(exit));
    return;
  }

  const ptySupported = process.platform === "linux" || process.platform === "darwin";
  if (launch.pty && !ptySupported) throw new Error("PTY mode requires Linux or macOS. Use stdin for a pipe.");
  const usePty = launch.pty;
  let terminal: Bun.Terminal | undefined;
  let outputFd: number | undefined;
  let watcher: FSWatcher | undefined;
  let observedCode: number | null | undefined;
  let observedSignal: NodeJS.Signals | number | null = null;
  let childDone = false;
  let timedOut = false;
  let stopping: Promise<void> | undefined;

  try {
    outputFd = openSync(file.out, "a");
    if (usePty) {
      terminal = new Bun.Terminal({
        cols: launch.cols ?? 80,
        rows: launch.rows ?? 24,
        data(_terminal, data) {
          if (outputFd !== undefined) writeSync(outputFd, data);
        },
      });
    }

    const baseOptions = {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
      // The supervisor is already detached. A second detach on Windows loses output and exit status.
      detached: process.platform !== "win32",
      windowsHide: true,
      onExit(_process: Bun.Subprocess, code: number | null, signal: NodeJS.Signals | number | null) {
        observedCode = code;
        observedSignal = signal;
        childDone = true;
      },
    };
    const child = usePty
      ? Bun.spawn(launch.argv, { ...baseOptions, terminal: terminal as Bun.Terminal })
      : Bun.spawn(launch.argv, {
          ...baseOptions,
          stdio: [launch.stdin ? "pipe" : "ignore", outputFd, outputFd],
        });

    if (!usePty && outputFd !== undefined) {
      closeSync(outputFd);
      outputFd = undefined;
    }
    atomicWrite(file.childPid, `${child.pid}\n`);
    atomicWrite(file.ready, launch.stdin ? "interactive" : "closed");

    let inputDirty = false;
    let notifyInput: (() => void) | undefined;
    const wakeInput = () => {
      inputDirty = true;
      const fn = notifyInput;
      notifyInput = undefined;
      fn?.();
    };
    const waitForInputWake = (ms: number): Promise<void> => {
      if (inputDirty || childDone) {
        inputDirty = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          if (notifyInput === finish) notifyInput = undefined;
          inputDirty = false;
          resolve();
        };
        notifyInput = finish;
        const timer = setTimeout(finish, ms);
      });
    };

    const terminate = (timedOutRequest: boolean): Promise<void> => {
      if (timedOutRequest && !timedOut) {
        timedOut = true;
        atomicWrite(file.timeout, `${Date.now()}\n`);
      }
      if (stopping) return stopping;
      if (childDone) return Promise.resolve();
      stopping = (async () => {
        signalTree(child.pid, "SIGTERM");
        await Bun.sleep(500);
        signalTree(child.pid, "SIGKILL");
      })();
      return stopping;
    };

    const onDirEvent = () => {
      if (!childDone && existsSync(file.kill)) void terminate(false);
      wakeInput();
    };
    try {
      watcher = watch(dir, { persistent: false }, onDirEvent);
      watcher.on("error", onDirEvent);
    } catch {
      // Fall back to periodic checks below.
    }

    const input = launch.stdin ? (child.stdin as Bun.FileSink | null) : null;
    let inputOffset = 0;
    let inputEnded = false;
    const pumpInput = async (): Promise<void> => {
      if (!launch.stdin) return;
      const readBuf = Buffer.allocUnsafe(64 * 1024);
      let stdinFd: number | undefined;
      try {
        while (!childDone && !inputEnded) {
          inputDirty = false;
          const eof = existsSync(file.stdinEof);
          if (stdinFd === undefined) {
            try {
              stdinFd = openSync(file.stdin, "r");
            } catch {
              // The plugin has not written input yet.
            }
          }
          let size = 0;
          if (stdinFd !== undefined) {
            try {
              size = fstatSync(stdinFd).size;
            } catch {
              size = 0;
            }
          }

          while (stdinFd !== undefined && inputOffset < size && !childDone) {
            const toRead = Math.min(readBuf.length, size - inputOffset);
            const count = readSync(stdinFd, readBuf, 0, toRead, inputOffset);
            if (count === 0) break;
            inputOffset += count;
            if (terminal) terminal.write(readBuf.subarray(0, count));
            else if (input) await input.write(readBuf.subarray(0, count));
          }

          if (eof && inputOffset >= size) {
            if (terminal) {
              // A second EOT delivers EOF when the final input had no newline in canonical mode.
              terminal.write("\u0004\u0004");
            } else if (input) {
              await input.end();
            }
            inputEnded = true;
            break;
          }
          if (childDone) break;
          await waitForInputWake(FALLBACK_POLL_MS);
        }
      } finally {
        if (stdinFd !== undefined) closeSync(stdinFd);
      }
    };
    const inputPump = pumpInput().catch(() => {});

    if (!childDone && existsSync(file.kill)) void terminate(false);
    const controlPoll = setInterval(() => {
      if (!childDone && existsSync(file.kill)) void terminate(false);
    }, FALLBACK_POLL_MS);
    const timeout = launch.timeoutMs > 0
      ? setTimeout(() => void terminate(true), launch.timeoutMs)
      : undefined;

    const code = await child.exited;
    childDone = true;
    wakeInput();
    clearInterval(controlPoll);
    if (timeout) clearTimeout(timeout);
    try {
      watcher?.close();
    } catch {
      // Ignore close errors.
    }
    watcher = undefined;
    if (stopping) await stopping;
    await inputPump;
    if (launch.stdin && existsSync(file.stdin)) unlinkSync(file.stdin);

    const exit: Exit = {
      code: observedCode === undefined ? code : observedCode,
      finishedAt: Date.now(),
    };
    const signal = signalName(observedSignal);
    if (signal) exit.signal = signal;
    if (timedOut) exit.timedOut = true;
    atomicWrite(file.exit, JSON.stringify(exit));
  } finally {
    try {
      watcher?.close();
    } catch {
      // Ignore close errors.
    }
    terminal?.close();
    if (outputFd !== undefined) closeSync(outputFd);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (dir) {
    const exit: Exit = { code: 127, finishedAt: Date.now(), error: message };
    try {
      appendFileSync(join(dir, "out.log"), `windline: ${message}\n`);
      atomicWrite(join(dir, "runner.exit.json"), JSON.stringify(exit));
    } catch {
      // There is no further durable state available if the job directory is unwritable.
    }
  }
}
