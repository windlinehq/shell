import {
  createSettingsProvider,
  type Option,
  type PluginContext,
  type SettingValue,
  type SettingsItem,
  type SettingsPatch,
  type SettingsScopeProvider,
  type SettingsIssue,
} from "@windline/sdk";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { validateTarget } from "./targets.js";
import type { ShellConfig, Target } from "./types.js";

const DEFAULT_CONFIG: ShellConfig = {
  targets: { local: { type: "local" } },
  defaultTarget: "local",
  env: {},
  notifyOnCompletion: true,
  yieldMs: 15_000,
  timeoutMs: 0,
  maxOutputBytes: 32_768,
  logRetentionDays: 14,
  pty: false,
};

const MAX_TARGETS = 32;
const MAX_SETTINGS_FILE_BYTES = 131_072;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_LOG_RETENTION_DAYS = 3_650;
const MAX_TIMEOUT_MS = 2_147_483_647;
const SETTING_IDS = ["targets", "defaultTarget", "notifyOnCompletion", "yieldMs", "timeoutMs", "maxOutputBytes", "logRetentionDays", "pty"] as const;
type SettingId = typeof SETTING_IDS[number];
// A null entry inherits the startup value without copying it to disk.
type EnvOverrides = Record<string, string | null>;
type RuntimeOverrides = Partial<Omit<ShellConfig, "env">> & { env?: EnvOverrides };
const MAX_ENV_NAMES = 64;

function validEnvNames(names: unknown): names is string[] {
  return Array.isArray(names) && names.length <= MAX_ENV_NAMES && new Set(names).size === names.length
    && names.every(name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name));
}

function validEnvValue(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !value.includes("\0");
}

function validEnv(env: unknown, allowInherited: boolean): env is EnvOverrides {
  return isRecord(env) && validEnvNames(Object.keys(env))
    && Object.values(env).every(value => (allowInherited && value === null) || validEnvValue(value))
    && Buffer.byteLength(JSON.stringify(env)) <= 49_152;
}

