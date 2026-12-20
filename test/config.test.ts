import { expect, test } from "bun:test";
import type { ConfigRecord, PluginContext, ToolsScopeProvider } from "@windline/sdk";
import { readFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/index.js";
import { DEFAULT_CONFIG, readShellConfig, resolveEnvironment, shellConfigExtension, validateShellConfig } from "../src/config.js";

test("uses documented fallbacks without injecting them into configured values", () => {
  expect(readShellConfig({})).toEqual(DEFAULT_CONFIG);
  expect(readShellConfig({ targets: { build: { type: "ssh", host: "builder" } } })).toMatchObject({
    targets: { build: { type: "ssh", host: "builder" } },
    defaultTarget: "build",
  });
});

test("validates targets, default target references, environment bounds and secret reference syntax", () => {
  expect(() => validateShellConfig({
    targets: { build: { type: "command", argv: ["ssh", "builder", "{command}"] } },
    defaultTarget: "missing",
  })).toThrow("defaultTarget");
  expect(() => validateShellConfig({
    targets: { build: { type: "command", argv: ["ssh", "builder"] } },
  })).toThrow("targets");
  expect(() => validateShellConfig({ env: { "BAD NAME": "value" } })).toThrow("environment");
  expect(() => validateShellConfig({ env: { API_KEY: "secret:broken:reference:extra" } })).toThrow("environment");
  expect(() => validateShellConfig({ env: { API_KEY: "secret:key:vault" } })).not.toThrow();
});

test("offers configured targets as options without exposing target or environment values", async () => {
  const defaults = await shellConfigExtension.describe!({ values: {}, userId: "tester" });
  expect(defaults.options?.targets).toEqual([{ value: "local", label: "local" }]);

  const details = await shellConfigExtension.describe!({
    values: {
      targets: {
        remote: { type: "ssh", host: "builder.internal", identityFile: "/private/id_ed25519" },
        local: { type: "local" },
      },
      env: { API_TOKEN: "secret:private-id:vault" },
    },
    userId: "tester",
  });

  expect(details.options?.targets).toEqual([
    { value: "local", label: "local" },
    { value: "remote", label: "remote" },
  ]);
  expect(JSON.stringify(details)).not.toContain("builder.internal");
  expect(JSON.stringify(details)).not.toContain("private/id_ed25519");
  expect(JSON.stringify(details)).not.toContain("private-id");
});

test("keeps privileged target and secret environment properties outside client-editable config", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../windline.json"), "utf8")) as {
    provides: string[];
    permissions: string[];
    config: { properties: Record<string, { "x-windline"?: Record<string, unknown> }> };
  };
  expect(manifest.provides).toEqual(["tools@1"]);
  expect(manifest.permissions).toContain("config.plugins.windline-shell.read");
  expect(manifest.permissions).toContain("config.plugins.windline-shell.write");
  expect(manifest.permissions).toContain("secret.plugin.windline-shell.read");
  expect(manifest.permissions.some(permission => permission.startsWith("settings."))).toBe(false);
  expect(manifest.config.properties.targets?.["x-windline"]?.editable).toBeUndefined();
  expect(manifest.config.properties.env?.["x-windline"]?.editable).toBeUndefined();
  expect(manifest.config.properties.defaultTarget?.["x-windline"]?.options).toBe("targets");
  expect(manifest.config.properties.yieldMs?.["x-windline"]?.contextual).toBe(true);
  expect(manifest.config.properties.notifyOnCompletion?.["x-windline"]?.contextual).toBe(true);
  for (const key of ["defaultTarget", "targets", "env", "timeoutMs", "maxOutputBytes", "logRetentionDays", "pty"]) {
    expect(manifest.config.properties[key]?.["x-windline"]?.contextual).toBeUndefined();
  }
  expect(plugin.eventSchemas?.["tools@1:ToolJobFinished"]).toMatchObject({
    required: ["jobId", "status", "exitCode"],
  });
  expect(plugin.editableFields?.["tools@1:ToolJobFinished"]).toEqual([]);
});

test("resolves secret references only at runtime and returns generic failures", async () => {
  const calls: unknown[] = [];
  const context = {
    scopes: {
      providers: (ref: string) => ref === "secret@1" ? ["vault"] : [],
      call: async (...args: unknown[]) => {
        calls.push(args);
        return { value: "runtime-secret" };
      },
    },
  } as unknown as PluginContext;

  expect(await resolveEnvironment(context, { LANG: "C", API_TOKEN: "secret:token-id:vault" })).toEqual({
    LANG: "C", API_TOKEN: "runtime-secret",
  });
  expect(JSON.stringify(calls)).toContain("token-id");
  expect(JSON.stringify(calls)).not.toContain("runtime-secret");

  const denied = {
    scopes: { providers: () => ["vault"], call: async () => { throw new Error("private backend detail"); } },
  } as unknown as PluginContext;
  await expect(resolveEnvironment(denied, { API_TOKEN: "secret:token-id:vault" }))
    .rejects.toThrow("A configured local environment secret could not be read.");
});

test("emits the Shell tools domain event when live catalog defaults change", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "shell-config-"));
  let current: ConfigRecord = {};
  let listener: ((next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) | undefined;
  const events: unknown[] = [];
  const context = {
    name: "windline-shell",
    dataDir: temp.path,
    config: {
      get: () => current,
      onChange: (callback: typeof listener) => {
        listener = callback;
        return () => { listener = undefined; };
      },
    },
    permissions: { check: () => ({ allowed: true }) },
    scopes: { providers: () => [] },
    async emit(ref: string, event: string, data: unknown) { events.push({ ref, event, data }); return { errors: [] }; },
  } as unknown as PluginContext;

  await plugin.init(context);
  try {
    current = {
      targets: { local: { type: "local" }, build: { type: "ssh", host: "builder" } },
      defaultTarget: "build", yieldMs: 1_234, notifyOnCompletion: false,
    };
    await listener?.(current, {});
    const tools = plugin.scopes?.["tools@1"] as unknown as ToolsScopeProvider;
    const shellTool = (await tools.listTools({ caller: "plugin:test" })).find(tool => tool.name === "shell");
    expect(shellTool?.description).toContain("Default: build. Yields after 1234 ms by default.");
    expect(shellTool?.description).toContain("Completion notifications are off.");
    expect(events).toEqual([{
      ref: "tools@1", event: "ToolsChanged",
      data: { provider: "windline-shell", reason: "updated", added: [], removed: [] },
    }]);
  } finally {
    await plugin.unload?.();
  }
});
