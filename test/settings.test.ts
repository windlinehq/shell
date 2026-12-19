import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallInfo, PluginContext, SettingsItem, SettingsSnapshot, SettingValue } from "@windline/sdk";
import { ShellSettings } from "../src/settings.js";
import type { Target } from "../src/types.js";

const surface: CallInfo = { caller: "plugin:shell-settings-test" };
const ownerProof = { delegation: "shell-settings-owner" };

function context(dataDir: string, config: PluginContext["config"] = {}): PluginContext {
  return {
    name: "windline-shell",
    dataDir,
    config,
    async emit() {
      return { result: undefined, cancelled: false, cancels: [], errors: [] };
    },
    permissions: {
      check: () => ({ allowed: true, userId: "owner-user" }),
    },
    tokens: {
      verifyDelegation: (delegation: string) => {
        if (delegation !== ownerProof.delegation) throw new Error("Invalid proof.");
        return { id: delegation, userId: "owner-user", plugin: "windline-shell", issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER };
      },
    },
  } as unknown as PluginContext;
}

function findInput(snapshot: SettingsSnapshot, id: string): Extract<SettingsItem, { kind: "input" }> {
  const visit = (items: SettingsItem[]): Extract<SettingsItem, { kind: "input" }> | undefined => {
    for (const item of items) {
      if (item.kind === "input" && item.id === id) return item;
      if (item.kind === "group") {
        const nested = visit(item.items);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  const item = visit(snapshot.items);
  if (!item) throw new Error(`Missing settings input ${id}.`);
  return item;
}

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-shell-settings-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("uses configurable defaults and returns isolated live config", async () => {
  await withDataDir(async (dataDir) => {
    const settings = await ShellSettings.open(context(dataDir, {
      targets: { remote: { type: "ssh", host: "builder.example" } },
      defaultTarget: "remote",
      yieldMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 65_536,
      logRetentionDays: 0,
      pty: true,
    }));
    expect(settings.current()).toEqual({
      env: {},
      notifyOnCompletion: true,
      targets: { remote: { type: "ssh", host: "builder.example" } },
      defaultTarget: "remote",
      yieldMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 65_536,
      logRetentionDays: 0,
      pty: true,
    });
    const exposed = settings.current();
    exposed.targets.remote = { type: "local" };
    expect(settings.current().targets.remote).toEqual({ type: "ssh", host: "builder.example" });
    settings.dispose();
  });
});

test("persists settings changes and clear returns to manifest config defaults", async () => {
  await withDataDir(async (dataDir) => {
    const startup = context(dataDir, { yieldMs: 2_000 });
    const settings = await ShellSettings.open(startup);
    const opened = await settings.provider.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(findInput(opened.snapshot, "yieldMs").default).toBe(2_000);

    const staged = await settings.provider.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "yieldMs",
      mode: "live",
      op: "set",
      value: 0,
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const saved = await settings.provider.save(surface, {
      sessionId: staged.snapshot.sessionId,
      revision: staged.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(saved.ok).toBe(true);
    expect(settings.current().yieldMs).toBe(0);
    const persisted = JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8")) as {
      version: number;
      values: Record<string, unknown>;
    };
    expect(persisted).toEqual({ version: 1, values: { yieldMs: 0 } });
    settings.dispose();

    const reopened = await ShellSettings.open(startup);
    expect(reopened.current().yieldMs).toBe(0);
    const reopenedView = await reopened.provider.open(surface, ownerProof);
    expect(reopenedView.ok).toBe(true);
    if (reopenedView.ok) {
      const cleared = await reopened.provider.change(surface, {
        sessionId: reopenedView.snapshot.sessionId,
        revision: reopenedView.snapshot.revision,
        delegation: ownerProof.delegation,
        inputId: "yieldMs",
        mode: "live",
        op: "clear",
      });
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        const reset = await reopened.provider.save(surface, {
          sessionId: cleared.snapshot.sessionId,
          revision: cleared.snapshot.revision,
          delegation: ownerProof.delegation,
        });
        expect(reset.ok).toBe(true);
      }
    }
    expect(reopened.current().yieldMs).toBe(2_000);
    reopened.dispose();
  });
});

test("validates target maps and cross-field defaults before saving", async () => {
  await withDataDir(async (dataDir) => {
    const settings = await ShellSettings.open(context(dataDir));
    const opened = await settings.provider.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const targets: Record<string, Target> = {
      local: { type: "local" },
      remote: { type: "command", argv: ["ssh", "builder.example", "{command}"], cwd: "/work" },
    };
    const targetChange = await settings.provider.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "targets",
      mode: "configured",
      op: "set",
      value: Object.entries(targets).map(([name, target]) => ({ name, ...target })),
    });
    expect(targetChange.ok).toBe(true);
    if (!targetChange.ok) return;

    expect(settings.current().targets.remote).toBeUndefined();
    const selector = findInput(targetChange.snapshot, "defaultTarget");
    expect(selector.type === "select" && selector.options.map(o => o.value)).toContain("remote");
    const defaultChange = await settings.provider.change(surface, {
      sessionId: targetChange.snapshot.sessionId,
      revision: targetChange.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultTarget",
      mode: "configured",
      op: "set",
      value: "remote",
    });
    expect(defaultChange.ok).toBe(true);
    if (!defaultChange.ok) return;
    const saved = await settings.provider.save(surface, {
      sessionId: defaultChange.snapshot.sessionId,
      revision: defaultChange.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(saved.ok).toBe(true);
    expect(settings.current().defaultTarget).toBe("remote");
    expect(settings.current().targets.remote).toEqual(targets.remote);

    const persisted = JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8")) as { values: Record<string, SettingValue> };
    expect(persisted.values.targets).toEqual(targets);
    settings.dispose();
  });
});

test("rejects invalid command templates and out of range values", async () => {
  await withDataDir(async (dataDir) => {
    const settings = await ShellSettings.open(context(dataDir));
    const opened = await settings.provider.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const badTargets = await settings.provider.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "targets",
      mode: "configured",
      op: "set",
      value: [{ name: "local", type: "command", argv: ["ssh", "builder.example"] }],
    });
    if (!badTargets.ok) throw new Error(badTargets.code);
    expect(badTargets.snapshot.issues[0]?.inputId).toBe("targets");
    expect(await settings.provider.save(surface, {
      sessionId: opened.snapshot.sessionId, revision: badTargets.snapshot.revision, ...ownerProof,
    })).toMatchObject({ ok: false, code: "INVALID" });

    const badYield = await settings.provider.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: badTargets.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "yieldMs",
      mode: "live",
      op: "set",
      value: 600_001,
    });
    expect(badYield).toMatchObject({ ok: false, code: "INVALID" });
    settings.dispose();
  });
});

