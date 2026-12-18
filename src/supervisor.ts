import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readSync,
  unlinkSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { atomicWrite, identity, paths } from "./job-files.js";
import type { Exit, Launch } from "./types";

const dir = process.argv[2];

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
  let observedCode: number | null | undefined;
  let observedSignal: NodeJS.Signals | number | null = null;
  let childDone = false;
  let timedOut = false;
  let stopping: Promise<void> | undefined;

  try {
    if (usePty) {
      terminal = new Bun.Terminal({
        cols: launch.cols ?? 80,
        rows: launch.rows ?? 24,
        data(_terminal, data) {
          appendFileSync(file.out, data);
        },
      });
    } else {
      outputFd = openSync(file.out, "a");
    }

    const baseOptions = {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
      detached: true,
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
          stdio: [launch.stdin ? "pipe" : "ignore", outputFd as number, outputFd as number],
        });

    if (outputFd !== undefined) {
      closeSync(outputFd);
      outputFd = undefined;
    }
    atomicWrite(file.childPid, `${child.pid}\n`);
    atomicWrite(file.ready, launch.stdin ? "interactive" : "closed");

    const input = launch.stdin ? (child.stdin as Bun.FileSink | null) : null;
    let inputOffset = 0;
    let inputEnded = false;
    const pumpInput = async (): Promise<void> => {
      if (!launch.stdin) return;
      while (!childDone && !inputEnded) {
        const eof = existsSync(file.stdinEof);
        let size = 0;
        try {
          size = statSync(file.stdin).size;
        } catch {
          // The plugin has not written input yet.
        }

        while (inputOffset < size && !childDone) {
          const fd = openSync(file.stdin, "r");
          try {
            const buffer = Buffer.alloc(Math.min(64 * 1024, size - inputOffset));
            const count = readSync(fd, buffer, 0, buffer.length, inputOffset);
            if (count === 0) break;
            inputOffset += count;
            if (terminal) terminal.write(buffer.subarray(0, count));
            else if (input) await input.write(buffer.subarray(0, count));
          } finally {
            closeSync(fd);
          }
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
        await Bun.sleep(25);
      }
    };
    const inputPump = pumpInput().catch(() => {});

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

    const controlPoll = setInterval(() => {
      if (!childDone && existsSync(file.kill)) void terminate(false);
    }, 25);
    const timeout = launch.timeoutMs > 0
      ? setTimeout(() => void terminate(true), launch.timeoutMs)
      : undefined;

    const code = await child.exited;
    childDone = true;
    clearInterval(controlPoll);
    if (timeout) clearTimeout(timeout);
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
    if (outputFd !== undefined) closeSync(outputFd);
    terminal?.close();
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