function effectiveConfig(startup: ShellConfig, overrides: RuntimeOverrides): ShellConfig {
  const { env, ...other } = overrides;
  const values = Object.entries(env ?? startup.env).flatMap(([key, value]) => {
    if (value !== null) return [[key, value]];
    return Object.hasOwn(startup.env, key) ? [[key, startup.env[key]]] : [];
  });
  return { ...startup, ...other, env: Object.fromEntries(values), targets: cloneTargets(other.targets ?? startup.targets) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneTargets(targets: Record<string, Target>): Record<string, Target> {
  const result: Record<string, Target> = Object.create(null) as Record<string, Target>;
  for (const name of Object.keys(targets).sort()) result[name] = structuredClone(targets[name]!);
  return result;
}

function validTargetName(name: string): boolean {
  return name.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function parseTargets(value: unknown): Record<string, Target> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length < 1 || entries.length > MAX_TARGETS) return undefined;
  const targets: Record<string, Target> = Object.create(null) as Record<string, Target>;
  for (const [name, target] of entries) {
    if (!validTargetName(name) || !validateTarget(target)) return undefined;
    targets[name] = structuredClone(target);
  }
  return targets;
}

function parseTargetsInput(value: unknown): Record<string, Target> | undefined {
  if (!Array.isArray(value)) return undefined;
  const targets: Record<string, Target> = Object.create(null);
  for (const row of value) {
    if (!isRecord(row) || typeof row.name !== "string" || !validTargetName(row.name) || Object.hasOwn(targets, row.name)) {
      return undefined;
    }
    const { name, ...target } = row;
    // Empty optional fields can remain after switching target types in the editor.
    for (const key of ["shell", "host", "identityFile", "cwd"]) {
      if (target[key] === "") delete target[key];
    }
    if (Array.isArray(target.argv) && !target.argv.length) delete target.argv;
    if (!validateTarget(target)) return undefined;
    targets[name] = target;
  }
  return parseTargets(targets);
}

function configuredTargets(value: unknown): Record<string, Target> {
  if (value === undefined) return cloneTargets(DEFAULT_CONFIG.targets);
  if (!isRecord(value)) throw new Error("Invalid Shell targets config.");
  const parsed = parseTargets(value);
  if (!parsed) throw new Error("Invalid Shell targets config.");
  return parsed;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function configuredDefaults(config: PluginContext["config"]): ShellConfig {
  const targets = configuredTargets(config.targets);
  const env = config.env === undefined ? DEFAULT_CONFIG.env : config.env;
  if (!validEnv(env, false)) throw new Error("Invalid Shell environment config.");
  const defaultTarget = config.defaultTarget ?? (Object.hasOwn(targets, "local") ? "local" : Object.keys(targets).sort()[0]);
  if (typeof defaultTarget !== "string" || !Object.hasOwn(targets, defaultTarget)) {
    throw new Error("Shell defaultTarget must name a configured target.");
  }
  return {
    targets,
    defaultTarget,
    env: { ...env } as Record<string, string>,
    notifyOnCompletion: typeof config.notifyOnCompletion === "boolean" ? config.notifyOnCompletion : DEFAULT_CONFIG.notifyOnCompletion,
    yieldMs: isIntegerInRange(config.yieldMs, 0, 600_000) ? config.yieldMs : DEFAULT_CONFIG.yieldMs,
    timeoutMs: isIntegerInRange(config.timeoutMs, 0, MAX_TIMEOUT_MS) ? config.timeoutMs : DEFAULT_CONFIG.timeoutMs,
    maxOutputBytes: isIntegerInRange(config.maxOutputBytes, 1, MAX_OUTPUT_BYTES) ? config.maxOutputBytes : DEFAULT_CONFIG.maxOutputBytes,
    logRetentionDays: isIntegerInRange(config.logRetentionDays, 0, MAX_LOG_RETENTION_DAYS) ? config.logRetentionDays : DEFAULT_CONFIG.logRetentionDays,
    pty: typeof config.pty === "boolean" ? config.pty : DEFAULT_CONFIG.pty,
  };
}

function targetsInputValue(value: Record<string, Target>): SettingValue {
  return Object.entries(value).map(([name, target]) => ({ name, ...target }));
}

function validFullConfig(value: ShellConfig): boolean {
  return Object.hasOwn(value.targets, value.defaultTarget)
    && isIntegerInRange(value.yieldMs, 0, 600_000)
    && isIntegerInRange(value.timeoutMs, 0, MAX_TIMEOUT_MS)
    && isIntegerInRange(value.maxOutputBytes, 1, MAX_OUTPUT_BYTES)
    && isIntegerInRange(value.logRetentionDays, 0, MAX_LOG_RETENTION_DAYS)
    && typeof value.notifyOnCompletion === "boolean"
    && typeof value.pty === "boolean";
}

function parseStoredOverrides(value: unknown, startup: ShellConfig): RuntimeOverrides {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "env" && !SETTING_IDS.includes(key as SettingId))) {
    throw new Error("Invalid Shell settings file.");
  }
  const parsed: RuntimeOverrides = {};
  if (Object.hasOwn(value, "env")) {
    if (!validEnv(value.env, true)) throw new Error("Invalid Shell settings file.");
    parsed.env = value.env;
  }
  if (Object.hasOwn(value, "targets")) {
    const targets = parseTargets(value.targets);
    if (!targets) throw new Error("Invalid Shell settings file.");
    parsed.targets = targets;
  }
  if (Object.hasOwn(value, "defaultTarget")) {
    if (typeof value.defaultTarget !== "string" || !validTargetName(value.defaultTarget)) throw new Error("Invalid Shell settings file.");
    parsed.defaultTarget = value.defaultTarget;
  }
  if (Object.hasOwn(value, "yieldMs")) {
    if (!isIntegerInRange(value.yieldMs, 0, 600_000)) throw new Error("Invalid Shell settings file.");
    parsed.yieldMs = value.yieldMs;
  }
  if (Object.hasOwn(value, "timeoutMs")) {
    if (!isIntegerInRange(value.timeoutMs, 0, MAX_TIMEOUT_MS)) throw new Error("Invalid Shell settings file.");
    parsed.timeoutMs = value.timeoutMs;
  }
  if (Object.hasOwn(value, "maxOutputBytes")) {
    if (!isIntegerInRange(value.maxOutputBytes, 1, MAX_OUTPUT_BYTES)) throw new Error("Invalid Shell settings file.");
    parsed.maxOutputBytes = value.maxOutputBytes;
  }
  if (Object.hasOwn(value, "logRetentionDays")) {
    if (!isIntegerInRange(value.logRetentionDays, 0, MAX_LOG_RETENTION_DAYS)) throw new Error("Invalid Shell settings file.");
    parsed.logRetentionDays = value.logRetentionDays;
  }
  for (const key of ["pty", "notifyOnCompletion"] as const) {
    if (!Object.hasOwn(value, key)) continue;
    if (typeof value[key] !== "boolean") throw new Error("Invalid Shell settings file.");
    parsed[key] = value[key];
  }
  const effective = effectiveConfig(startup, parsed);
  if (!validFullConfig(effective)) throw new Error("Invalid Shell settings file.");
  return parsed;
}

