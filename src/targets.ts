import { join, resolve } from "node:path";
import type { Launch, Target } from "./types";

type LaunchInput = {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  pty: boolean;
  stdin: boolean;
  cols?: number;
  rows?: number;
  timeoutMs: number;
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Check a value read from runtime configuration before using it as a Target.
 * Command targets need exactly one {command} placeholder so command text is
 * always carried as one argv value rather than evaluated by a local shell.
 */
export function validateTarget(target: unknown): target is Target {
  if (typeof target !== "object" || target === null || Array.isArray(target)) {
    return false;
  }

  const value = target as Record<string, unknown>;
  if (Object.values(value).some(field => typeof field === "string" && field.includes("\0"))) return false;
  const keys = (...allowed: string[]) => Object.keys(value).every(key => key === "type" || allowed.includes(key));
  switch (value.type) {
    case "local":
      return keys("shell", "cwd") &&
        (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length > 0)) &&
        (value.shell === undefined || (typeof value.shell === "string" && value.shell.length > 0));
    case "ssh":
      return (
        keys("host", "port", "identityFile", "cwd") &&
        typeof value.host === "string" &&
        value.host.length > 0 &&
        !value.host.startsWith("-") &&
        (value.port === undefined ||
          (Number.isInteger(value.port) && (value.port as number) >= 1 && (value.port as number) <= 65535)) &&
        (value.identityFile === undefined ||
          (typeof value.identityFile === "string" && value.identityFile.length > 0)) &&
        (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length > 0))
      );
    case "command": {
      if (
        !keys("argv", "cwd") ||
        !Array.isArray(value.argv) ||
        value.argv.length === 0 ||
        typeof value.argv[0] !== "string" ||
        value.argv[0].length === 0 ||
        !value.argv.every((part) => typeof part === "string" && !part.includes("\0")) ||
        (value.cwd !== undefined && (typeof value.cwd !== "string" || value.cwd.length === 0))
      ) {
        return false;
      }
      const occurrences = (value.argv as string[]).reduce(
        (count, part) => count + part.split("{command}").length - 1,
        0,
      );
      return occurrences === 1;
    }
    default:
      return false;
  }
}

/**
 * Build a process launch for a configured target.
 *
 * Command target templates substitute {command} and {cwd} inside argv values;
 * substitutions stay single argv values and are never evaluated by a local
 * shell. If a command target needs cwd or env setup and has no {cwd} template
 * placeholder, that setup is prepended as POSIX shell syntax to the
 * {command} value. Such a template must therefore send that value to a POSIX
 * shell (for example, `docker exec box sh -lc {command}`).
 */
export function buildLaunch(
  target: Target,
  input: LaunchInput,
  workspaceDir: string | undefined,
  previousCwd: string | undefined,
  dir: string,
): Launch {
  const common = {
    pty: input.pty,
    stdin: input.stdin,
    timeoutMs: input.timeoutMs,
    ...(input.cols === undefined ? {} : { cols: input.cols }),
    ...(input.rows === undefined ? {} : { rows: input.rows }),
  };

  switch (target.type) {
    case "local": {
      const shell = target.shell ?? (process.platform === "win32" ? "pwsh" : "bash");
      const initial = resolve(workspaceDir ?? process.cwd(), target.cwd ?? ".");
      const cwd = resolve(previousCwd ?? initial, input.cwd ?? ".");
      const script = isPowerShell(shell)
        ? powerShellScript(input.command, join(dir, "cwd"))
        : posixLocalScript(input.command, join(dir, "cwd"));
      const argv = isPowerShell(shell)
        ? [shell, "-NoLogo", "-NoProfile", "-Command", script]
        : [shell, "-c", script];

      return {
        ...common,
        argv,
        cwd,
        ...(input.env === undefined ? {} : { env: input.env }),
      };
    }
    case "ssh": {
      const remoteCwd = input.cwd ?? target.cwd;
      const remoteCommand = withPosixEnvironment(input.command, remoteCwd, input.env);
      const argv = ["ssh"];
      if (target.port !== undefined) argv.push("-p", String(target.port));
      if (target.identityFile !== undefined) argv.push("-i", target.identityFile);
      if (input.pty) argv.push("-tt");
      argv.push(target.host, remoteCommand);

      return { ...common, argv };
    }
    case "command": {
      const targetCwd = input.cwd ?? target.cwd;
      const hasCwdPlaceholder = target.argv.some((part) => part.includes("{cwd}"));
      const command = withPosixEnvironment(
        input.command,
        hasCwdPlaceholder ? undefined : targetCwd,
        input.env,
      );
      const argv = target.argv.map((part) =>
        part.replace(/\{(command|cwd)\}/g, (_, key) => key === "command" ? command : targetCwd ?? workspaceDir ?? ""),
      );

      // This is the cwd for the local launcher process (such as docker), not
      // the cwd inside the target. Target cwd is passed through {cwd} or the
      // command's POSIX shell preamble above.
      return {
        ...common,
        argv,
        ...(workspaceDir === undefined ? {} : { cwd: workspaceDir }),
      };
    }
  }
}

function posixLocalScript(command: string, cwdFile: string): string {
  return [
    `__windline_cwd_file=${quotePosix(cwdFile)}`,
    "__windline_save_cwd() {",
    "  __windline_status=$?",
    "  trap - EXIT",
    '  printf \'%s\\n\' "$PWD" > "$__windline_cwd_file" 2>/dev/null || :',
    '  exit "$__windline_status"',
    "}",
    "trap __windline_save_cwd EXIT",
    command,
  ].join("\n");
}

function powerShellScript(command: string, cwdFile: string): string {
  const pathLiteral = quotePowerShell(cwdFile);
  return `try {\n${command}\n} finally {\n  try { [System.IO.File]::WriteAllText(${pathLiteral}, (Get-Location).Path + [Environment]::NewLine) } catch {}\n}`;
}

function isPowerShell(shell: string): boolean {
  const basename = shell.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  return basename === "pwsh" || basename === "pwsh.exe" || basename === "powershell" || basename === "powershell.exe";
}

function withPosixEnvironment(
  command: string,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
): string {
  const preamble: string[] = [];
  if (cwd !== undefined) preamble.push(`cd ${quotePosix(cwd)}`);
  if (env !== undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      preamble.push(`export ${key}=${quotePosix(value)}`);
    }
  }
  return preamble.length === 0 ? command : `${preamble.join(" && ")} || exit $?\n${command}`;
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
