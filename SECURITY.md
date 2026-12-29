# Security

This document describes the security model of `dsh-omp-subagent`. It covers the plugin and
its bundled `bin/omp-dev` wrapper. OMP itself is an upstream project and has its own security
model and release process.

## Host access and trust boundary

OMP runs as the same operating-system user as DSH. It does **not** run inside an OS sandbox
created by this plugin: OMP can read and modify any file the user can access, start host
processes, and use the network according to its configuration and tools. The `cwd` passed to
the `omp` tool is a working directory, **not a write boundary**.

To avoid giving a false sense of confinement, the plugin refuses to start OMP unless the
calling parent session's `sandboxPolicy.resolve({ session })` reports
`mode: "danger-full-access"`. `workspace-write` and `read-only` parent sessions are refused.
The check also fails closed when the `sandboxPolicy` service is missing, throws, or returns an
unknown mode. There is no `allowHostAccess` or similar bypass configuration.

The access check runs before every delegation, including continuations. If a parent session
is initially `danger-full-access` and is later narrowed, the next `session` continuation is
refused before any child session is opened or process is spawned.

The default `approvalMode` is `yolo` so unattended runs can edit files and execute commands.
`yolo` is an OMP tool-approval policy, not an operating-system sandbox. `write` blocks bash
commands; `always-ask` and `always-ask-cached` may wait for interactive input and are not
reliable for unattended runs.

## Credentials

The bundled wrapper's default isolated mode (`isolate: true`) treats the source agent
directory as read-only input:

- It reads `config.yml` and `models.yml` (when present) and copies them into a temporary
  `700` agent directory under the wrapper's private `TMPDIR` scratch.
- It runs `omp auth export` against the source agent directory, filters the JSON in memory
  with a Node process, and pipes the result directly to `omp auth import -` on the isolated
  directory. Only entries whose `credential.type` is exactly `api_key` and that do not carry a
  `refresh` field are kept. OAuth entries, refresh tokens, and any credential entry carrying a
  refresh field are dropped.
- `omp auth import -` stores the selected API keys in OMP's temporary `agent.db` inside the
  isolated `700` agent directory. That directory is inside the plugin's `700` per-run scratch
  tree, which the plugin removes after the process group exits on success, error, cancellation,
  and `SIGKILL` fallback. The source agent directory's `agent.db` is not copied, and OAuth or
  refresh tokens are never imported.
- The exported JSON is not written to a temporary file by the wrapper. It is not printed to
  stdout, stderr, the log, or the delegation record. The export command's stderr is
  suppressed, and import/export stdout and stderr are discarded.
- If export or import fails, the wrapper emits one generic warning line and continues. It
  does not echo the credential JSON or upstream error text. Credentials already present in
  the child environment remain available to OMP. If the source only has an OAuth login,
  isolated mode cannot authenticate; provide the provider's API-key environment variable or
  use `--share-agent`.

The plugin's per-run scratch directory (created with mode `700`) is passed as `TMPDIR` to the
wrapper and its children. The wrapper creates its temporary agent directory there, and the
plugin removes the whole scratch tree after the process group has exited. This also cleans up
residue when the wrapper is killed by `SIGKILL` and cannot run its exit trap.

`--share-agent` (configuration `isolate: false`) deliberately disables this boundary. In that
mode OMP uses the source agent directory directly: OAuth logins and user settings are
available, but OMP may read the user's global prompts and may update its real state and
credential store. Use it only when the user accepts those risks.

The wrapper does not change the global `umask`. OMP session files are not guaranteed to be
mode `600`; the wrapper creates or tightens the session directory to `700` instead, which
protects those files from other users. Do not set a global umask solely to force session-file
permissions.

## Project trust, environment, and side effects

- The wrapper starts OMP with `--untrusted-project`, so project `.omp` configuration, project
  rules, extensions, prompts, and skills are not loaded. By default the wrapper does not read
  or inject `$cwd/AGENTS.md` or `$cwd/CLAUDE.md`. When the profile explicitly sets
  `projectInstructions: true` (wrapper flag `--project-instructions`), the wrapper reads only
  those two files from the current directory (no recursion) and injects them after the fixed
  rules and before the task. This sends repository content into a `yolo` OMP prompt, so treat
  it as a trust decision and enable it only for trusted repositories. The fixed rules remain
  first. In isolated mode the global `APPEND_SYSTEM.md` is not copied, so it is not loaded;
  `--share-agent` does load it.
- A temporary overlay config in the wrapper's `700` state directory disables OMP auto-update
  and autolearn (`update.auto: false`, `autolearn.enabled: false`). It is passed as the first
  `--config`; user-supplied `--config` paths follow it and can override it. The wrapper also
  sets `OMP_SKIP_SETUP=1` and `PI_SKIP_VERSION_CHECK=1`.