export class ShellSettings {
  readonly provider: SettingsScopeProvider;
  private readonly context: PluginContext;
  private readonly startup: ShellConfig;
  private readonly settingsFile: string;
  private readonly settingsProvider: ReturnType<typeof createSettingsProvider>;
  private overrides: RuntimeOverrides = {};

  private constructor(context: PluginContext) {
    this.context = context;
    this.startup = configuredDefaults(context.config);
    this.settingsFile = join(context.dataDir, "settings.json");
    this.settingsProvider = createSettingsProvider(context, {
      title: "Windline Shell",
      items: (draft) => this.items(draft),
      validate: (patch) => this.validate(patch),
      commit: (patch) => this.commit(patch),
    });
    this.provider = this.settingsProvider.scope;
  }

  static async open(context: PluginContext): Promise<ShellSettings> {
    const settings = new ShellSettings(context);
    settings.overrides = await settings.readOverrides();
    return settings;
  }

  current(): ShellConfig {
    return effectiveConfig(this.startup, this.overrides);
  }

  dispose(): void {
    this.settingsProvider.dispose();
  }

  private targetsForItems(draft: SettingsPatch): Record<string, Target> {
    if (Object.hasOwn(draft, "targets")) {
      if (draft.targets === undefined) return cloneTargets(this.startup.targets);
      return parseTargetsInput(draft.targets) ?? this.current().targets;
    }
    return this.current().targets;
  }

