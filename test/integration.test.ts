import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { InferenceRunOptions, InferenceScopeProvider, PluginContext, PluginDefinition, Message, Session, Project, ToolResult } from "@windline/sdk";
import { copyFile, cp, mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function install(home: string, repo: string) {
  const source = resolve(import.meta.dir, "../..", repo);
  const dest = join(home, "plugins", "windline-" + repo);
  await mkdir(dest, { recursive: true });
  await copyFile(join(source, "windline.json"), join(dest, "windline.json"));
  await cp(join(source, "src"), join(dest, "src"), { recursive: true });
  await symlink(join(source, "node_modules"), join(dest, "node_modules"), "dir");
}

test("only a yielded job that finishes on its own interrupts inference through Core and Agent", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "shell-agent-"));
  const home = tmp.path;
  await install(home, "agent");
  await install(home, "shell");
  await writeFile(join(home, "config.toml"), `[windline-shell]
defaultTarget = "local"
yieldMs = 1234

[windline-shell.env]
API_TOKEN = "private-config-value"

[windline-shell.targets.local]
type = "local"

[windline-shell.targets.builder]
type = "ssh"
host = "private-builder.internal"
`);
  const fixture = join(home, "plugins", "test-model");
  await mkdir(fixture);
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "test-model", entry: "index.js", provides: ["inference@1"], require: ["agent@1", "tools@1"],
    hooks: ["tools@1:ToolJobFinished"],
  }));
  const events: unknown[] = [];
  let context!: PluginContext;
  const first = Promise.withResolvers<InferenceRunOptions>();
  const followup = Promise.withResolvers<void>();
  let turns = 0;
  const inference: InferenceScopeProvider = {
    getCapabilities() {
      return {
        provider: "test-model", label: "Test model", supportsStreaming: false, supportsTools: true,
        supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
        nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false, exposesCompactionBoundary: false,
      };
    },
    listModels() { return []; },
    async run(_call, _req, opts) {
      turns++;
      if (turns > 1) {
        followup.resolve();
        return { reason: "stop", text: "Observed completion" };
      }
      first.resolve(opts!);
      await new Promise<void>(resolve => opts!.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { reason: "cancelled", text: "" };
    },
  };
  const path = join(fixture, "index.js");
  await writeFile(path, "export default {};");
  Object.assign((await import(path)).default, {
    init(ctx) { context = ctx; },
    scopes: { "inference@1": inference },
    hooks: { "tools@1:ToolJobFinished": { end(end) { events.push(end.envelope.data); } } },
  } satisfies PluginDefinition);
  const core = await startCore({ home, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    const user = core.permissions.createUser("tester");
    core.permissions.attachPrincipal("plugin:test-model", user.id);
    core.permissions.attachPrincipal("plugin:windline-agent", user.id);
    for (const node of ["agent.*", "inference.run", "config.plugins.windline-shell.read", "config.plugins.windline-shell.write", "config.plugins.windline-shell.override"])
      core.permissions.grantUserPermission(user.id, node);
    const { token } = core.tokens.mint({ userId: user.id });
    const config = await context.config.describe(token, "windline-shell");
    expect(config.values).toEqual({ defaultTarget: "local", yieldMs: 1234 });
    expect(config.options?.targets).toEqual([
      { value: "builder", label: "builder" },
      { value: "local", label: "local" },
    ]);
    expect(Object.keys(config.schema.properties as Record<string, unknown>)).not.toContain("targets");
    expect(Object.keys(config.schema.properties as Record<string, unknown>)).not.toContain("env");
    expect(JSON.stringify(config)).not.toContain("private-config-value");
    expect(JSON.stringify(config)).not.toContain("private-builder.internal");
    const updatedConfig = await context.config.patch(token, "windline-shell", config.revision, { yieldMs: 4_321 });
    expect(updatedConfig.values.yieldMs).toBe(4_321);

    const muted = await context.config.createContext({ id: "shell-muted" });
    await muted.patch("windline-shell", { yieldMs: 0, notifyOnCompletion: false });
    const quick = await context.config.createContext({ id: "shell-quick" });
    await quick.patch("windline-shell", { yieldMs: 1000, notifyOnCompletion: true });
    const notifying = await context.config.createContext({ id: "shell-notifying" });
    await notifying.patch("windline-shell", { yieldMs: 0, notifyOnCompletion: true });
    const shellCall = (callId: string) => context.scopes.call("tools@1", "windline-shell", "invokeTool", {
      name: "shell", callId, input: {
        command: process.platform === "win32" ? "Start-Sleep -Milliseconds 150; Write-Output scoped" : "sleep 0.15; echo scoped",
      },
    }) as Promise<ToolResult & { backgroundJobId?: string; jobId?: string }>;
    const [mutedResult, quickResult] = await Promise.all([
      context.config.run([muted], () => shellCall("context-muted")),
      context.config.run([quick], () => shellCall("context-quick")),
    ]);
    expect(mutedResult.jobId).toBeTruthy();
    expect(mutedResult.backgroundJobId).toBeUndefined();
    expect(quickResult.isError).not.toBe(true);
    expect(quickResult.jobId).toBeUndefined();
    expect(quickResult.backgroundJobId).toBeUndefined();
    const notifyingResult = await context.config.run([notifying], () => shellCall("context-notifying"));
    expect(notifyingResult.backgroundJobId).toBeTruthy();
    expect(notifyingResult.jobId).toBeUndefined();
    expect((await context.config.describe(token, "windline-shell")).values.yieldMs).toBe(4_321);

    const liveTools = await context.scopes.call("tools@1", "windline-shell", "listTools") as { name: string; description: string }[];
    expect(liveTools.find(tool => tool.name === "shell")?.description).toContain("Yields after 4321 ms by default.");
    const { delegation } = core.tokens.signDelegation({ token, plugin: "windline-agent" });
    const { call } = context.scope("agent@1");
    const project = await call("createProject", { delegation, name: "demo", workspaceDir: home }) as Project;
    const session = await call("createSession", {
      delegation, projectId: project.id, model: { provider: "test-model", model: "test" },
    }) as Session;
    await call("updateSession", session.id, { approvalMode: "bypass" }, { delegation });
    await call("sendMessage", { sessionId: session.id, delegation, parts: [{ type: "text", text: "Run" }] });
    const opts = await first.promise;
    const bridge = opts.tools!;
    expect(bridge.list().map(tool => tool.name)).toEqual(["shell", "tool_search", "tool_call"]);
    const short = await bridge.call("short", "shell", { command: "echo quick" }, opts.signal!);
    expect(JSON.stringify(short)).toContain("quick");
    expect(events).toEqual([]);
    const running = await bridge.call("start", "shell", {
      command: process.platform === "win32" ? "Start-Sleep -Seconds 10" : "sleep 10",
      yieldMs: 0,
    }, opts.signal!) as ToolResult & { backgroundJobId?: string };
    expect(running.backgroundJobId).toBeTruthy();
    const stopped = await bridge.call("stop", "tool_call", {
      name: "windline-shell/process_kill", arguments: { jobId: running.backgroundJobId },
    }, opts.signal!);
    expect(stopped.isError).not.toBe(true);
    const long = await bridge.call("long", "shell", {
      command: process.platform === "win32" ? "Start-Sleep -Seconds 1; echo private-output" : "sleep 1; echo private-output",
      yieldMs: 100,
    }, opts.signal!);
    expect(JSON.stringify(long)).toContain("running");
    expect(events).toEqual([]);
    expect(opts.signal!.aborted).toBe(false);
    await followup.promise;
    expect(opts.signal!.aborted).toBe(true);
    expect(events).toMatchObject([{ status: "exited", exitCode: 0 }]);
    expect(JSON.stringify(events)).not.toContain("private-output");
    const messages = await call("getSessionMessages", session.id, { delegation }) as Message[];
    const notices = messages.filter(msg => msg.kind === "internal" && msg.role === "user");
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).toContain("exit code 0");
    const jobId = (events[0] as { jobId: string }).jobId;
    expect(JSON.stringify(notices)).toContain(jobId);
    const other = await context.scopes.call("tools@1", "windline-shell", "invokeTool", {
      name: "process_log", input: { jobId }, sessionId: session.id, callId: "unrelated",
    }) as ToolResult;
    expect(other.isError).toBe(true);
    expect(turns).toBe(2);
  } finally {
    await core.stop();
    expect(core.unloadErrors).toEqual([]);
  }
}, 12000);
