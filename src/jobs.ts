import { Database } from "bun:sqlite";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PluginContext, ToolInvocationRequest, ToolResult } from "@windline/sdk";
import type { Input, ToolName } from "./catalog.js";
import { resolveEnvironment } from "./config.js";
import { createDirWake } from "./job-files.js";
import { readOutput } from "./output.js";
import { jobExit, killJob, startJob, writeJob } from "./runner.js";
import { buildLaunch } from "./targets.js";
import type { Exit, ShellConfig } from "./types.js";

const ACTIVE_RECONCILE_MS = 250;
const IDLE_RECONCILE_MS = 1000;
const WAIT_FALLBACK_MS = 250;

type Row = {
  id: string; scope: string; target: string; started: number; cursor: number;
  background: number; notified: number; exit: string | null; killed: number; interactive: number;
};
type Result = ToolResult & { backgroundJobId?: string; stoppedBackgroundJobId?: string; jobId?: string };
const text = (value: string): Result => ({ content: [{ type: "text", text: value }] });
export function invalid(message: string): Result {
  return { ...text(message), isError: true, errorCode: "TOOL_INVALID_INPUT" };
}
function status(job: Row, exit: Exit | null) {
  return !exit ? "running" : job.killed ? "killed" : exit.timedOut ? "timed_out" : exit.error ? "lost" : "exited";
}
function summary(job: Row, exit: Exit | null) {
  return `job ${job.id} · ${job.target} · ${status(job, exit)}` +
    (exit?.code != null ? ` · exit ${exit.code}` : "") +
    (exit?.signal ? ` · ${exit.signal}` : "") +
    ` · ${Math.max(0, (exit?.finishedAt ?? Date.now()) - job.started)}ms`;
}

export class Jobs {
  private readonly root: string;
  private readonly bgWatchers = new Map<string, FSWatcher>();
  private timer?: ReturnType<typeof setTimeout>;
  private checking?: Promise<void>;
  private recheckNeeded = false;
  private stopped = false;
  private nextCleanup = 0;

