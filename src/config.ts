import type { ConfigDetails, ConfigExtension, ConfigRecord, PluginContext } from "@windline/sdk";
import { validateTarget } from "./targets.js";
import type { ShellConfig, Target } from "./types.js";

export const DEFAULT_CONFIG: ShellConfig = {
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

export const MAX_TARGETS = 32;
export const MAX_ENV_NAMES = 64;
export const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_LOG_RETENTION_DAYS = 3_650;
export const MAX_YIELD_MS = 600_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;

const MAX_TARGETS_BYTES = 65_536;
const MAX_ENV_BYTES = 49_152;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_REFERENCE = /^secret:([^:]+)(?::([^:]+))?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function int(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function cloneTargets(targets: Record<string, Target>): Record<string, Target> {
  const result: Record<string, Target> = Object.create(null) as Record<string, Target>;
  for (const name of Object.keys(targets).sort()) result[name] = structuredClone(targets[name]!);
  return result;
}

function parseTargets(value: unknown): Record<string, Target> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length < 1 || entries.length > MAX_TARGETS) return undefined;
  const targets: Record<string, Target> = Object.create(null) as Record<string, Target>;
  for (const [name, target] of entries) {
    if (!TARGET_NAME.test(name) || !validateTarget(target)) return undefined;
    targets[name] = structuredClone(target);
  }
  if (Buffer.byteLength(JSON.stringify(targets)) > MAX_TARGETS_BYTES) return undefined;
  return targets;
}

function validEnv(value: unknown): value is Record<string, string> {
  return isRecord(value)
    && Object.keys(value).length <= MAX_ENV_NAMES
    && Object.keys(value).every(name => ENV_NAME.test(name))
    && Object.values(value).every(item => typeof item === "string" && item.length <= 4096 && !item.includes("\0")
      && (!item.startsWith("secret:") || SECRET_REFERENCE.test(item)))
    && Buffer.byteLength(JSON.stringify(value)) <= MAX_ENV_BYTES;
}

function requiredValue<T>(value: unknown, fallback: T, valid: (candidate: unknown) => candidate is T, message: string): T {
  if (value === undefined) return fallback;
  if (!valid(value)) throw new Error(message);
  return value;
}

/** Builds an isolated runtime snapshot and applies Shell's documented fallbacks. */
export function readShellConfig(values: ConfigRecord): ShellConfig {
  const targets = values.targets === undefined
    ? cloneTargets(DEFAULT_CONFIG.targets)
    : parseTargets(values.targets);
  if (!targets) throw new Error("Invalid Shell targets config.");

  const defaultTarget = values.defaultTarget === undefined
    ? Object.hasOwn(targets, "local") ? "local" : Object.keys(targets).sort()[0]!
    : values.defaultTarget;
  if (typeof defaultTarget !== "string" || !Object.hasOwn(targets, defaultTarget)) {
    throw new Error("Shell defaultTarget must name a configured target.");
  }

  const env = values.env === undefined ? {} : values.env;
  if (!validEnv(env)) throw new Error("Invalid Shell environment config.");

  return {
    targets,
    defaultTarget,
    env: { ...env },
    notifyOnCompletion: requiredValue(values.notifyOnCompletion, DEFAULT_CONFIG.notifyOnCompletion,
      (value): value is boolean => typeof value === "boolean", "Invalid Shell notifyOnCompletion config."),
    yieldMs: requiredValue(values.yieldMs, DEFAULT_CONFIG.yieldMs,
      (value): value is number => int(value, 0, MAX_YIELD_MS), "Invalid Shell yieldMs config."),
    timeoutMs: requiredValue(values.timeoutMs, DEFAULT_CONFIG.timeoutMs,
      (value): value is number => int(value, 0, MAX_TIMEOUT_MS), "Invalid Shell timeoutMs config."),
    maxOutputBytes: requiredValue(values.maxOutputBytes, DEFAULT_CONFIG.maxOutputBytes,
      (value): value is number => int(value, 1, MAX_OUTPUT_BYTES), "Invalid Shell maxOutputBytes config."),
    logRetentionDays: requiredValue(values.logRetentionDays, DEFAULT_CONFIG.logRetentionDays,
      (value): value is number => int(value, 0, MAX_LOG_RETENTION_DAYS), "Invalid Shell logRetentionDays config."),
    pty: requiredValue(values.pty, DEFAULT_CONFIG.pty,
      (value): value is boolean => typeof value === "boolean", "Invalid Shell pty config."),
  };
}

/** Validate schema-level bounds plus target and cross-field invariants before commit or reload. */
export function validateShellConfig(values: ConfigRecord): void {
  readShellConfig(values);
}

function configuredTargetOptions(value: unknown) {
  const targets = value === undefined ? cloneTargets(DEFAULT_CONFIG.targets) : parseTargets(value);
  return targets
    ? Object.keys(targets).sort().map(name => ({ value: name, label: name }))
    : [];
}

export const shellConfigExtension: ConfigExtension = {
  validate: validateShellConfig,
  describe(query): ConfigDetails {
    // `values` may include drafts. Parse it without mutation before building options.
    return { options: { targets: configuredTargetOptions(query.values.targets) } };
  },
};

function parseSecretReference(value: string): { id: string; provider?: string } | undefined {
  const match = SECRET_REFERENCE.exec(value);
  if (!match) return undefined;
  return { id: match[1]!, ...(match[2] ? { provider: match[2] } : {}) };
}

/** Resolve configured local environment references at launch time, never in config metadata. */
export async function resolveEnvironment(
  context: PluginContext,
  configured: Record<string, string>,
): Promise<Record<string, string>> {
  if (!validEnv(configured)) throw new Error("Invalid Shell environment config.");
  const result: Record<string, string> = {};
  const secretRequests: Array<{ name: string; provider: string; id: string }> = [];
  let providers: string[] | undefined;

  for (const [name, value] of Object.entries(configured)) {
    if (!value.startsWith("secret:")) {
      result[name] = value;
      continue;
    }
    const reference = parseSecretReference(value);
    if (!reference) throw new Error("A configured local environment secret could not be read.");
    if (providers === undefined) {
      try {
        providers = context.scopes.providers("secret@1");
      } catch {
        throw new Error("A configured local environment secret could not be read.");
      }
    }
    const provider = reference.provider ?? (providers.length === 1 ? providers[0] : undefined);
    if (!provider || !providers.includes(provider)) {
      throw new Error("A configured local environment secret could not be read.");
    }
    secretRequests.push({ name, provider, id: reference.id });
  }

  if (secretRequests.length > 0) {
    const resolved = await Promise.all(secretRequests.map(async ({ name, provider, id }) => {
      try {
        const secret = await context.scopes.call("secret@1", provider, "get", { id }) as { value?: unknown };
        if (typeof secret?.value !== "string" || secret.value.length > 4096 || secret.value.includes("\0")) {
          throw new Error("Invalid secret value.");
        }
        return [name, secret.value] as const;
      } catch {
        throw new Error("A configured local environment secret could not be read.");
      }
    }));
    for (const [name, value] of resolved) result[name] = value;
  }

  if (Buffer.byteLength(JSON.stringify(result)) > MAX_ENV_BYTES) {
    throw new Error("A configured local environment secret could not be read.");
  }
  return result;
}
