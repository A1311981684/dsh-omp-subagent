# dsh-omp-subagent

<p align="center"><img src="icon.svg" width="96" height="96" alt="dsh-omp-subagent icon"></p>

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) bundle that turns the local OMP
(oh-my-pi CLI, command `omp`) coding agent into an **out-of-process subagent** with an
inspectable child session. DSH's model calls the `omp` tool, gets OMP's final answer back,
and can afterwards open the run as a real, read-only DSH child session: the task text, OMP's
reasoning and replies with token usage, tool calls and results, and how the run ended.

## Why use this plugin

- Keep DSH as your main workspace and hand coding work to OMP without switching terminals or
  copying prompts; `dsh-pi-subagent` and `dsh-codex-subagent` offer the same pattern for other
  backends and can coexist with this plugin.
- Every delegation is a real DSH child session, so you can see what OMP read, changed, and ran,
  and pass the returned session id back to continue the same OMP session.
- Defaults are conservative: OMP's agent state is isolated, only `danger-full-access` parents
  may start it, project `.omp` configuration is not loaded, project `AGENTS.md`/`CLAUDE.md`
  are not injected unless `projectInstructions: true` is set, and OAuth logins are not copied.

## Relationship to the Pi and Codex plugins

`dsh-omp-subagent` is derived from `dsh-pi-subagent` v0.3.0 (MIT, same author). The Pi and
Codex plugins wrap their respective CLIs; this plugin targets OMP and keeps the same DSH 0.4
session lifecycle and projection model, while changing the backend contract:

| Plugin | Backend | Tool | Notes |
| --- | --- | --- | --- |
| `dsh-pi-subagent` | Pi (`pi-dev`) | `pi` | Pi-specific wrapper and project trust behavior. |
| `dsh-codex-subagent` | Codex CLI | Codex subagent backend | Codex-specific wrapper and access policy. |
| `dsh-omp-subagent` | OMP (`omp-dev`) | `omp` | OMP has no OS sandbox; only a `danger-full-access` parent may start it. |

## Screenshots

![Plugin installed](docs/screenshots/01-plugin-installed.png)

![Child session](docs/screenshots/02-child-session.png)

![Continued child session](docs/screenshots/03-child-session-continued.png)

The screenshots come from an isolated demo profile and a throwaway `/tmp` project. They show the
plugin page and the read-only child session's trace view; the sidebar, local source path, and
other profile data were cropped out.

## Host access warning

**OMP inherits the host user's filesystem and process permissions and has no OS sandbox.**
Its working directory (`cwd`) is not a write boundary: an OMP run can read and modify
anything the DSH user can, and can start host processes. For that reason this plugin refuses
to start OMP unless the calling parent session is in `danger-full-access` mode. Parent
sessions in `workspace-write` or `read-only` are refused, and there is no bypass setting.
The check runs before every delegation, including every continuation (`session`).

The default `--approval-mode` is `yolo`, because unattended coding needs OMP to run edits and
shell commands without waiting for a prompt. `yolo` does not add an OS sandbox. `write`
approval blocks bash commands; `always-ask` and `always-ask-cached` can wait for input during
an unattended run.

## What it does

The plugin registers one `omp` tool and spawns one `omp-dev` wrapper process per call. The
wrapper owns the OMP run environment; the plugin owns the DSH session and process lifecycle:

1. **Run the delegation** — validate arguments, check parent access and child-session
   ownership, write the brief to a per-run scratch directory, spawn `omp-dev` in its own
   process group, parse its stdout as NDJSON while it runs, and return OMP's final answer.
2. **Project the run live** — create a real DSH child session (`sessionData.create` +
   `sessions.prepare` + `data.flush` + `enter`/`announce`) and append its opening events plus
   the parent's `subagent/catalog` row before spawning OMP. Each OMP record is projected as it
   arrives: one `step/start`…`step/end` per OMP turn, `assistant/message` with
   reasoning/text/tool-call blocks, `tool/call` + `tool/result`, and a final `turn/end`.

Projection is best-effort. If a DSH service is missing or an append is rejected, the plugin
warns and still returns OMP's answer. The plugin imports no `@deepseek-ai/*` package and has
no runtime npm dependencies; it uses only `node:` built-ins.

## Requirements