test("a remote-only configuration never silently falls back to local execution", async () => {
  await withDataDir(async dataDir => {
    const targets = { build: { type: "ssh", host: "builder.example" } };
    const settings = await ShellSettings.open(context(dataDir, { targets }));
    expect(settings.current().defaultTarget).toBe("build");
    expect(Object.keys(settings.current().targets)).toEqual(["build"]);
    settings.dispose();
    await expect(ShellSettings.open(context(dataDir, { targets, defaultTarget: "wrong" }))).rejects.toThrow("defaultTarget");
  });
});

test("structured rows can rename the default target atomically and reject duplicate names", async () => {
  await withDataDir(async dataDir => {
    const startup = context(dataDir);
    const settings = await ShellSettings.open(startup);
    const opened = await settings.provider.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    expect(findInput(snapshot, "targets")).toMatchObject({ type: "list", default: [{ name: "local", type: "local" }] });
    const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, ...ownerProof });
    const change = async (inputId: string, value: SettingValue) => {
      const changed = await settings.provider.change(surface, { ...proof(), inputId, value, mode: "configured", op: "set" });
      if (!changed.ok) throw new Error(changed.code);
      snapshot = changed.snapshot;
    };
    const local = { name: "work", type: "local", cwd: "src", host: "", argv: [] };
    await change("targets", [local, local]);
    expect(snapshot.issues[0]?.inputId).toBe("targets");
    await change("targets", [local]);
    expect(snapshot.issues[0]?.inputId).toBe("targets");
    await change("defaultTarget", "work");
    expect(snapshot.issues).toEqual([]);
    expect((await settings.provider.save(surface, proof())).ok).toBe(true);
    settings.dispose();
    const restarted = await ShellSettings.open(startup);
    expect(restarted.current()).toMatchObject({ defaultTarget: "work", targets: { work: { type: "local", cwd: "src" } } });
    restarted.dispose();
  });
});

test("local environment values are write-only and inherit startup defaults", async () => {
  await withDataDir(async dataDir => {
    const startup = context(dataDir, { env: { LANG: "startup-value" } });
    const settings = await ShellSettings.open(startup);
    const opened = await settings.provider.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    expect(findInput(snapshot, "env.LANG")).toMatchObject({ type: "secret", isSet: true });
    expect(JSON.stringify(snapshot)).not.toContain("startup-value");
    const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, ...ownerProof });
    const change = async (inputId: string, value: SettingValue) => {
      const changed = await settings.provider.change(surface, { ...proof(), inputId, value, mode: "configured", op: "set" });
      if (!changed.ok) throw new Error(changed.code);
      snapshot = changed.snapshot;
      expect(JSON.stringify(snapshot)).not.toContain("runtime-value");
    };
    const save = async () => {
      const saved = await settings.provider.save(surface, proof());
      if (!saved.ok) throw new Error(saved.code);
      snapshot = saved.snapshot;
      expect(JSON.stringify(snapshot)).not.toContain("runtime-value");
    };
    await change("envNames", ["BAD KEY"]);
    expect(snapshot.issues[0]?.inputId).toBe("envNames");
    await change("envNames", ["LANG", "LANG"]);
    expect(snapshot.issues[0]?.inputId).toBe("envNames");
    await change("envNames", ["LANG", "TOKEN"]);
    expect(findInput(snapshot, "env.TOKEN")).toMatchObject({ type: "secret", isSet: false });
    await change("env.TOKEN", "runtime-value\0");
    expect(snapshot.issues[0]?.inputId).toBe("envNames");
    await change("env.TOKEN", "runtime-value");
    expect(snapshot.issues).toEqual([]);
    await save();
    expect(findInput(snapshot, "env.TOKEN")).toMatchObject({ type: "secret", isSet: true });
    expect(await readFile(join(dataDir, "settings.json"), "utf8")).not.toContain("startup-value");
    const restarted = await ShellSettings.open(startup);
    expect(restarted.current().env).toEqual({ LANG: "startup-value", TOKEN: "runtime-value" });
    restarted.dispose();
    await change("envNames", []);
    await save();
    expect(settings.current().env).toEqual({});
    expect(await readFile(join(dataDir, "settings.json"), "utf8")).not.toContain("runtime-value");
    settings.dispose();
    await expect(ShellSettings.open(context(dataDir, { env: { "2BAD": "example" } }))).rejects.toThrow("environment");
  });
});