  constructor(private readonly context: PluginContext, private readonly db: Database, private readonly config: () => ShellConfig) {
    this.root = join(context.dataDir, "jobs");
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, started INTEGER NOT NULL,
        interactive INTEGER NOT NULL, cursor INTEGER DEFAULT 0, killed INTEGER DEFAULT 0,
        background INTEGER DEFAULT 0, notified INTEGER DEFAULT 0, notify_after INTEGER DEFAULT 0, exit TEXT, cwd TEXT
      );
      CREATE INDEX IF NOT EXISTS job_history ON jobs(scope,target,started);
      CREATE INDEX IF NOT EXISTS pending_jobs ON jobs(background,notified);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(json_extract(scope, '$[0]', '$[1]', '$[2]'), started);
      CREATE INDEX IF NOT EXISTS jobs_finished_at ON jobs(json_extract(exit,'$.finishedAt'));
    `);
    this.scheduleNext(ACTIVE_RECONCILE_MS);
  }

  private scheduleNext(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.triggerCheck();
    }, ms);
    this.timer.unref();
  }

  private triggerCheck() {
    if (this.stopped) return;
    if (this.checking) {
      this.recheckNeeded = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    let hasPending = false;
    this.checking = this.check()
      .then((pending) => { hasPending = pending; })
      .catch(() => {
        hasPending = true;
        if (!this.stopped) this.context.log("Shell job reconciliation failed. Will retry.");
      })
      .finally(() => {
        this.checking = undefined;
        if (this.stopped) return;
        if (this.recheckNeeded) {
          this.recheckNeeded = false;
          this.triggerCheck();
        } else {
          this.scheduleNext(hasPending ? ACTIVE_RECONCILE_MS : IDLE_RECONCILE_MS);
        }
      });
  }

  private watchBackgroundJob(id: string) {
    if (this.stopped || this.bgWatchers.has(id)) return;
    try {
      const watcher = watch(join(this.root, id), { persistent: false }, () => this.triggerCheck());
      watcher.on("error", () => {
        this.unwatchBackgroundJob(id);
        this.triggerCheck();
      });
      this.bgWatchers.set(id, watcher);
    } catch {
      // Fallback timer handles reconciliation if watch fails.
    }
  }

  private unwatchBackgroundJob(id: string) {
    const watcher = this.bgWatchers.get(id);
    if (!watcher) return;
    this.bgWatchers.delete(id);
    try {
      watcher.close();
    } catch {
      // Ignore close errors.
    }
  }

  async close() {
    this.stopped = true;
    this.recheckNeeded = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const watcher of this.bgWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.bgWatchers.clear();
    await this.checking;
  }

  private async refresh(job: Row): Promise<Exit | null> {
    if (job.exit) return JSON.parse(job.exit);
    const dir = join(this.root, job.id);
    const exit = await jobExit(dir);
    if (exit) {
      const cwd = await readFile(join(dir, "cwd"), "utf8").catch(() => "");
      job.exit = JSON.stringify(exit);
      this.db.query("UPDATE jobs SET exit=?, cwd=? WHERE id=? AND exit IS NULL")
        .run(job.exit, cwd.replace(/[\r\n]+$/, "") || null, job.id);
    }
    return exit;
  }

  private async check(): Promise<boolean> {
    const rows = this.db.query("SELECT * FROM jobs WHERE background=1 AND (notified=0 OR exit IS NULL)").all() as Row[];
    const runningIds = new Set<string>();
    let hasPending = false;
    for (const job of rows) {
      if (this.stopped) return false;
      const exit = await this.refresh(job);
      if (!exit) {
        runningIds.add(job.id);
        this.watchBackgroundJob(job.id);
        hasPending = true;
        continue;
      }
      this.unwatchBackgroundJob(job.id);
      if (job.notified || this.stopped) continue;
      if (!this.context.scopes.providers("agent@1").length) {
        hasPending = true;
        continue;
      }
      // One process claims delivery at a time, even if a CLI and daemon share the database.
      const claimed = this.db.query("UPDATE jobs SET notify_after=? WHERE id=? AND notified=0 AND notify_after<=?")
        .run(Date.now() + 30000, job.id, Date.now());
      if (!claimed.changes) {
        hasPending = true;
        continue;
      }
      const result = await this.context.emit("tools@1", "ToolJobFinished", {
        jobId: job.id, status: status(job, exit), exitCode: exit.code,
      }, undefined, { editableFields: [] });
      if (!result.errors.length || result.cancelled) this.db.query("UPDATE jobs SET notified=1 WHERE id=?").run(job.id);
      else hasPending = true;
    }
    for (const id of [...this.bgWatchers.keys()]) {
      if (!runningIds.has(id)) this.unwatchBackgroundJob(id);
    }
    if (Date.now() < this.nextCleanup) return hasPending;
    this.nextCleanup = Date.now() + 3600000;
    const before = Date.now() - this.config().logRetentionDays * 86400000;
    const expired = this.db.query("SELECT id FROM jobs WHERE json_extract(exit,'$.finishedAt') < ?").all(before) as { id: string }[];
    for (const { id } of expired) {
      if (this.stopped) return false;
      this.unwatchBackgroundJob(id);
      await rm(join(this.root, id), { recursive: true, force: true });
      this.db.query("DELETE FROM jobs WHERE id=?").run(id);
    }
    this.db.query("DELETE FROM calls WHERE finished < ?").run(before);
    return hasPending;
  }

  private async wait(job: Row, waitMs: number, signal: AbortSignal): Promise<Exit | null> {
    const until = Date.now() + waitMs;
    signal.throwIfAborted();
    const initial = await this.refresh(job);
    if (initial || until - Date.now() <= 0) return initial;
    const waiter = createDirWake(join(this.root, job.id));
    try {
      while (true) {
        signal.throwIfAborted();
        waiter.clear();
        const exit = await this.refresh(job);
        const remaining = until - Date.now();
        if (exit || remaining <= 0) return exit;
        await waiter.wait(Math.min(WAIT_FALLBACK_MS, remaining), signal);
      }
    } finally {
      waiter.close();
    }
  }

  private async report(job: Row, exit: Exit | null, limit: number): Promise<Result> {
    const log = await readOutput(join(this.root, job.id), job.cursor, limit);
    this.db.query("UPDATE jobs SET cursor=max(cursor,?) WHERE id=?").run(log.nextOffset, job.id);
    const detail = exit?.error ?? (exit ? "" :
      "Use process_poll to wait, process_log to read output, process_kill to stop" +
      (job.interactive ? " or process_write to send input." : "."));
    const result = text([log.output, `[${summary(job, exit)}]`, detail].filter(Boolean).join("\n"));
    if (exit && (exit.code !== 0 || exit.timedOut || exit.error)) {
      result.isError = true;
      result.errorCode = exit.timedOut ? "TOOL_TIMEOUT" : "TOOL_EXECUTION_ERROR";
    }
    return result;
  }

  async execute(name: ToolName, input: Input, caller: string, req: ToolInvocationRequest, signal: AbortSignal): Promise<Result> {
    const config = this.config();
    const scope = JSON.stringify([caller, req.ownerUserId, req.sessionId, req.projectId, req.workspaceDir]);
    signal.throwIfAborted();
    if (name === "shell") {
      const target = input.target ?? config.defaultTarget;
      if (!Object.hasOwn(config.targets, target)) return invalid("Unknown execution target.");
      const previous = this.db.query("SELECT cwd FROM jobs WHERE scope=? AND target=? AND cwd IS NOT NULL ORDER BY started DESC, rowid DESC LIMIT 1")
        .get(scope, target) as { cwd: string } | null;
      const id = crypto.randomUUID();
      const dir = join(this.root, id);
      const pty = input.pty ?? config.pty;
      const stdin = pty || !!input.stdin;
      const envOverrides = input.env ?? {};
      const envDefaults = Object.fromEntries(Object.entries(config.env).filter(([name]) => !Object.hasOwn(envOverrides, name)));
      const localEnv = config.targets[target].type === "local"
        ? { ...await resolveEnvironment(this.context, envDefaults), ...envOverrides }
        : undefined;
      const launch = buildLaunch(config.targets[target], {
        ...input, pty, stdin, timeoutMs: input.timeoutMs ?? config.timeoutMs,
        // SSH and command templates embed env in argv. Keep saved values local.
        ...(localEnv === undefined ? {} : { env: localEnv }),
      }, req.workspaceDir, previous?.cwd, dir);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const started = Date.now();
      try {
        signal.throwIfAborted();
        await startJob(dir, launch);
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      this.db.query("INSERT INTO jobs(id,scope,target,started,interactive) VALUES(?,?,?,?,?)").run(id, scope, target, started, +stdin);
      const job: Row = {
        id, scope, target, started, cursor: 0, background: 0, notified: 0, exit: null, killed: 0, interactive: +stdin,
      };
      try {
        const exit = await this.wait(job, Math.max(0, (input.yieldMs ?? config.yieldMs) - (Date.now() - started)), signal);
        const result = await this.report(job, exit, config.maxOutputBytes);
        signal.throwIfAborted();
        if (!exit) {
          const notify = config.notifyOnCompletion;
          this.db.query("UPDATE jobs SET background=1, notified=? WHERE id=?").run(notify && req.sessionId ? 0 : 1, id);
          this.watchBackgroundJob(id);
          this.triggerCheck();
          // Agent registers backgroundJobId until it receives ToolJobFinished.
          // Muted jobs remain pollable without leaving a pending registration.
          if (notify) result.backgroundJobId = id;
          else result.jobId = id;
        }
        return result;
      } catch (error) {
        await killJob(dir).catch(() => {});
        await this.refresh(job).catch(() => {});
        throw error;
      }
    }
    // Keep cwd history per target and workspace, but let a moved session manage
    // its existing processes. Old rows already store this tuple in scope.
    const match = req.sessionId
      ? "json_extract(scope, '$[0]', '$[1]', '$[2]') = json_extract(?, '$[0]', '$[1]', '$[2]')"
      : "scope=?";
    if (name === "process_list") {
      const rows = this.db.query(`SELECT * FROM jobs WHERE ${match} ORDER BY started DESC, rowid DESC LIMIT ?`)
        .all(scope, input.limit ?? 30) as Row[];
      const lines = await Promise.all(rows.map(async job => summary(job, await this.refresh(job))));
      return text(lines.join("\n") || "No shell jobs.");
    }
    const job = this.db.query(`SELECT * FROM jobs WHERE id=? AND ${match}`).get(input.jobId, scope) as Row | null;
    if (!job) return invalid("Unknown job in this session.");
    const dir = join(this.root, job.id);
    if (name === "process_log") {
      const log = await readOutput(dir, input.offset ?? 0, Math.min(input.limit ?? config.maxOutputBytes, config.maxOutputBytes), true);
      return text(`${log.output}\n[nextOffset=${log.nextOffset} size=${log.size}]`);
    }
    if (name === "process_poll") {
      const exit = await this.wait(job, input.waitMs ?? config.yieldMs, signal);
      return this.report(job, exit, config.maxOutputBytes);
    }
    if (await this.refresh(job)) return invalid("Job already finished.");
    signal.throwIfAborted();
    if (name === "process_write") {
      if (!job.interactive) return invalid("Start with stdin or pty enabled to send input.");
      if (!input.data && !input.eof) return invalid("Provide data or eof.");
      await writeJob(dir, input.data ?? "", !!input.eof);
      return text(`Input sent to job ${job.id}.`);
    }
    let requested = false;
    await killJob(dir, () => {
      // Mute delivery as soon as the stop is requested, before waiting for exit.
      requested = this.db.query("UPDATE jobs SET killed=1, notified=1 WHERE id=? AND exit IS NULL").run(job.id).changes > 0;
    });
    this.unwatchBackgroundJob(job.id);
    if (!requested) return invalid("Job already finished.");
    return { ...text(`Stop requested for job ${job.id}.`), stoppedBackgroundJobId: job.id };
  }
}