- **DSH** `>=0.4.0-rc.1 <0.5.0-0`.
- **Node.js** `^22.19.0 || >=24.0.0`.
- **OMP CLI** installed locally and runnable as `omp` (check `omp --version`). The plugin does
  not pin an OMP minor version; OMP's JSON event format can change upstream.
- A parent session in **`danger-full-access`** mode. The default `workspace-write` session is
  refused with a message explaining how to switch.

## Install

This package is a DSH bundle: `package.json` declares
`dsh.bundle.patch = ./cordis.patch.yml`, so installing the package mounts the plugin and
registers the `omp` tool.

```bash
# from npm
dsh plugin --profile web add dsh-omp-subagent

# from GitHub
dsh plugin --profile web add git+https://github.com/A1311981684/dsh-omp-subagent.git

# from a local checkout
dsh plugin --profile web add file:/path/to/dsh-omp-subagent
```

You can also add it to the profile manifest `~/.dsh/profiles/<name>/package.json`:

```json
{
  "dependencies": {
    "dsh-omp-subagent": "git+https://github.com/A1311981684/dsh-omp-subagent.git"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-omp-subagent"]
    }
  }
}
```

After installing, restart DSH (or let HMR reload). The model gains the `omp` tool.

The plugin's default `command` is the bundled `bin/omp-dev` inside the package, so no host
setup is required. The package also declares an `omp-dev` bin entry; a user who wants the
wrapper on the command line can install it globally or create a symlink such as
`~/.dsh/bin/omp-dev` pointing at the package's `bin/omp-dev`. That symlink is optional and
the plugin does not depend on it. To use a different wrapper, set `command` in the profile's
`cordis.patch.yml`:

```yaml
- insert:
    - id: subagent-omp
      name: dsh-omp-subagent
      config:
        # command: /absolute/path/to/omp-dev
        # approvalMode: yolo
        # isolate: true
        # projectInstructions: false
        # projection: true
```

## How OMP runs

### Isolation and credentials

By default (`isolate: true`), every run gets a throwaway agent directory inside a private
scratch directory:

- The scratch directory is created with mode `700`. `PI_CODING_AGENT_DIR` points at its
  `agent` directory (also mode `700`) for the OMP child process.
- Only `config.yml` and `models.yml` are copied from the source agent directory when they
  exist. The source `APPEND_SYSTEM.md`, `agent.db`, stored sessions, history, caches, plugin
  directories, and skill directories are not copied.
- API-key credentials are exported from the source agent directory with `omp auth export`,
  filtered by a Node process to keep only entries whose `credential.type === "api_key"` and
  which do not carry a `refresh` field, then piped directly to `omp auth import -` on the
  isolated directory. The JSON is never written to a temporary file by the wrapper and is
  never printed to stdout, stderr, logs, or the delegation record. OAuth entries and entries
  with refresh tokens are deliberately dropped so OMP cannot rotate the user's real login.
- `omp auth import -` stores the selected API keys in the temporary OMP agent store
  (`agent.db`) inside the `700` scratch directory. The plugin removes the whole scratch tree
  after the process group exits on success, error, cancellation, and `SIGKILL` fallback, so the
  temporary credential store does not survive the run. Credentials are never printed.
- The export command's stderr is hidden. If export or import fails, the wrapper prints one
  generic warning line and continues; provider API keys already present in the environment
  still work. If the source only has an OAuth login, isolated mode cannot authenticate: provide
  the provider's API-key environment variable or use `--share-agent`.
- OMP runs with `--untrusted-project`, so project `.omp` configuration, project rules,
  extensions, prompts, and skills are not loaded. By default the wrapper does not read or inject
  `$cwd/AGENTS.md` or `$cwd/CLAUDE.md`. With `projectInstructions: true` (wrapper flag
  `--project-instructions`), it reads only those two files from the current directory (no
  recursion) and injects them after the fixed rules and before the task. Enabling this sends
  repository content into a `yolo` OMP prompt, so use it only for trusted repositories. The
  global `APPEND_SYSTEM.md` is excluded by the isolated agent directory.
- A temporary overlay config disables OMP auto-update and autolearn (`update.auto: false`,
  `autolearn.enabled: false`). The wrapper passes it as the first `--config`; user-supplied
  `--config` files follow it and can override it.
