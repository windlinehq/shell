import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, ToolInvocationRequest, ToolResult } from "@windline/sdk";
import { ShellProvider } from "../src/provider.js";
import type { ShellConfig } from "../src/types.js";

const caller = { caller: "plugin:test-agent" };

async function fixture() {
  const temp = await mkdtempDisposable(join(tmpdir(), "shell-provider-"));
  const events: unknown[] = [];
  const secretReads: unknown[][] = [];
  const config: ShellConfig = {
    targets: { local: { type: "local" }, wrapper: { type: "command", argv: ["sh", "-c", "{command}"] } },
    env: {}, defaultTarget: "local", notifyOnCompletion: true, pty: false, yieldMs: 3000, timeoutMs: 8000, logRetentionDays: 14, maxOutputBytes: 1024,
  };
  const context = {
    name: "windline-shell", dataDir: temp.path, log() {}, permissions: { check: () => ({ allowed: false }) },
    scopes: {
      providers: (ref: string) => ref === "agent@1" ? ["test-agent"] : ref === "secret@1" ? ["test-secrets"] : [],
      call: async (...args: unknown[]) => { secretReads.push(args); return { value: "runtime-secret" }; },
    },
    emit: async (_ref: string, _event: string, data: unknown) => { events.push(data); return { errors: [] }; },
  } as unknown as PluginContext;
  let provider = new ShellProvider(context, () => config);
  const call = async (name: string, input: unknown, overrides: Partial<ToolInvocationRequest> = {}) =>
    await provider.scope.invokeTool(caller, {
      callId: crypto.randomUUID(), sessionId: "a", ownerUserId: "owner", workspaceDir: temp.path, name, input, ...overrides,
    }) as ToolResult & { backgroundJobId?: string; jobId?: string };
  return {
    call, events, secretReads, config, dir: temp.path, get scope() { return provider.scope; },
    async restart() { await provider.close(); provider = new ShellProvider(context, () => config); },
    async [Symbol.asyncDispose]() { await provider.close(); await temp.remove(); },
  };
}

function output(result: ToolResult) {
  return result.content.map(part => part.type === "text" ? part.text : "").join("");
}