  private items(draft: SettingsPatch): SettingsItem[] {
    const effective = this.current();
    const targetOptions: Option[] = Object.keys(this.targetsForItems(draft)).sort().map((name) => ({ value: name, label: name }));
    if (!targetOptions.some(({ value }) => value === effective.defaultTarget)) {
      targetOptions.push({ value: effective.defaultTarget, label: `${effective.defaultTarget} (not configured)`, disabled: true, disabledReason: "Configure this target before selecting it." });
    }
    const values = this.overrides;
    const names = Object.hasOwn(draft, "envNames") ? draft.envNames ?? Object.keys(this.startup.env) : Object.keys(values.env ?? this.startup.env);
    return [
      {
        kind: "group", id: "execution-targets", label: "Execution targets", items: [
          {
            kind: "input", id: "targets", label: "Targets", type: "list", mode: "configured",
            description: "Name each target and fill in only the fields for its type. Anyone who can edit these targets can run commands.",
            ...(values.targets === undefined ? {} : { value: targetsInputValue(values.targets) }),
            default: targetsInputValue(this.startup.targets),
            minItems: 1, maxItems: MAX_TARGETS,
            items: {
              type: "object", fields: [
                { id: "name", label: "Name", type: "text", required: true, maxLength: 64 },
                { id: "type", label: "Type", type: "select", required: true, options: [
                  { value: "local", label: "Local" }, { value: "ssh", label: "SSH" }, { value: "command", label: "Command" },
                ] },
                { id: "cwd", label: "Default working directory", type: "text",
                  description: "Local paths start at the workspace. A session's remembered directory takes precedence." },
                { id: "shell", label: "Local shell", type: "text" },
                { id: "host", label: "SSH host", type: "text" },
                { id: "port", label: "SSH port", type: "number", min: 1, max: 65535, step: 1 },
                { id: "identityFile", label: "SSH identity file", type: "path", target: "file" },
                { id: "argv", label: "Command arguments", type: "list", items: { type: "text" },
                  description: "Start with the executable. Include {command} exactly once and optionally {cwd}. Keep credentials out of arguments." },
              ],
            },
          },
          {
            kind: "input", id: "defaultTarget", label: "Default target", type: "select", mode: "configured",
            description: "Target used when a tool call does not choose one explicitly.",
            ...(values.defaultTarget === undefined ? {} : { value: values.defaultTarget }),
            default: this.startup.defaultTarget,
            options: targetOptions,
          },
        ],
      },
      {
        kind: "group", id: "environment", label: "Local environment", items: [
          {
            kind: "input", id: "envNames", label: "Variable names", type: "list", mode: "configured",
            description: "Add a name here, then set its value below. Only local commands receive these defaults. Each call can override them.",
            default: Object.keys(this.startup.env),
            ...(values.env === undefined ? {} : { value: Object.keys(values.env) }),
            maxItems: MAX_ENV_NAMES, items: { type: "text", maxLength: 128 },
          },
          ...(validEnvNames(names) ? names : Object.keys(values.env ?? this.startup.env)).map((name): SettingsItem => ({
            kind: "input", id: `env.${name}`, label: name, type: "secret", mode: "configured",
            isSet: Object.hasOwn(effective.env, name),
            description: "Stored in a private file. Clear to use the startup value, if configured.",
          })),
        ],
      },
      {
        kind: "group", id: "execution", label: "Execution", items: [
          {
            kind: "input", id: "yieldMs", label: "Yield time", type: "duration", mode: "live",
            description: "How long to wait before returning control while a command continues. Set to 0 to return immediately.",
            ...(values.yieldMs === undefined ? {} : { value: values.yieldMs }),
            default: this.startup.yieldMs, minMs: 0, maxMs: 600_000,
          },
          {
            kind: "input", id: "notifyOnCompletion", label: "Notify Agent when background jobs finish", type: "boolean", mode: "live",
            description: "For new commands that yield, interrupt the session or start a turn on completion. Turn off to poll jobs manually.",
            ...(values.notifyOnCompletion === undefined ? {} : { value: values.notifyOnCompletion }),
            default: this.startup.notifyOnCompletion,
          },
          {
            kind: "input", id: "timeoutMs", label: "Command timeout", type: "duration", mode: "live",
            description: "Maximum command runtime. Set to 0 for no timeout.",
            ...(values.timeoutMs === undefined ? {} : { value: values.timeoutMs }),
            default: this.startup.timeoutMs, minMs: 0, maxMs: MAX_TIMEOUT_MS,
          },
          {
            kind: "input", id: "pty", label: "Use a pseudo-terminal", type: "boolean", mode: "live",
            description: "Run commands through a pseudo-terminal when the target supports it.",
            ...(values.pty === undefined ? {} : { value: values.pty }), default: this.startup.pty,
          },
        ],
      },
      {
        kind: "group", id: "output", label: "Output and logs", items: [
          {
            kind: "input", id: "maxOutputBytes", label: "Maximum output", type: "number", mode: "live",
            description: "Maximum command output returned to the caller.",
            ...(values.maxOutputBytes === undefined ? {} : { value: values.maxOutputBytes }),
            default: this.startup.maxOutputBytes, min: 1, max: MAX_OUTPUT_BYTES, step: 1, unit: "bytes",
          },
          {
            kind: "input", id: "logRetentionDays", label: "Log retention", type: "number", mode: "live",
            description: "Number of days to retain command logs. Set to 0 to remove logs as soon as cleanup runs.",
            ...(values.logRetentionDays === undefined ? {} : { value: values.logRetentionDays }),
            default: this.startup.logRetentionDays, min: 0, max: MAX_LOG_RETENTION_DAYS, step: 1, unit: "days",
          },
        ],
      },
    ];
  }

