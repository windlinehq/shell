import { TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginDefinition, ToolsScopeProvider } from "@windline/sdk";
import { readShellConfig, shellConfigExtension } from "./config.js";
import { ShellProvider } from "./provider.js";

let state: { shell: ShellProvider; unsubscribeConfig: () => void } | undefined;

// Core binds method descriptors before init, so resolve the live provider on each call.
function bind<T extends object>(keys: readonly (keyof T & string)[], select: (ready: NonNullable<typeof state>) => T) {
  return Object.fromEntries(keys.map(key => [key, (...args: unknown[]) => {
    if (!state) throw new Error("Shell is unavailable.");
    const provider = select(state);
    return Reflect.apply(provider[key] as Function, provider, args);
  }]));
}

export default {
  config: shellConfigExtension,
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"], s => s.shell.scope),
  },
  editableFields: { ...TOOLS_EDITABLE_FIELDS, "tools@1:ToolJobFinished": [] },
  eventSchemas: {
    "tools@1:ToolJobFinished": {
      type: "object", additionalProperties: false, required: ["jobId", "status", "exitCode"],
      properties: {
        jobId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
        status: { enum: ["exited", "timed_out", "lost", "killed"] },
        exitCode: { type: ["integer", "null"] },
      },
    },
  },
  async init(context) {
    const shell = new ShellProvider(context, () => readShellConfig(context.config.get()));
    const unsubscribeConfig = context.config.onChange(async (next, previous) => {
      const before = readShellConfig(previous);
      const after = readShellConfig(next);
      const toolCatalogChanged = JSON.stringify(before.targets) !== JSON.stringify(after.targets)
        || before.defaultTarget !== after.defaultTarget
        || before.yieldMs !== after.yieldMs
        || before.notifyOnCompletion !== after.notifyOnCompletion;
      if (!toolCatalogChanged) return;
      await context.emit("tools@1", "ToolsChanged", {
        provider: context.name, reason: "updated", added: [], removed: [],
      }, undefined, { editableFields: [] }).catch(() => undefined);
    });
    state = { shell, unsubscribeConfig };
  },
  async unload() {
    const active = state;
    state = undefined;
    active?.unsubscribeConfig();
    await active?.shell.close();
  },
} satisfies PluginDefinition;