test("catalog, validation, delegation and run history", async () => {
  await using f = await fixture();
  expect((await f.scope.listTools(caller)).filter(t => !t.deferred).map(t => t.name)).toEqual(["shell"]);
  expect(await f.scope.listTools(caller, { prefix: "process_" })).toHaveLength(5);
  expect(await f.scope.getTool(caller, "other")).toBeNull();
  expect((await f.call("missing", {})).errorCode).toBe("TOOL_NOT_FOUND");
  for (const input of [{}, null, { command: "echo", target: "unknown" }, { command: "echo", yieldMs: -1 }, { command: "echo", background: true }]) {
    expect((await f.call("shell", input)).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  expect((await f.call("shell", { command: "echo" }, { delegation: "invalid" })).errorCode).toBe("TOOL_PERMISSION_DENIED");
  const first = await f.call("shell", { command: "echo hello", env: { TEST_KEY: "hidden" } }, { callId: "abc" });
  expect(output(first)).toContain("hello");
  expect(first.backgroundJobId).toBeUndefined();
  expect((await f.call("shell", { command: "echo second" }, { callId: "abc" })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect(await f.scope.getToolRun({ caller: "someone" }, "abc")).toBeNull();
  expect(JSON.stringify(await f.scope.getToolRun(caller, "abc"))).not.toContain("hidden");
  expect(await f.scope.listToolRuns(caller, { sessionId: "a", status: "completed" })).toHaveLength(1);
  expect(await f.scope.listToolRuns({ caller: "someone" })).toEqual([]);
});

test.skipIf(process.platform === "win32")("persists local cd per session and keeps targets independent", async () => {
  await using f = await fixture();
  await mkdir(join(f.dir, "child"));
  expect(output(await f.call("shell", { command: "cd child" }))).toContain("exit 0");
  await f.restart();
  expect(output(await f.call("shell", { command: "pwd" }))).toContain(f.dir + "/child");
  expect(output(await f.call("shell", { command: "pwd" }, { sessionId: "b" }))).not.toContain("/child");
  expect(output(await f.call("shell", { target: "wrapper", command: 'printf "%s" "$TEST_KEY"; pwd', env: { TEST_KEY: "safe" } })))
    .toContain("safe" + f.dir + "\n");
  expect(f.events).toHaveLength(0);
});

test.skipIf(process.platform === "win32")("tracks jobs across restart, bounds output and scopes logs", async () => {
  await using f = await fixture();
  const started = await f.call("shell", { command: "echo start; sleep 0.5; printf '%03000d' 0; echo end", yieldMs: 100 });
  const jobId = started.backgroundJobId!;
  expect(jobId).toBeTruthy();
  expect(output(started)).toContain("process_poll");
  await f.restart();
  expect(output(await f.call("process_list", {}))).toContain(jobId);
  expect((await f.call("process_log", { jobId }, { sessionId: "other" })).isError).toBe(true);
  const moved = { projectId: "new", workspaceDir: join(f.dir, "new") };
  expect(output(await f.call("process_list", {}, moved))).toContain(jobId);
  expect((await f.call("process_log", { jobId }, { ...moved, ownerUserId: "other" })).isError).toBe(true);
  const result = await f.call("process_poll", { jobId, waitMs: 3000 }, moved);
  expect(output(result)).toContain("exit 0");
  expect(output(result)).toContain("omitted");
  expect(output(result)).toContain("end");
  expect(output(await f.call("process_log", { jobId, offset: 0, limit: 5 }))).toContain("start\n[nextOffset=5");
  await Bun.sleep(550);
  expect(f.events).toEqual([{ jobId, status: "exited", exitCode: 0 }]);
  await f.restart();
  await Bun.sleep(300);
  expect(f.events).toHaveLength(1);
});

test.skipIf(process.platform === "win32")("terminal accepts input after yielding", async () => {
  await using f = await fixture();
  const started = await f.call("shell", { command: 'test -t 0 || exit 2; read -r line; echo "answer:$line"', pty: true, yieldMs: 100 });
  const jobId = started.backgroundJobId;
  expect(jobId).toBeTruthy();
  expect((await f.call("process_write", { jobId, data: "forty two\n" })).isError).not.toBe(true);
  const result = await f.call("process_poll", { jobId, waitMs: 3000 });
  expect(output(result)).toContain("answer:forty two");
  expect(output(result)).toContain("exit 0");
});

test.skipIf(process.platform === "win32")("cancelling a shell call or killing a yielded job stops the process", async () => {
  await using f = await fixture();
  const pending = f.call("shell", { command: "sleep 10" }, { callId: "pending" });
  await Bun.sleep(150);
  expect(await f.scope.cancelToolRun({ caller: "other" }, "pending")).toBe(false);
  expect(await f.scope.cancelToolRun(caller, "pending")).toBe(true);
  expect(await pending).toMatchObject({ cancelled: true, errorCode: "TOOL_ABORTED" });
  expect(f.events).toEqual([]);
  const { backgroundJobId: jobId } = await f.call("shell", { command: "sleep 10", yieldMs: 0 });
  expect(jobId).toBeTruthy();
  const stopped = await f.call("process_kill", { jobId });
  expect(stopped.isError).not.toBe(true);
  await f.restart();
  expect(output(await f.call("process_poll", { jobId, waitMs: 3000 }))).toContain("killed");
  await Bun.sleep(350);
  expect(f.events).toEqual([]);
  expect(stopped).toMatchObject({ stoppedBackgroundJobId: jobId });
}, 15000);

test.skipIf(process.platform === "win32")("a failed job still notifies Agent if a stop arrives too late", async () => {
  await using f = await fixture();
  const { backgroundJobId: jobId } = await f.call("shell", { command: "sleep 0.2; exit 7", yieldMs: 0 });
  expect(jobId).toBeTruthy();
  expect(output(await f.call("process_poll", { jobId, waitMs: 3000 }))).toContain("exit 7");
  expect((await f.call("process_kill", { jobId })).isError).toBe(true);
  await Bun.sleep(350);
  expect(f.events).toEqual([{ jobId, status: "exited", exitCode: 7 }]);
});

test.skipIf(process.platform === "win32")("a tool deadline cancels foreground work, a job deadline survives yield", async () => {
  await using f = await fixture();
  const timedOut = await f.call("shell", { command: "sleep 10" }, { timeoutMs: 100 });
  expect(timedOut).toMatchObject({ isError: true, cancelled: true, errorCode: "TOOL_TIMEOUT" });
  expect(f.events).toEqual([]);
  const { backgroundJobId: jobId } = await f.call("shell", { command: "sleep 10", timeoutMs: 350, yieldMs: 0 });
  expect(jobId).toBeTruthy();
  const ended = await f.call("process_poll", { jobId, waitMs: 3000 });
  expect(ended.errorCode).toBe("TOOL_TIMEOUT");
  await Bun.sleep(350);
  expect(f.events).toMatchObject([{ jobId, status: "timed_out" }]);
});

test.skipIf(process.platform === "win32")("muted jobs remain pollable without waking Agent after a restart", async () => {
  await using f = await fixture();
  f.config.notifyOnCompletion = false;
  expect((await f.scope.getTool(caller, "shell"))?.description).toContain("Poll yielded jobs");
  const started = await f.call("shell", { command: "sleep 0.35; echo done", yieldMs: 0 });
  expect(started.jobId).toBeTruthy();
  expect(output(started)).toContain(started.jobId!);
  expect(started.backgroundJobId).toBeUndefined();
  f.config.notifyOnCompletion = true;
  await f.restart();
  const result = await f.call("process_poll", { jobId: started.jobId, waitMs: 3000 });
  expect(output(result)).toContain("done");
  await Bun.sleep(400);
  expect(f.events).toEqual([]);
});

test.skipIf(process.platform === "win32")("local environment defaults allow overrides and stay off wrapper command lines", async () => {
  await using f = await fixture();
  f.config.env = { WINDLINE_SHELL_TEST: "local-default" };
  const command = 'printf "%s" "$WINDLINE_SHELL_TEST"';
  expect(output(await f.call("shell", { command }))).toContain("local-default");
  expect(output(await f.call("shell", { command, env: { WINDLINE_SHELL_TEST: "per-call" } }))).toContain("per-call");
  expect(output(await f.call("shell", { target: "wrapper", command }))).not.toContain("local-default");
  expect(JSON.stringify(await f.scope.listTools(caller))).not.toContain("local-default");
});

test.skipIf(process.platform === "win32")("resolves configured secret references into local child environments only", async () => {
  await using f = await fixture();
  f.config.env = { WINDLINE_SHELL_PRIVATE: "secret:secret-id:test-secrets" };
  const result = await f.call("shell", {
    command: 'test -n "$WINDLINE_SHELL_PRIVATE" && echo configured',
  }, { callId: "secret-env-call" });
  expect(output(result)).toContain("configured");
  expect(JSON.stringify(await f.scope.listTools(caller))).not.toContain("runtime-secret");
  expect(JSON.stringify(f.events)).not.toContain("runtime-secret");
  expect(JSON.stringify(await f.scope.getToolRun(caller, "secret-env-call"))).not.toContain("runtime-secret");
  expect(f.secretReads).toHaveLength(1);
  const override = await f.call("shell", {
    command: 'test "$WINDLINE_SHELL_PRIVATE" = per-call && echo override',
    env: { WINDLINE_SHELL_PRIVATE: "per-call" },
  });
  expect(output(override)).toContain("override");
  expect(f.secretReads).toHaveLength(1);
});
