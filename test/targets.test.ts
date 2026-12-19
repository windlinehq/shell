import { chmod, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildLaunch, validateTarget } from "../src/targets";
import type { Target } from "../src/types";

function input(command: string, overrides: Partial<Parameters<typeof buildLaunch>[1]> = {}) {
  return {
    command,
    pty: false,
    stdin: false,
    timeoutMs: 10_000,
    ...overrides,
  };
}

async function makeFakeArgvCapture(directory: string, name: string): Promise<string> {
  const executable = join(directory, name);
  await Bun.write(
    executable,
    "#!/usr/bin/env bun\nconsole.log(JSON.stringify(process.argv.slice(2)))\n",
  );
  await chmod(executable, 0o755);
  return executable;
}

describe("validateTarget", () => {
  test("accepts valid target forms", () => {
    expect(validateTarget({ type: "local" })).toBe(true);
    expect(validateTarget({ type: "local", shell: "/bin/bash" })).toBe(true);
    expect(validateTarget({ type: "ssh", host: "user@example.test", port: 2222 })).toBe(true);
    expect(validateTarget({ type: "command", argv: ["docker", "exec", "box", "{command}"] })).toBe(true);
  });

  test("rejects malformed target forms", () => {
    expect(validateTarget(null)).toBe(false);
    expect(validateTarget({ type: "local", shell: "" })).toBe(false);
    expect(validateTarget({ type: "ssh", host: "-oProxyCommand=bad" })).toBe(false);
    expect(validateTarget({ type: "ssh", host: "host", port: 0 })).toBe(false);
    expect(validateTarget({ type: "ssh", host: "host", cwd: 3 })).toBe(false);
    expect(validateTarget({ type: "command", argv: [] })).toBe(false);
    expect(validateTarget({ type: "command", argv: ["docker", "{command}", "{command}"] })).toBe(false);
    expect(validateTarget({ type: "command", argv: ["docker", "run"] })).toBe(false);
  });
});

