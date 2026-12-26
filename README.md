# @windline/shell

Windline Shell provides `tools@1`. It runs commands locally, over SSH, or through an executable and argument template. A command that finishes within 15 seconds returns its output and exit status directly. A longer command returns a job ID and its output so far. By default when the job ends, Agent interrupts the originating session or starts a turn if it is idle.

## Install

From this checkout with a sibling Core checkout, install the plugin in your Windline home.

```sh
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Use a Windline Agent build with background completion support for automatic wakeups. Any client of `tools@1` can poll jobs. Disable the corresponding harness built-ins if you want all commands to use Windline Shell.

**Install only in a trusted environment.** The plugin adds no command permission nodes. Agent's normal tool approvals still apply. A plugin with direct access to the tools scope can execute commands under the configured account. Local commands inherit the host process environment. A working directory does not constrain filesystem or network access. Shell commands, input and output may be retained in transcripts or logs. Avoid passing secrets in command text or tool arguments.

## Guided setup

Run `windline plugin shell setup` in a terminal, or choose **setup** from `windline plugin shell`. Choose a configured target by name, set how long a call waits before returning a background job ID, and decide whether completion wakes the Agent session. Review the preview and confirm to save. Use `windline plugin shell setup --help` for usage.

Core applies these defaults to future calls. Run `windline config validate` to check the saved file. Agent and tool-call overrides still take precedence where supported.

## Execution targets

The default configuration has one target named `local`. A configured target map replaces that list. Include only the targets that should be available to the model. An unknown default target fails startup. If omitted, the default is `local` when present, then the alphabetically first target.

```toml
[windline-shell]
defaultTarget = "local"
yieldMs = 15000
notifyOnCompletion = true
timeoutMs = 0
pty = false
maxOutputBytes = 32768
logRetentionDays = 14

[windline-shell.env]
LANG = "C"
# API_TOKEN = "secret:ID:secret-provider"

[windline-shell.targets.local]
type = "local"
shell = "/bin/bash"

[windline-shell.targets.builder]
type = "ssh"
host = "builder"
cwd = "/work"

[windline-shell.targets.box]
type = "command"
argv = ["docker", "exec", "-i", "-w", "{cwd}", "devbox", "sh", "-c", "{command}"]
cwd = "/workspace"
```

- **Local** uses Bash on Unix or PowerShell Core on Windows by default. Each invocation gets a new shell. The plugin remembers the last local working directory per session, workspace and target when the shell writes its exit marker. Variables and aliases do not carry over.
- **SSH** uses the host's `ssh` client and configuration. You can also set `port` and `identityFile`. Set up authentication and host verification before running unattended commands. A PTY request adds `-tt`. The remote shell must accept POSIX syntax for directory and environment setup.
- **Command** launches an argv array directly. Include exactly one `{command}` and optionally `{cwd}`. Each substitution stays inside its original argument. In the example, the shell inside the existing container evaluates the command. Use `-it` for a Docker target intended for PTY calls. A requested directory without a `{cwd}` placeholder and any environment overrides use a POSIX shell preamble.

Edit target definitions in the `[windline-shell.targets]` section of `config.toml`. Targets are operator-managed because they choose where commands run and may contain executable arguments. A config client can choose a default from the configured target names, but cannot add or change target definitions. Core validates the target map and the default target together before committing a config change or reloading the file. Target changes take effect for future calls after they are committed.

Every target has an optional **Default working directory** (`cwd`). A local target resolves relative defaults from the workspace. Later calls use the remembered directory until the session, workspace or target changes. A call can supply its own `cwd`. On SSH and Command targets the default applies to every call without a `cwd`.

Set local environment defaults in the `[windline-shell.env]` section of `config.toml`. The local shell inherits the host environment, then applies these defaults and finally the call's own `env`. SSH and Command targets receive only explicit per-call overrides. Up to 64 names are supported, with 4,096 characters per value and 48 KiB total. Use `secret:<id>` or `secret:<id>:<provider>` for credentials stored through `secret@1`; an unqualified ID requires exactly one active secret provider. Shell resolves references only when starting a local command. Grant Shell `secret.plugin.windline-shell.read` to the secret's scope. Literal strings remain plaintext in `config.toml`, so use secret references for credentials. Environment values and secret references are not returned by the config API or included in tool descriptions and domain events.

Runtime defaults such as yield time, timeout, output limit, pseudo-terminal use and completion notifications are available through Core's plugin config API. They apply to future calls after Save. The required config permissions are `config.plugins.windline-shell.read` and `config.plugins.windline-shell.write`. Treat write access as permission to change command execution behavior. Any local command can read configured environment values and print them into logs or transcripts.

`yieldMs` and `notifyOnCompletion` also support scoped config contexts through `context.config.run(...)`. Their values apply to new tool calls inside that run and do not change `config.toml`.

## Model tools

| Tool | Input |
| --- | --- |
| `shell` | `command`, optional `target`, `cwd`, `env`, `yieldMs`, `timeoutMs`, `pty`, `stdin`, `cols`, `rows` |
| `process_list` | Optional `limit` for recent jobs |
| `process_poll` | `jobId`, optional `waitMs` for new output and status |
| `process_log` | `jobId`, optional byte `offset` and `limit` for a log page |
| `process_write` | `jobId`, `data` and/or `eof` |
| `process_kill` | `jobId` to stop the local process tree |

Only `shell` is eager. Use `tool_search` or call a known tool through `tool_call`, for example `{"name":"windline-shell/process_poll","arguments":{"jobId":"…","waitMs":500}}`. Process tools operate on jobs in the calling plugin's session for the same owner, even after a project move. Existing processes keep their original working directories.

Set `yieldMs` to zero to return immediately after launch. The independent `timeoutMs` controls the command's lifetime, with zero meaning unlimited. A caller can also cancel an in-flight invocation. After it yields, use `process_kill` to stop the job. Stopping an SSH or container client cannot guarantee that every remote process stops.

Request `pty: true` for interactive terminal programs on Linux and macOS. Use `stdin: true` for a writable pipe without a terminal. Include a newline to submit a line. `process_poll` advances the output cursor. Use `process_log` to retrieve omitted bytes without moving that cursor.

## Jobs and notifications

Each job runs under a separate Bun supervisor. Linux uses an independent systemd user scope when available. Other hosts use a detached process, which can survive a plugin restart but can be terminated by a service manager that stops the entire process group. The plugin stores job and call records in SQLite and combined stdout and stderr in the job directory. Finished logs expire after 14 days by default. The output limit bounds individual responses, so plan disk space for the full log.

Set `notifyOnCompletion = false` to poll new jobs manually. This choice is recorded when a command starts. A muted job returns `jobId` and includes its ID in the text result. It remains available through the process tools after a restart.

With notifications on, a yielded call returns `backgroundJobId`. On exit the plugin emits `tools@1:ToolJobFinished` with the ID, status and exit code. Agent matches that ID to the original provider and session. The internal notification carries no command text or output. The model can retrieve output with the process tools. If Windline is stopped, delivery waits until the supervisor's exit record is reconciled on a subsequent start.

Stopping a running job with `process_kill` suppresses its completion notification. The job remains available to poll and inspect. Jobs that exit on their own, fail or time out still notify Agent.

## Development

Install the sibling Core and Agent dependencies and build Core's SDK. Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`. The integration test loads Core, Agent and Shell in a temporary home with simulated inference.
