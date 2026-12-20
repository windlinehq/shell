import { Database } from "bun:sqlite";
import { join } from "node:path";
import type {
  PluginContext, ToolInvocationRequest, ToolResult, ToolRunRecord, ToolsScopeProvider,
} from "@windline/sdk";
import { catalog, specFor, specs, type ToolName } from "./catalog.js";
import { identity } from "./job-files.js";
import { Jobs, invalid } from "./jobs.js";
import type { ShellConfig } from "./types.js";

const SELF_IDENTITY = identity(process.pid) ?? null;

function failure(errorCode: NonNullable<ToolResult["errorCode"]>, message: string, cancelled = false): ToolResult {
  return { isError: true, errorCode, ...(cancelled ? { cancelled } : {}), content: [{ type: "text", text: message }] };
}
type Active = { caller: string; controller: AbortController; done: Promise<void> };

export class ShellProvider {
  private readonly db: Database;
  private readonly jobs: Jobs;
  private readonly active = new Map<string, Active>();
  private closed = false;

  constructor(private readonly context: PluginContext, private readonly config: () => ShellConfig) {
    this.db = new Database(join(context.dataDir, "shell.sqlite"), { create: true });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS calls(
        id TEXT PRIMARY KEY, caller TEXT NOT NULL, record TEXT NOT NULL, finished INTEGER,
        host_pid INTEGER NOT NULL, host_identity TEXT
      );
      CREATE INDEX IF NOT EXISTS by_caller ON calls(caller);
      CREATE INDEX IF NOT EXISTS calls_finished ON calls(finished);
      CREATE INDEX IF NOT EXISTS calls_session ON calls(json_extract(record,'$.sessionId'));
      CREATE INDEX IF NOT EXISTS calls_run ON calls(json_extract(record,'$.runId'));
      CREATE INDEX IF NOT EXISTS calls_status ON calls(json_extract(record,'$.status'));
    `);
    // More than one Core process may share this home. Recover only calls whose
    // host is gone. A yielded call is already complete and its job is independent.
    const interrupted = this.db.query("SELECT id,host_pid,host_identity,record FROM calls WHERE finished IS NULL").all() as
      { id: string; host_pid: number; host_identity: string | null; record: string }[];
    for (const row of interrupted) {
      let alive: boolean;
      try {
        process.kill(row.host_pid, 0);
        alive = !row.host_identity || identity(row.host_pid) === row.host_identity;
      } catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
      if (alive) continue;
      const record = JSON.parse(row.record) as ToolRunRecord;
      record.status = "unknown";
      record.errorCode = "TOOL_OUTCOME_UNKNOWN";
      record.finishedAt = record.updatedAt = new Date().toISOString();
      this.db.query("UPDATE calls SET record=?,finished=? WHERE id=? AND finished IS NULL")
        .run(JSON.stringify(record), Date.now(), row.id);
    }
    this.jobs = new Jobs(context, this.db, config);
  }

  async close() {
    this.closed = true;
    const pending = [...this.active.values()];
    for (const call of pending) call.controller.abort();
    await Promise.allSettled(pending.map(call => call.done));
    await this.jobs.close();
    this.db.close();
  }

  private allowed(caller: string, action: "read" | "manage") {
    return this.context.permissions.check({ principal: caller, permission: "tools.runs." + action }).allowed;
  }

  private async invoke(caller: string, request: ToolInvocationRequest): Promise<ToolResult> {
    if (this.closed) return failure("TOOL_PROVIDER_UNLOADED", "Shell is stopping.");
    if (!request || typeof request.callId !== "string" || !request.callId) return invalid("Missing call ID.");
    const entry = catalog.get(request.name);
    if (!entry) return failure("TOOL_NOT_FOUND", "Unknown shell tool.");
    let ownerUserId = request.ownerUserId;
    if (request.delegation !== undefined) {
      try {
        const identity = this.context.tokens.verifyDelegation(request.delegation, { expectedPlugin: this.context.name });
        if (ownerUserId !== undefined && ownerUserId !== identity.userId) throw new Error();
        ownerUserId = identity.userId;
      } catch { return failure("TOOL_PERMISSION_DENIED", "Invalid delegation for this shell request."); }
    }
    let input: unknown;
    try { input = structuredClone(request.input); }
    catch { return invalid("Shell input must be JSON data."); }
    const { callId, name, timeoutMs } = request;
    if (!entry.validate(input) || (name === "process_write" && !input.data && !input.eof) ||
        (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))) {
      return invalid("Invalid input for " + name + ". Check its input schema.");
    }
    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      provider: this.context.name, toolName: name, callId, caller, ownerUserId,
      runId: request.runId, sessionId: request.sessionId, idempotencyKey: request.idempotencyKey,
      status: "running", startedAt: now, updatedAt: now,
      input: { ...input, ...(input.env && { env: "[redacted]" }), ...(input.data && { data: "[redacted]" }) },
    };
    const inserted = this.db.query("INSERT OR IGNORE INTO calls(id,caller,record,host_pid,host_identity) VALUES(?,?,?,?,?)")
      .run(callId, caller, JSON.stringify(record), process.pid, SELF_IDENTITY);
    if (!inserted.changes) return invalid("Call ID already used. Choose a new call ID.");
    const controller = new AbortController();
    const done = Promise.withResolvers<void>();
    this.active.set(callId, { caller, controller, done: done.promise });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs) timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
    try {
      const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
      let result: ToolResult;
      try {
        result = await this.jobs.execute(name as ToolName, input, caller, { ...request, ownerUserId }, signal);
      } catch (error) {
        if (signal.aborted) {
          result = controller.signal.reason === "timeout"
            ? failure("TOOL_TIMEOUT", "Shell call timed out.", true)
            : failure("TOOL_ABORTED", "Shell call cancelled.", true);
        } else {
          result = failure("TOOL_EXECUTION_ERROR", error instanceof Error ? error.message : "Shell job failed.");
        }
      }
      record.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
      record.errorCode = result.errorCode;
      record.updatedAt = record.finishedAt = new Date().toISOString();
      record.result = result;
      this.db.query("UPDATE calls SET record=?, finished=? WHERE id=?").run(JSON.stringify(record), Date.now(), callId);
      return result;
    } finally {
      clearTimeout(timer);
      this.active.delete(callId);
      done.resolve();
    }
  }

  readonly scope: ToolsScopeProvider = {
    listTools: (_call, filter) => specs(this.config()).filter(spec =>
      (!filter?.prefix || spec.name.startsWith(filter.prefix)) &&
      (!filter?.names || filter.names.includes(spec.name)) &&
      (!filter?.tags || filter.tags.every(tag => spec.tags?.includes(tag)))),
    getTool: (_call, name) => specFor(name, this.config),
    invokeTool: (call, request) => this.invoke(call.caller, request),
    cancelToolRun: (call, id) => {
      const active = this.active.get(id);
      if (!active || (call.caller !== active.caller && !this.allowed(call.caller, "manage"))) return false;
      active.controller.abort();
      return true;
    },
    getToolRun: (call, id) => {
      const row = this.db.query("SELECT caller,record FROM calls WHERE id=?").get(id) as { caller: string; record: string } | null;
      if (!row || (row.caller !== call.caller && !this.allowed(call.caller, "read"))) return null;
      return JSON.parse(row.record) as ToolRunRecord;
    },
    listToolRuns: (call, filter) => {
      const all = this.allowed(call.caller, "read");
      const rows = this.db.query(`
        SELECT record FROM calls WHERE (? OR caller=?)
          AND (? IS NULL OR json_extract(record,'$.sessionId')=?)
          AND (? IS NULL OR json_extract(record,'$.runId')=?)
          AND (? IS NULL OR json_extract(record,'$.toolName')=?)
          AND (? IS NULL OR json_extract(record,'$.status')=?)
        ORDER BY rowid DESC LIMIT ?
      `).all(+all, call.caller, filter?.sessionId ?? null, filter?.sessionId ?? null, filter?.runId ?? null, filter?.runId ?? null,
        filter?.toolName ?? null, filter?.toolName ?? null, filter?.status ?? null, filter?.status ?? null,
        Math.min(1000, Math.max(0, filter?.limit ?? 100))) as { record: string }[];
      return rows.map(row => JSON.parse(row.record) as ToolRunRecord);
    },
  };
}