- Before the run, the wrapper captures `OMP_DEV_AGENT_DIR` (falling back to
  `PI_CODING_AGENT_DIR` and then `$HOME/.omp/agent`) and unsets `OMP_PROFILE`,
  `PI_CODING_AGENT_SESSION_DIR`, and `PI_CONFIG_DIR` so profiles or host overrides cannot
  escape the selected environment. Provider API-key variables such as `DEEPSEEK_API_KEY` are
  preserved. OMP profiles are not supported; use `OMP_DEV_AGENT_DIR` to choose the source
  directory.

The wrapper does not change the global `umask`, so OMP writes into the project with the
user's normal file mode. Logs and the delegation record are explicitly set to `600`; the
scratch directory is `700`; the session directory is created or tightened to `700`.
OMP's session files themselves are not guaranteed to be `600` (they may be `664`), so the
`700` session directory is what protects them from other users. Do not set a global umask to
work around that.

`--share-agent` (or `isolate: false`) skips the temporary agent directory and does not set
`PI_CODING_AGENT_DIR`; OMP uses the caller's real agent directory directly. The state directory
still exists only to hold the temporary overlay and is removed by the wrapper's exit trap.
This makes OAuth logins, global prompts, and user settings available, but it also loads the
user's global `APPEND_SYSTEM.md` and permits OMP to update its real state and credential store.
Use it only when that tradeoff is intended.

### `omp-dev` wrapper contract

The plugin launches its configured `command` with this contract:

| Argument | Meaning |
| --- | --- |
| `--brief <file\|->` | Required. Brief file, or `-` to read it from stdin. The wrapper prepends the fixed rules. |
| `--cwd <dir>` | Required. Working directory for the child process. |
| `--model <model>` | Optional. Passed as `omp --model`; otherwise OMP's configured model is used. |
| `--thinking <level>` | Optional. Passed as `omp --thinking`. |
| `--tools <list>` | Built-in tools to allow. Default: `read,bash,edit,write,grep,glob,todo,wait`. |
| `--mode text\|json` | `json` emits OMP's NDJSON stream on stdout and passes `--mode json`; `text` passes no `--mode` at all. |
| `--log <file>` | Tee stdout and stderr separately to one file with mode `600`. Stdout stays clean for NDJSON. |
| `--session-id <id>` | Create a stored OMP session with this id. Mutually exclusive with `--resume`. |
| `--resume <id>` | Resume the stored OMP session with this id. Mutually exclusive with `--session-id`. |
| `--session-dir <dir>` | Session storage directory. Requires `--session-id` or `--resume`; default `$HOME/.dsh/omp-sessions`; kept at mode `700`. |
| `--approval-mode <mode>` | `always-ask`, `always-ask-cached`, `write`, or `yolo` (default `yolo`). |
| `--project-instructions` | Opt-in. Read `$cwd/AGENTS.md` and `$cwd/CLAUDE.md` (current directory only, no recursion) and inject them after the fixed rules and before the task. Off by default; `--untrusted-project` is always passed to OMP. |
| `--share-agent` | Skip the isolated agent directory and use the source agent directory directly. |
| `--config <path>` | Repeatable. OMP config overlay file path; passed to `omp --config` after the wrapper's built-in overlay so it can override it. |
| `--max-time <duration>` | Optional. Passed to `omp --max-time` (for example `5m`); no default limit. Must not start with `-` or contain control characters. |
| `-h`, `--help` | Print usage. The plugin probes this once per projected run for `--mode` support. |

With no session arguments, the wrapper passes `--no-session` to OMP. With `--session-id` it
passes `--session-id <id> --session-dir <dir>`; with `--resume` it passes
`--resume <id> --session-dir <dir>`. A fresh plugin delegation always uses `--session-id`; a
continuation always uses `--resume`. The plugin never uses `--session-id` to continue a
session, because OMP may silently create a new session when given an unknown `--session-id`,
while `--resume` fails clearly when the stored session is missing.

The OMP command is assembled in a fixed order:

```text
omp -p --cwd <cwd> --untrusted-project <session args> --no-tools --tools <list> \
  --no-skills --no-rules --no-extensions --no-lsp \
  --approval-mode <mode> [--mode json] [--model ...] [--thinking ...] [--max-time ...] \
  [--config ...]...
```