describe("buildLaunch", () => {
  test("builds a local bash launch with session cwd persistence and no trap output", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(join(tmpdir(), "windline-local-test-"));
    const jobDir = join(root, "job");
    const nextDir = join(root, "next");
    await mkdir(jobDir);
    await mkdir(nextDir);
    try {
      const target: Target = { type: "local", shell: "bash" };
      const launch = buildLaunch(
        target,
        input(`cd '${nextDir}' && printf 'visible-output'`, { env: { WINDLINE_TEST: "yes" } }),
        root,
        undefined,
        jobDir,
      );
      expect(launch.cwd).toBe(root);
      expect(launch.env).toEqual({ WINDLINE_TEST: "yes" });
      const result = Bun.spawnSync({ cmd: launch.argv, cwd: launch.cwd, env: launch.env, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      expect(new TextDecoder().decode(result.stdout)).toBe("visible-output");
      expect((await readFile(join(jobDir, "cwd"), "utf8")).trim()).toBe(nextDir);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("uses the prior local cwd unless an input cwd is explicit", () => {
    const target: Target = { type: "local", cwd: "src" };
    expect(buildLaunch(target, input("pwd"), "/workspace", undefined, "/job").cwd).toBe("/workspace/src");
    const prior = buildLaunch(target, input("pwd"), "/workspace", "/previous", "/job");
    const explicit = buildLaunch(target, input("pwd", { cwd: "/explicit" }), "/workspace", "/previous", "/job");
    expect(prior.cwd).toBe("/previous");
    expect(explicit.cwd).toBe("/explicit");
    expect(prior.argv[0]).toBe(process.platform === "win32" ? "pwsh" : "bash");
  });

  test("builds an SSH command with remote cwd, quoted environment, and forced PTY", () => {
    const target: Target = {
      type: "ssh",
      host: "dev@example.test",
      port: 2222,
      identityFile: "/keys/work key",
      cwd: "/srv/O'Hare; echo unsafe",
    };
    const launch = buildLaunch(
      target,
      input("printf '%s' safe", { pty: true, env: { MESSAGE: "hello ' ; echo unsafe" } }),
      "/local/workspace",
      "/old/local/cwd",
      "/job",
    );
    expect(launch.argv).toEqual([
      "ssh",
      "-p",
      "2222",
      "-i",
      "/keys/work key",
      "-tt",
      "dev@example.test",
      `cd '/srv/O'"'"'Hare; echo unsafe' && export MESSAGE='hello '"'"' ; echo unsafe' || exit $?\nprintf '%s' safe`,
    ]);
    expect(launch.cwd).toBeUndefined();
    expect(launch.argv.at(-1)).not.toContain("/local/workspace");
  });

  test("passes the SSH remote command as one argument to a fake ssh executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-ssh-test-"));
    try {
      const fakeSsh = await makeFakeArgvCapture(root, "fake-ssh");
      const marker = join(root, "remote-effect");
      const command = `touch '${marker}'`;
      const target: Target = { type: "ssh", host: "host.example", cwd: "/target path" };
      const launch = buildLaunch(target, input(command, { pty: true }), "/local/workspace", undefined, join(root, "job"));
      const result = Bun.spawnSync({ cmd: [fakeSsh, ...launch.argv.slice(1)], stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      const captured = JSON.parse(new TextDecoder().decode(result.stdout)) as string[];
      expect(captured).toEqual([
        "-tt",
        "host.example",
        `cd '/target path' || exit $?\ntouch '${marker}'`,
      ]);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("passes custom command text as one argv value without local shell evaluation", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-command-test-"));
    try {
      const fakeDocker = await makeFakeArgvCapture(root, "fake-docker");
      const marker = join(root, "should-not-exist");
      const command = `printf injected; touch '${marker}'`;
      const target: Target = {
        type: "command",
        argv: ["docker", "exec", "-w", "{cwd}", "box", "{command}"],
      };
      const launch = buildLaunch(target, input(command), root, undefined, join(root, "job"));
      const result = Bun.spawnSync({
        cmd: [fakeDocker, ...launch.argv.slice(1)],
        cwd: launch.cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(result.stdout))).toEqual(["exec", "-w", root, "box", command]);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("substitutes custom cwd as data and adds a quoted POSIX env preamble", () => {
    const cwd = "/container/O'Hare path";
    const command = "printf '{cwd} stays in command data'";
    const target: Target = {
      type: "command",
      cwd,
      argv: ["docker", "exec", "-w", "{cwd}", "box", "sh", "-lc", "{command}"],
    };
    const launch = buildLaunch(
      target,
      input(command, { env: { VALUE: "a b'c" } }),
      "/workspace",
      undefined,
      "/job",
    );
    expect(launch.argv).toEqual([
      "docker",
      "exec",
      "-w",
      cwd,
      "box",
      "sh",
      "-lc",
      `export VALUE='a b'"'"'c' || exit $?\nprintf '{cwd} stays in command data'`,
    ]);
    expect(launch.cwd).toBe("/workspace");
  });

  test("uses a quoted cwd preamble when a custom argv template has no cwd placeholder", () => {
    const launch = buildLaunch(
      { type: "command", cwd: "/target/dir", argv: ["docker", "exec", "box", "sh", "-lc", "{command}"] },
      input("pwd"),
      "/workspace",
      undefined,
      "/job",
    );
    expect(launch.argv.at(-1)).toBe("cd '/target/dir' || exit $?\npwd");
  });

  test("rejects shell-invalid environment names for remote shell setup", () => {
    expect(() =>
      buildLaunch(
        { type: "ssh", host: "host" },
        input("true", { env: { "BAD-NAME": "value" } }),
        undefined,
        undefined,
        "/job",
      ),
    ).toThrow("Invalid environment variable name");
  });
});

test("template substitutions preserve shell dollars and literal placeholder text", () => {
  const command = "echo '$& $$ $` {cwd}'";
  const target: Target = { type: "command", argv: ["docker", "exec", "-w", "{cwd}", "box", "sh", "-c", "{command}"] };
  const launch = buildLaunch(target, input(command, { cwd: "/work/$&/{command}" }), undefined, undefined, "/job");
  expect(launch.argv[3]).toBe("/work/$&/{command}");
  expect(launch.argv.at(-1)).toBe(command);
});