  private environmentPatch(patch: SettingsPatch): EnvOverrides | undefined {
    const current = this.overrides.env;
    const reset = Object.hasOwn(patch, "envNames") && patch.envNames === undefined;
    const names = patch.envNames ?? Object.keys(reset ? this.startup.env : current ?? this.startup.env);
    if (!validEnvNames(names)) throw new Error("Use unique variable names with letters, digits and underscores. Start with a letter or underscore.");
    const env = new Map<string, string | null>();
    for (const name of names) {
      env.set(name, !reset && current && Object.hasOwn(current, name) ? current[name] : null);
    }
    for (const [id, value] of Object.entries(patch)) {
      if (!id.startsWith("env.")) continue;
      const name = id.slice(4);
      if (!env.has(name)) throw new Error("Keep the variable name while editing its value.");
      if (value !== undefined && !validEnvValue(value)) throw new Error("Use at most 4,096 characters per value, without null characters.");
      env.set(name, value ?? null);
    }
    const result = Object.fromEntries(env);
    if (!validEnv(result, true)) throw new Error("Keep local environment settings below 48 KiB.");
    return reset && [...env.values()].every(value => value === null) ? undefined : result;
  }

  private validate(patch: SettingsPatch): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const candidate: ShellConfig = this.current();
    let targetsInvalid = false;
    try {
      this.environmentPatch(patch);
    } catch (error) {
      issues.push({ inputId: "envNames", message: (error as Error).message });
    }

    for (const [id, value] of Object.entries(patch)) {
      if (id === "envNames" || id.startsWith("env.")) continue;
      if (!SETTING_IDS.includes(id as SettingId)) {
        issues.push({ inputId: id, message: "This setting is not supported." });
        continue;
      }
      if (id === "targets") {
        if (value === undefined) candidate.targets = cloneTargets(this.startup.targets);
        else {
          const targets = parseTargetsInput(value);
          if (!targets) {
            targetsInvalid = true;
            issues.push({ inputId: id, message: "Use unique names and only fields for the selected type. SSH needs a host. A command needs an executable and exactly one {command}." });
          } else if (Buffer.byteLength(JSON.stringify(targets)) > 65_536) {
            issues.push({ inputId: id, message: "Keep targets below 64 KiB." });
          } else candidate.targets = targets;
        }
      } else if (id === "defaultTarget") {
        if (value === undefined) candidate.defaultTarget = this.startup.defaultTarget;
        else if (typeof value === "string" && validTargetName(value)) candidate.defaultTarget = value;
        else issues.push({ inputId: id, message: "Choose a valid target name." });
      } else if (id === "yieldMs") {
        if (value === undefined) candidate.yieldMs = this.startup.yieldMs;
        else if (isIntegerInRange(value, 0, 600_000)) candidate.yieldMs = value;
        else issues.push({ inputId: id, message: "Use a whole number from 0 to 600,000 milliseconds." });
      } else if (id === "timeoutMs") {
        if (value === undefined) candidate.timeoutMs = this.startup.timeoutMs;
        else if (isIntegerInRange(value, 0, MAX_TIMEOUT_MS)) candidate.timeoutMs = value;
        else issues.push({ inputId: id, message: `Use a whole number from 0 to ${MAX_TIMEOUT_MS} milliseconds, or 0 for no timeout.` });
      } else if (id === "maxOutputBytes") {
        if (value === undefined) candidate.maxOutputBytes = this.startup.maxOutputBytes;
        else if (isIntegerInRange(value, 1, MAX_OUTPUT_BYTES)) candidate.maxOutputBytes = value;
        else issues.push({ inputId: id, message: `Use a whole number from 1 to ${MAX_OUTPUT_BYTES} bytes.` });
      } else if (id === "logRetentionDays") {
        if (value === undefined) candidate.logRetentionDays = this.startup.logRetentionDays;
        else if (isIntegerInRange(value, 0, MAX_LOG_RETENTION_DAYS)) candidate.logRetentionDays = value;
        else issues.push({ inputId: id, message: `Use a whole number from 0 to ${MAX_LOG_RETENTION_DAYS} days.` });
      } else if (id === "pty" || id === "notifyOnCompletion") {
        if (value === undefined) candidate[id] = this.startup[id];
        else if (typeof value === "boolean") candidate[id] = value;
        else issues.push({ inputId: id, message: "Choose true or false." });
      }
    }