- Before starting OMP, the wrapper captures the source agent directory
  (`OMP_DEV_AGENT_DIR`, falling back to `PI_CODING_AGENT_DIR` and `$HOME/.omp/agent`) and
  unsets `OMP_PROFILE`, `PI_CODING_AGENT_SESSION_DIR`, and `PI_CONFIG_DIR`. Provider API-key
  variables such as `DEEPSEEK_API_KEY` are preserved. OMP profiles are not supported; use
  `OMP_DEV_AGENT_DIR` to choose the source directory.

## Session identity and concurrency

Before opening a DSH child session or spawning OMP, the plugin creates or tightens
`sessionDir` and `sessionDir/.locks` to mode `700` and atomically creates
`sessionDir/.locks/<ompSessionId>.lock` with mode `600` (`wx`). The lock contains only the
owning PID and start time. If that PID is still alive, the run is refused before a child
session is opened or a process is spawned. If the PID no longer exists (`ESRCH`), or the lock
is unreadable or invalid, the run is also refused and the lock file is left in place. Stale
locks are never reclaimed automatically: two processes could both decide a lock is stale, one
could delete the other's newly created lock, and both could write to the same OMP session.
After confirming no OMP process is using that session, remove only the reported lock file
manually (for example `rm "$sessionDir/.locks/<ompSessionId>.lock"`) and retry. The lock is
released only after the run finishes or its process group has exited.

A continuation also requires exactly one stored `*_<ompSessionId>.jsonl` file in
`sessionDir`; zero or multiple matches are refused with the filenames, preventing OMP from
silently recreating or choosing among duplicate sessions. A continuation cannot change `cwd`
(compared after `realpath` resolution), and the plugin validates OMP's `session` event against
both the expected OMP session id and the canonical cwd. A mismatch aborts the run with a clear
diagnostic.

## Process and cancellation model

On POSIX, each OMP run is started as a detached process-group leader (`detached: true`). On
cancellation the plugin:

1. sends `SIGTERM` to the whole process group (`process.kill(-pid, 'SIGTERM')`);
2. waits `graceMs` and sends `SIGKILL` to the group if any member is still alive;
3. waits for the direct child to close **and** for the process group to have no live members
   before releasing the in-process running flag and cross-process `.locks` file.

This prevents a continuation from overlapping a cancelled OMP process that is still writing
its session. On Windows, cancellation falls back to killing the direct child process.

The cancellation guarantee covers only the process group the plugin started: the wrapper,
OMP, and descendants that stay in that group. Descendants that call `setsid` or daemonize
themselves are outside this guarantee. Normal completion does not kill unrelated background
processes that OMP may have left running.

Final run state comes from OMP's `message_end` and `turn_end` assistant messages, not from
`agent_end` (which in OMP 19.8.x has no `aborted` field). An OMP process that exits `0` after a
final self-reported error is still an `error`; an `aborted` message is `aborted` even when no
`agent_end` arrives. A temporary error followed by a successful retry completes, while a final
error remains `error`. `maxTime` is optional and has no default; when set it is passed as
`--max-time` to limit retries and long tasks.

## Logs, records, and session files

- Plugin logs are written with mode `600`, and the log directory is created with mode `700`
  when possible. Full logs contain the raw OMP output and may include task text, file
  contents, shell commands, and tool output. Treat all logs as sensitive.
- The wrapper sets the optional `--log` file to mode `600`. In JSON mode it keeps stdout clean
  by teeing stdout and stderr separately.
- The wrapper appends one line per completed run to
  `${OMP_DEV_RECORD_DIR:-$HOME/.dsh}/omp-delegations.log` (exit code, model, cwd, times, and
  the first 60 characters of the brief) and sets the file to mode `600`. Credential material
  is never included.
- The OMP session directory (`sessionDir`, default `$HOME/.dsh/omp-sessions`) is kept at mode
  `700`. Session files are written by OMP and are not assumed to be `600`; directory
  permissions are the protection boundary. Lock files under `.locks` are mode `600`.
- `scripts/cleanup.mjs --sessions` only lists old session candidates and never deletes them.
  It matches only top-level `*.jsonl` files and ignores `.locks`; it never removes lock files.
  Remove a stale lock manually as described above after confirming no OMP process is using that
  session. Remove session files out of band only after stopping DSH and any OMP process using
  that directory.
- A stdout line longer than `maxLineBytes` (default 32 MiB) is dropped with a warning rather
  than corrupting JSON parsing; diagnostic tails are capped at 4096 bytes and collected stream
  tails by `maxOutputBytes`.

## Network and telemetry

The plugin itself makes no network requests and has no telemetry or analytics. It uses only
`node:` built-ins and does not add third-party runtime dependencies. The OMP child process is
separate software: it may contact configured model providers and any network services its
configured tools use. Review your OMP configuration and the upstream project's privacy and
security documentation before using it with sensitive data.

## Reporting a vulnerability

Open a GitHub issue at <https://github.com/A1311981684/dsh-omp-subagent/issues> with a minimal
reproduction, affected versions (DSH, Node.js, and `omp --version`), and any relevant
sanitized logs. Do not include API keys, OAuth tokens, credentials, private repository
content, or other secrets. If the report requires private coordination, state that in the
issue without posting the sensitive details.
