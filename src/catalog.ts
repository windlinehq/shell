import Ajv2020 from "ajv/dist/2020.js";
import type { ToolSpec } from "@windline/sdk";
import type { ShellConfig } from "./types.js";

const integer = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
const text = { type: "string", minLength: 1, maxLength: 131072, pattern: "^[^\\u0000]+$" };
const jobId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const wait = integer(0, 600000);
const definitions = {
  shell: {
    description: "Run a shell command. Returns a job ID if still running at yieldMs. Use process_poll for more output, process_write for input and process_kill to stop it.",
    required: ["command"],
    properties: {
      command: text, target: text, cwd: text,
      env: { type: "object", propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
        additionalProperties: { type: "string", pattern: "^[^\\u0000]*$" } },
      yieldMs: { ...wait, description: "Wait this long before returning a running job. Zero yields immediately." },
      timeoutMs: { ...integer(0, 2147483647), description: "Job lifetime, independent of yield. Zero disables the deadline." },
      pty: { type: "boolean", description: "Allocate an interactive terminal, including stdin." },
      stdin: { type: "boolean", description: "Keep the input pipe open for process_write." },
      cols: integer(1, 1000), rows: integer(1, 1000),
    },
  },
  process_list: {
    description: "List recent shell jobs for this session, including running and finished processes.",
    required: [], properties: { limit: integer(1, 200) },
  },
  process_poll: {
    description: "Wait for a shell job to finish or yield again and return output since the previous poll.",
    required: ["jobId"], properties: { jobId, waitMs: wait },
  },
  process_log: {
    description: "Read a page of the combined stdout and stderr log for a shell job by byte offset.",
    required: ["jobId"], properties: { jobId, offset: integer(0, Number.MAX_SAFE_INTEGER), limit: integer(1, 1048576) },
  },
  process_write: {
    description: "Write data to a shell job's stdin or PTY. Include a newline to submit a line. Set eof to close stdin.",
    required: ["jobId"], properties: { jobId, data: { type: "string", maxLength: 131072 }, eof: { type: "boolean" } },
  },
  process_kill: {
    description: "Terminate a running shell job and its local process tree.",
    required: ["jobId"], properties: { jobId },
  },
};
export type ToolName = keyof typeof definitions;
export type Input = {
  command: string; target?: string; cwd?: string; env?: Record<string, string>; yieldMs?: number;
  timeoutMs?: number; stdin?: boolean; pty?: boolean; cols?: number; rows?: number;
  jobId: string; waitMs?: number; offset?: number; limit?: number; data?: string; eof?: boolean;
};

const ajv = new Ajv2020({ strict: false, ownProperties: true });
export const catalog = new Map(Object.entries(definitions).map(([name, definition]) => {
  const inputSchema = { type: "object", additionalProperties: false, properties: definition.properties, required: definition.required };
  const validate = ajv.compile<Input>(inputSchema);
  const spec: ToolSpec = {
    provider: "windline-shell", name, description: definition.description, inputSchema,
    deferred: name !== "shell", tags: ["shell", "terminal", "process"],
    idempotency: ["process_list", "process_log"].includes(name) ? "read_only" : "non_idempotent",
  };
  return [name, { spec, validate }] as const;
}));

function cloneSpec(spec: ToolSpec, config?: ShellConfig): ToolSpec {
  const copy = structuredClone(spec);
  if (spec.name === "shell" && config) {
    const targets = Object.keys(config.targets);
    copy.description += ` Targets: ${targets.join(", ")}. Default: ${config.defaultTarget}. Yields after ${config.yieldMs} ms by default.`;
    if (!config.notifyOnCompletion) copy.description += " Completion notifications are off. Poll yielded jobs for results.";
    const properties = copy.inputSchema.properties as Record<string, unknown>;
    properties.target = { type: "string", enum: targets, default: config.defaultTarget };
  }
  return copy;
}

export function specs(config: ShellConfig): ToolSpec[] {
  return [...catalog.values()].map(({ spec }) => cloneSpec(spec, spec.name === "shell" ? config : undefined));
}

export function specFor(name: string, getConfig: () => ShellConfig): ToolSpec | null {
  const entry = catalog.get(name);
  if (!entry) return null;
  return cloneSpec(entry.spec, name === "shell" ? getConfig() : undefined);
}
