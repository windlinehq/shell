import { readFileSync, renameSync, writeFileSync } from "node:fs";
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

// A PID from a previous boot or a recycled PID must never authorize a signal.
export function identity(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return undefined;
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + fields[19];
  } catch {
    return undefined;
  }
}
