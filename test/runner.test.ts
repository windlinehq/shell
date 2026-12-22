import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobExit, killJob, startJob, writeJob } from "../src/runner";
import type { Launch } from "../src/types";

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "windline-runner-"));
  dirs.push(dir);
  return dir;
}

function launch(argv: string[], overrides: Partial<Launch> = {}): Launch {
  return {
    argv,
    pty: false,
    timeoutMs: 5_000,
    stdin: false,
    ...overrides,
  };
}

async function waitForExit(dir: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exit = await jobExit(dir);
    if (exit) return exit;
    await Bun.sleep(25);
  }
  throw new Error(`job did not exit within ${timeoutMs}ms`);
}

async function waitForOutput(dir: string, value: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readFileSync(join(dir, "out.log"), "utf8").includes(value)) return;
    await Bun.sleep(20);
  }
  throw new Error(`job output did not include ${value}`);
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    try {
      await killJob(dir);
    } catch {
      // A test may have failed before the runner created its state files.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("captures stdout and stderr in out.log and preserves the exit code", async () => {
  const dir = makeDir();
  await startJob(
    dir,
    launch([
      process.execPath,
      "-e",
      'process.stdout.write("stdout:"); process.stderr.write("stderr"); process.exit(7)',
    ]),
  );

  const exit = await waitForExit(dir);
  expect(exit.code).toBe(7);
  expect(readFileSync(join(dir, "out.log"), "utf8")).toBe("stdout:stderr");
});

test("delivers durable piped stdin and closes it on EOF", async () => {
  const dir = makeDir();
  await startJob(
    dir,
    launch(
      [
        process.execPath,
        "-e",
        'let value=""; for await (const chunk of process.stdin) value += chunk; process.stdout.write(value)',
      ],
      { stdin: true },
    ),
  );

  await writeJob(dir, "hello ", false);
  await writeJob(dir, "windline", true);
  const exit = await waitForExit(dir);
  expect(exit.code).toBe(0);
  expect(readFileSync(join(dir, "out.log"), "utf8")).toBe("hello windline");
});

test("attaches a real PTY on POSIX", async () => {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  const dir = makeDir();
  await startJob(
    dir,
    launch(
      [
        process.execPath,
        "-e",
        'let value=""; for await (const chunk of process.stdin) value += chunk; process.stdout.write(`${process.stdin.isTTY},${process.stdout.isTTY},answer:${value}`)',
      ],
      { pty: true, stdin: true },
    ),
  );
  await writeJob(dir, "input works\n", true);

  const exit = await waitForExit(dir);
  expect(exit.code).toBe(0);
  expect(readFileSync(join(dir, "out.log"), "utf8")).toContain("true,true,answer:input works");
});

test("times out a job and force-kills a process that ignores SIGTERM", async () => {
  const dir = makeDir();
  const startedAt = Date.now();
  await startJob(
    dir,
    launch(
      [process.execPath, "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      { timeoutMs: 150 },
    ),
  );

  const exit = await waitForExit(dir);
  expect(exit.timedOut).toBe(true);
  expect(exit.finishedAt - startedAt).toBeGreaterThanOrEqual(500);
});

test("killJob terminates the whole process group after a TERM grace period", async () => {
  const dir = makeDir();
  const descendantMarker = join(dir, "descendant-survived");
  const descendant = `process.on("SIGTERM", () => {}); setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(descendantMarker)}, "alive"), 900); setInterval(() => {}, 1000)`;
  const command = `const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(descendant)}], { stdio: ["ignore", "ignore", "ignore"] }); process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000)`;
  await startJob(dir, launch([process.execPath, "-e", command], { timeoutMs: 5_000 }));
  await waitForOutput(dir, "ready");
  const startedAt = Date.now();

  await killJob(dir);
  const exit = await waitForExit(dir);
  await Bun.sleep(1_000);
  expect(exit.finishedAt - startedAt).toBeGreaterThanOrEqual(500);
  expect(existsSync(descendantMarker)).toBe(false);
});

test("records when the supervisor is lost", async () => {
  if (process.platform === "win32") return;
  const dir = makeDir();
  await startJob(
    dir,
    launch([process.execPath, "-e", 'setInterval(() => {}, 1000)']),
  );
  const supervisorPid = Number(readFileSync(join(dir, "runner.supervisor.pid"), "utf8"));
  const childPid = Number(readFileSync(join(dir, "runner.child.pid"), "utf8"));

  try {
    process.kill(-childPid, "SIGKILL");
  } catch {
    // The child may have already exited.
  }
  process.kill(supervisorPid, "SIGKILL");
  const exit = await waitForExit(dir);
  expect(exit.error).toContain("supervisor exited without writing");
});

test("a supervisor keeps running after its launcher exits", async () => {
  const dir = makeDir();
  const runner = join(import.meta.dir, "../src/runner.ts");
  const command = launch([process.execPath, "-e", "await Bun.sleep(750); console.log('survived')"]);
  const source = `import { startJob } from ${JSON.stringify(runner)};
    await startJob(${JSON.stringify(dir)}, ${JSON.stringify(command)});`;
  const launcher = Bun.spawn([process.execPath, "-e", source], { stdio: ["ignore", "ignore", "inherit"] });
  expect(await launcher.exited).toBe(0);
  expect(await jobExit(dir)).toBeNull();
  expect(existsSync(join(dir, "runner.launch.json"))).toBe(false);
  expect((await waitForExit(dir)).code).toBe(0);
  expect(readFileSync(join(dir, "out.log"), "utf8").trim()).toBe("survived");
});

test("captures PowerShell stdout and stderr through the Windows supervisor", async () => {
  if (process.platform !== "win32") return;
  const dir = makeDir();
  await startJob(dir, launch(["pwsh", "-NoProfile", "-Command",
    "[Console]::Out.WriteLine('out-marker'); [Console]::Error.WriteLine('err-marker'); exit 7"]));
  expect((await waitForExit(dir)).code).toBe(7);
  const log = readFileSync(join(dir, "out.log"), "utf8");
  expect(log).toContain("out-marker");
  expect(log).toContain("err-marker");
});