The first `--config` above is the wrapper's temporary overlay; user `--config` paths follow.
The wrapper sets `OMP_SKIP_SETUP=1` and `PI_SKIP_VERSION_CHECK=1` and disables OMP auto-update
and autolearn through the overlay.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `OMP_BIN` | `omp` | OMP executable to run. |
| `OMP_DEV_RULES` | `<wrapper real dir>/../rules/OMP-DEV-RULES.md` | Fixed rules prepended to the brief (wrapper symlinks are resolved first). |
| `OMP_DEV_AGENT_DIR` | `${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}` | Source agent directory for config and API-key export. Captured before the child environment is changed. |
| `OMP_DEV_SESSION_DIR` | `$HOME/.dsh/omp-sessions` | Default session directory when `--session-dir` is omitted. |
| `OMP_DEV_RECORD_DIR` | `$HOME/.dsh` | Directory for `omp-delegations.log`. |
| `OMP_DEV_MODEL` | — | Optional default model; empty uses OMP's own configuration. |
| `OMP_DEV_TOOLS` | `read,bash,edit,write,grep,glob,todo,wait` | Default built-in tool list. |
| `OMP_DEV_APPROVAL_MODE` | `yolo` | Default approval mode. |

The wrapper appends one tab-separated line per run that reaches the end of the wrapper to
`${OMP_DEV_RECORD_DIR:-$HOME/.dsh}/omp-delegations.log` (exit code, model, cwd, start/end
times, and the brief's first 60 characters). The record file is mode `600` and contains no
credential material.

## Configuration

All fields are optional; the bundle patch passes none of them. Validation happens at mount
time, so a bad value is a load error rather than a surprise on the first delegation.

| Field | Default | Description and constraints |
| --- | --- | --- |
| `command` | bundled `bin/omp-dev` | Wrapper executable. Must be a non-empty string. Point it at `~/.dsh/bin/omp-dev` or another compatible wrapper if desired. |
| `args` | `[]` | Extra arguments appended after the plugin's arguments. Must be an array of strings. |
| `model` | — | Passed as `--model` when set. Cannot start with `-` or contain control characters. |
| `thinking` | — | Passed as `--thinking` when set. Cannot start with `-` or contain control characters. |
| `maxTime` | — | Optional. Passed as `--max-time` to limit retries and long tasks. Omit for no default timeout. Cannot start with `-` or contain control characters. |
| `tools` | `read,bash,edit,write,grep,glob,todo,wait` | Built-in tool allow-list. Must be a non-empty string without newlines or NUL. |
| `projection` | `true` | `false` skips the DSH child session, the `--help` probe, and `--mode json`; the delegation still runs and is subject to the host-access gate. |
| `approvalMode` | `yolo` | One of `always-ask`, `always-ask-cached`, `write`, `yolo`. Passed as `--approval-mode`. |
| `isolate` | `true` | `false` passes `--share-agent` to the wrapper and uses the source agent directory directly. |
| `projectInstructions` | `false` | `true` passes `--project-instructions` to the wrapper, letting it read and inject the current directory's `AGENTS.md`/`CLAUDE.md` into the `yolo` OMP prompt. Enable only for trusted repositories. |
| `labelPrefix` | `omp · ` | Prefix for a new child session's label. String without control characters; `""` disables the prefix. |
| `logMode` | `summary` | `summary` writes a compact log itself; `full` passes `--log` to the wrapper and keeps the full output. |
| `logDir` | `$HOME/.dsh/omp-logs` | Log directory. Created with mode `700` when possible. |
| `sessionDir` | `$HOME/.dsh/omp-sessions` | OMP session storage passed as `--session-dir`; kept at mode `700`. |
| `graceMs` | `5000` | SIGTERM → SIGKILL grace period for a cancelled run. Positive finite number. |
| `maxOutputBytes` | `262144` | Per-stream in-memory tail budget for collected output. Positive finite number. |
| `maxLineBytes` | `33554432` (32 MiB) | Maximum line length before a stdout line is dropped with a warning. Positive finite number. |

There is no `approve` setting, no legacy recovery tool, and no host-access bypass setting.

## Tool arguments and result

The `omp` tool takes:

| Argument | Required | Meaning |
| --- | --- | --- |
| `prompt` | yes | Complete, self-contained task for OMP. OMP does not see the calling DSH conversation unless you pass a continuable `session`. |
| `cwd` | no | Absolute working directory, which must exist. Omit to use the parent session's cwd. A `session` continuation must use the original directory; start a new delegation to change directories. Because OMP has no OS sandbox, this is not a write boundary. |
| `label` | no | Short child-session label. Omit to use the first non-empty line of `prompt`, capped after the configured prefix at 60 characters. |
| `session` | no | A child session id returned by an earlier `omp` call in this host process. When set, the task is appended as a new turn and OMP resumes its own stored session in the same working directory. |

The canonical result object contains:

| Field | Meaning |
| --- | --- |
| `output` | OMP's final assistant text. Empty when OMP produced none. |
| `childSessionId` | DSH child session id, or empty when projection was unavailable/disabled. |
| `session` | The same value as `childSessionId`; pass it back to continue the delegation. |
| `logPath` | Path of the written log, or empty when no log could be written. |
| `stopReason` | `completed`, `error`, or `aborted`. |
| `diagnostic` | Present on error: an exit/spawn summary and/or an OMP self-reported error message plus the tail of stderr, capped at 4096 bytes. |

The rendered tool text includes OMP's answer, any diagnostic, a status line when the run did
not complete, the child session id with a continuation hint, and the full output path.

## Session projection and continuation

For every projected delegation the plugin follows the DSH 0.4 lifecycle:

1. `sessionData.create(childId, { cwd, parentSession, origin: 'subagent', delegationDepth })`
   with the parent's depth + 1;
2. `sessions.prepare(data, { mode: 'create' })`, `await data.flush()`, `sessions.enter`, and
   `sessions.announce`;
3. before OMP starts, append `turn/start`, `subagent/descriptor` (version 3, `mode:
   'one-shot'`, `provider: 'omp'`, label), and the task as `user/message`; append the parent's
   `subagent/catalog` row (version 0) immediately after so the child is listed while OMP works;
4. stream OMP records into the child session as events arrive.

| OMP record | DSH projection |
| --- | --- |
| `turn_start` | Opens `step/start` (one OMP turn is one DSH step). |
| assistant `message_end` | `assistant/message` inside the current step; updates the last `stopReason`/`errorMessage`. `thinking` becomes `reasoning`, `text` is preserved, and `toolCall` becomes `tool-call` plus a matching `tool/call`. |
| `tool_execution_end` | `tool/result` with text content or serialized structured content, passing `isError` through. |
| `turn_end` | `step/end`; also reads the repeated assistant message's `stopReason`/`errorMessage`. Any still-pending tool call first gets an error result so no call is left unresolved. |
| `agent_end` / `agent_settled` | Auxiliary only. OMP's 19.8.x `agent_end` has no `aborted` field, so it is not used to infer completion or cancellation. |
| process exit / cancellation | A single `turn/end` with `completed`, `aborted`, or `error`, combining exit status, OMP's last message state, and the cancellation signal. |

The final state comes from `message_end` and `turn_end` messages, not `agent_end`. An OMP
process that exits `0` after its last message reported `stopReason: "error"` is still an
`error`, and an `aborted` message without any `agent_end` is still `aborted`. A failed attempt
followed by an OMP retry (`auto_retry_start`) and a successful final attempt completes; the
earlier error attempt is still projected. When an error message has no content, the child
session gets an `OMP error: <errorMessage>` text block so the child can see it, while the error
text is never put into `output` as a normal answer; it is carried in `diagnostic` and the
`turn/end` error.

OMP usage fields map as follows: `input` → `inputTokens`, `output` → `outputTokens`,
`cacheRead` → `cacheReadTokens`, `cacheWrite` → `cacheWriteTokens`, and both
`reasoningTokens` and older `reasoning` → `reasoningTokens` (the explicit field wins when
both exist). Empty stdout, non-NDJSON output, and a wrapper without `--mode` degrade to a
plain-text projection without retrying the child process. A line over `maxLineBytes` (default
32 MiB) is dropped with a warning; the diagnostic tail is capped at 4096 bytes; collected
stream tails are capped by `maxOutputBytes`.

Continuation uses the returned DSH child session id as `session`. The plugin appends a new
`turn/start` and `user/message` to the existing child session without adding another
descriptor or catalog row, and passes the stored OMP session id with `--resume` so OMP keeps
its own conversation memory. **A continuation cannot change `cwd`**: an explicit different
directory is rejected (after `realpath` resolution) before a child session is opened or a
process starts, and an omitted `cwd` keeps the original directory. OMP silently reuses an
existing session's original cwd, so changing directories requires a new delegation.

The plugin also validates OMP's `session` event against the expected OMP session id and cwd
(`realpath` compared); a missing or mismatched id/cwd fails the run with a clear diagnostic.
Before every run, new or continued, it creates `sessionDir/.locks/<ompSessionId>.lock`
atomically (`wx`, mode `600`, `.locks` mode `700`). A lock owned by a live PID is refused
before opening the DSH session or spawning. A lock whose PID no longer exists (`ESRCH`), or
whose contents are unreadable or invalid, is also refused and left in place; the plugin never
deletes a stale lock automatically, because concurrent reclaim can let one process delete
another process's new lock and allow two writers for the same OMP session. Confirm no OMP run
is active, remove the reported lock file manually, then retry. The lock is released in `finally`
only after the child process group has exited. Before a continuation, `sessionDir` must contain
exactly one `*_<ompSessionId>.jsonl`; zero or multiple matching files are refused with the
filenames listed.

A continuation is also refused if the id is unknown, belongs to a different parent session, is
already running, or the plugin has unloaded. **Continuable sessions live only in the current
DSH host process; restarting DSH ends continuation, though the durable child-session history
remains readable.** The parent's sandbox mode is rechecked on every call, including
continuations.

Projection limitations:

- There is no independent Stop control for a child in the current UI. Cancelling the parent
  tool call aborts the run and closes the child turn as `aborted`; the child is read-only
  history.
- Retained child sessions stay live until the plugin unloads because that is what lets a later
  call append another turn.
- A cancelled child can be continued once its process group has fully exited.

## Logs and cleanup

- `logMode: "summary"` (default) writes a compact log itself: the first line of the task, the
  final answer, one line per tool, run usage, stop reason, and child-session id. The file is
  created with mode `600`.
- `logMode: "full"` passes `--log` to the wrapper. The wrapper tees stdout and stderr
  separately to the same `600` file, while keeping stdout clean for JSON mode. Full logs can
  be large because they contain the raw event stream.
- Logs contain task text, tool commands, tool output, and cwd. Treat them as sensitive data.
- The OMP session directory (`sessionDir`) is kept at mode `700`. Session files themselves
  are owned by OMP and are not guaranteed to be `600`; the directory protects them from other
  users. Do not change the global umask to force file modes.

`scripts/cleanup.mjs` handles the default directories under `$HOME/.dsh`:

```bash
# list/delete omp-logs files older than 14 days (delete is the default action)
node scripts/cleanup.mjs --days 14 --dry-run
node scripts/cleanup.mjs --days 14

# additionally list old omp-sessions/<timestamp>_<uuid>.jsonl candidates (never deletes them)
node scripts/cleanup.mjs --days 14 --sessions
```

`--sessions` is deliberately list-only and only matches top-level `*.jsonl` session files; the
`.locks` subdirectory is ignored, and `cleanup.mjs` never removes lock files. If an interrupted
run left a stale `.locks/<ompSessionId>.lock`, confirm no OMP process is using that session and
remove only that lock file manually before retrying. Stop DSH and any OMP process using the
session directory before removing session files out of band.

## Failure, degradation, cancellation, and cleanup

- Argument, cwd, parent-access, ownership, and concurrency checks fail before a child session
  is created or a process is spawned.
- A non-zero OMP exit produces `stopReason: "error"` with a diagnostic containing the exit
  status and stderr tail. A spawn failure is also `error`, not an uncaught exception. An OMP
  exit of `0` with a final self-reported error message is also `error`; an OMP self-reported
  `aborted` (including from `--max-time` or cancellation) is `aborted` even without
  `agent_end`. Temporary errors before a successful retry do not fail the run.
- Cancellation sends `SIGTERM` to the wrapper's whole process group on POSIX, waits
  `graceMs`, then sends `SIGKILL` if any process in the group is still alive. The plugin waits
  until both the direct child has closed and the process group is empty before releasing the
  in-process and cross-process session locks, so an immediate continuation cannot overlap an
  old run. On Windows cancellation falls back to `child.kill`.
- Cancellation guarantees cover only the process group the plugin started: the wrapper, OMP,
  and descendants that stay in that group. Descendants that call `setsid` or daemonize
  themselves are outside this guarantee. Normal completion does not kill unrelated background
  processes left by OMP.
- The plugin creates a `700` scratch directory per run and sets the child's `TMPDIR` to it.
  The wrapper creates its temporary agent directory (and temporary OMP `agent.db` holding
  imported API keys) under that `TMPDIR`. The plugin deletes the whole scratch tree only after
  the process group exits, including when the wrapper had to be killed by SIGKILL and could
  not run its own exit trap.
- Missing `sessions`/`sessionData` services, failed `prepare`/`enter`/`announce`/`flush`, and
  rejected event appends are warnings only; the delegation result is returned without a child
  session rather than failing the task.

## Security and privacy

See [SECURITY.md](SECURITY.md) for the full security model. In short:

- The plugin itself makes no network requests and has no telemetry. The OMP child process
  uses the user's OMP configuration to contact configured model providers and any network
  services its tools access.
- The wrapper pipes filtered API-key JSON without writing it to a temporary file and never
  includes credential material in stdout, stderr, logs, or records. OMP's `auth import` does
  store selected API keys in the temporary `agent.db` inside the `700` scratch tree, which the
  plugin removes after the process group exits. OAuth and refresh tokens are not imported.
  `--share-agent` intentionally changes this boundary by using the real agent directory
  directly, where OMP may update its state and credential store.
- Project `.omp` configuration, rules, extensions, prompts, and skills are not loaded
  (`--untrusted-project`). `AGENTS.md`/`CLAUDE.md` are not read or injected by default; enable
  `projectInstructions: true` only for trusted repositories.
- Only `danger-full-access` parent sessions may start OMP. This is a deliberate safety gate,
  not a sandbox: OMP can still access everything the host user can.
- Logs, records, and session files may contain sensitive task data; protect them accordingly.

## Development and testing

```bash
git clone <repo> && cd dsh-omp-subagent
node --check lib/index.js
bash -n bin/omp-dev
node --check scripts/cleanup.mjs
node --test test/
git diff --check

# prove the offline suite does not need a real OMP binary
OMP_BIN=/nonexistent node --test test/

# opt-in real checks (cost a model call; skipped under NODE_TEST_CONTEXT)
node test/real-omp.mjs
node test/real-plugin.mjs
```

- `test/tool.test.js` mounts the plugin on a fake DSH context and runs real child processes
  through `test/fake-omp-dev.mjs`, covering schema, access gate, projection, degradation,
  cancellation, process-group cleanup, scratch cleanup, logs, continuation, parent ownership,
  OMP session id/cwd validation, fail-closed live/stale cross-process session locks, duplicate
  session-file refusal, 3 MiB output lines and the 32 MiB line limit, tool durations, and
  retry/error/abort outcome handling from `message_end` and `turn_end`.
- `test/omp-dev.test.js` executes the bundled wrapper with a fake OMP binary and checks argv
  order, session directories, isolation, API-key filtering, `--share-agent`, `--untrusted-project`,
  default-off and opt-in `AGENTS.md`/`CLAUDE.md` prompt injection, the update/autolearn overlay,
  environment cleanup, `--max-time`, logging, records, and argument validation.
- `test/cleanup.test.js` covers `omp-logs` deletion and list-only `omp-sessions` reporting,
  including ignoring the `.locks` directory.
- `test/real-omp.mjs` drives the real wrapper for three rounds: write/execute, remembered
  token over `--resume`, and cancel `sleep` then resume.
- `test/real-plugin.mjs` mounts the real plugin with a fake DSH context and exercises the
  hard gate: observe a bash tool call, abort the parent tool call, verify `stopReason:
  "aborted"`, scan the process table for the token/session ids, and resume the same child
  session to recall the token.
- `test/index.js` exists so `node --test test/` works across Node versions; it imports only
  the offline tests.
- `.github/workflows/test.yml` runs syntax checks and the unit tests on Node 22 and 24.

## Bug reports and support

Open an issue at <https://github.com/A1311981684/dsh-omp-subagent/issues>. Include the DSH
version, Node version, `omp --version`, the steps to reproduce, and the relevant sanitized
log excerpt. Never include API keys, tokens, private repository content, or credentials in a
report.

## License

[MIT](LICENSE) © 2026 Asta Zhao.

Derived from `dsh-pi-subagent` v0.3.0 (MIT, same author).
