export type Target =
  | { type: "local"; shell?: string; cwd?: string }
  | { type: "ssh"; host: string; port?: number; identityFile?: string; cwd?: string }
  | { type: "command"; argv: string[]; cwd?: string };
export interface ShellConfig {
  targets: Record<string, Target>;
  defaultTarget: string;
  env: Record<string, string>;
  notifyOnCompletion: boolean;
  yieldMs: number;
  timeoutMs: number;
  maxOutputBytes: number;
  logRetentionDays: number;
  pty: boolean;
}
export interface Launch {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  pty: boolean;
  cols?: number;
  rows?: number;
  timeoutMs: number;
  stdin: boolean;
}
export interface Exit {
  code: number | null;
  signal?: string;
  timedOut?: boolean;
  error?: string;
  finishedAt: number;
}
