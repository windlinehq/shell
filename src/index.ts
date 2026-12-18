import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginDefinition, SettingsScopeProvider, ToolsScopeProvider } from "@windline/sdk";
import { ShellProvider } from "./provider.js";
import { ShellSettings } from "./settings.js";

let state: { shell: ShellProvider; settings: ShellSettings } | undefined;

// Core binds method descriptors before init, so resolve the live provider on each call.
function bind<T extends object>(keys: readonly (keyof T & string)[], select: (ready: NonNullable<typeof state>) => T) {
  return Object.fromEntries(keys.map(key => [key, (...args: unknown[]) => {
    if (!state) throw new Error("Shell is unavailable.");
    const provider = select(state);
    return Reflect.apply(provider[key] as Function, provider, args);
  }]));
}

export default {
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"], s => s.shell.scope),
    "settings@1": bind<SettingsScopeProvider>(["open", "refresh", "change", "save", "discard", "action", "close"], s => s.settings.provider),
  },
  editableFields: { ...SETTINGS_EDITABLE_FIELDS, ...TOOLS_EDITABLE_FIELDS, "tools@1:ToolJobFinished": [] },
  eventSchemas: {
    ...SETTINGS_EVENT_SCHEMAS,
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
    const settings = await ShellSettings.open(context);
    state = { settings, shell: new ShellProvider(context, () => settings.current()) };
  },
  async unload() {
    const active = state;
    state = undefined;
    await active?.shell.close();
    active?.settings.dispose();
  },
} satisfies PluginDefinition;