    if (!targetsInvalid && !Object.hasOwn(candidate.targets, candidate.defaultTarget)) {
      const defaultWasEdited = Object.hasOwn(patch, "defaultTarget");
      issues.push({
        inputId: defaultWasEdited ? "defaultTarget" : "targets",
        message: defaultWasEdited ? "Choose a target that exists in the target list." : "Keep the current default target or choose a new one before removing it.",
      });
    }
    return issues;
  }

  private async commit(patch: SettingsPatch): Promise<void> {
    const next: RuntimeOverrides = { ...this.overrides };
    if (Object.keys(patch).some(id => id === "envNames" || id.startsWith("env."))) {
      const env = this.environmentPatch(patch);
      if (env === undefined) delete next.env;
      else next.env = env;
    }
    for (const [id, value] of Object.entries(patch)) {
      if (id === "envNames" || id.startsWith("env.")) continue;
      if (!SETTING_IDS.includes(id as SettingId)) throw new Error("Unsupported Shell setting.");
      if (value === undefined) {
        delete next[id as SettingId];
      } else if (id === "targets") {
        const targets = parseTargetsInput(value);
        if (!targets) throw new Error("Invalid Shell targets settings.");
        next.targets = targets;
      } else if (id === "defaultTarget" && typeof value === "string") next.defaultTarget = value;
      else if (id === "yieldMs" && isIntegerInRange(value, 0, 600_000)) next.yieldMs = value;
      else if (id === "timeoutMs" && isIntegerInRange(value, 0, MAX_TIMEOUT_MS)) next.timeoutMs = value;
      else if (id === "maxOutputBytes" && isIntegerInRange(value, 1, MAX_OUTPUT_BYTES)) next.maxOutputBytes = value;
      else if (id === "logRetentionDays" && isIntegerInRange(value, 0, MAX_LOG_RETENTION_DAYS)) next.logRetentionDays = value;
      else if ((id === "pty" || id === "notifyOnCompletion") && typeof value === "boolean") next[id] = value;
      else throw new Error("Invalid Shell setting value.");
    }
    const effective = effectiveConfig(this.startup, next);
    if (!validFullConfig(effective)) throw new Error("Invalid Shell settings combination.");
    await this.writeOverrides(next);
    this.overrides = next;
    if (["defaultTarget", "targets", "yieldMs", "notifyOnCompletion"].some(key => Object.hasOwn(patch, key))) {
      // The catalog exposes the configured targets, timing defaults and completion behavior.
      await this.context.emit("tools@1", "ToolsChanged", {
        provider: this.context.name, reason: "updated", added: [], removed: [],
      }, undefined, { editableFields: [] }).catch(() => {});
    }
  }

  private async readOverrides(): Promise<RuntimeOverrides> {
    let handle;
    try {
      handle = await open(this.settingsFile, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_SETTINGS_FILE_BYTES) throw new Error("Invalid Shell settings file.");
      const parsed: unknown = JSON.parse(await handle.readFile({ encoding: "utf8" }));
      if (!isRecord(parsed) || parsed.version !== 1 || !Object.hasOwn(parsed, "values")) throw new Error("Invalid Shell settings file.");
      return parseStoredOverrides(parsed.values, this.startup);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return {};
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async writeOverrides(values: RuntimeOverrides): Promise<void> {
    await mkdir(this.context.dataDir, { recursive: true, mode: 0o700 });
    await chmod(this.context.dataDir, 0o700);
    const temp = join(this.context.dataDir, `.settings-${crypto.randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      const contents = JSON.stringify({ version: 1, values });
      if (Buffer.byteLength(contents) > MAX_SETTINGS_FILE_BYTES) throw new Error("Shell settings exceed the size limit.");
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, this.settingsFile);
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  }
}
