# Changelog

All notable changes to this project are documented here. This project is pre-1.0 and
versioned by capability rather than compatibility guarantees.

## 0.1.0 — 2026-12-29

First public release of `dsh-omp-subagent`, derived from `dsh-pi-subagent` v0.3.0 (MIT,
same author).

### Added

- OMP (oh-my-pi CLI) as an out-of-process DSH subagent through the `omp` tool, with one
  isolated `omp-dev` wrapper process per delegation.
- Live DSH 0.4 child-session projection: `sessionData.create` → `sessions.prepare` →
  `data.flush` → `enter`/`announce`, descriptor v3 (`provider: 'omp'`), catalog v0, step
  brackets, reasoning/text/tool-call blocks, tool calls and results, usage mapping
  (including `reasoningTokens` and `reasoning`), and real end states.
- Outcome handling from OMP's `message_end` and `turn_end` messages: a process that exits `0`
  after a final error still returns `error`, an `aborted` message without `agent_end` returns
  `aborted`, and a successful retry after an error attempt completes. Error text is preserved
  in the child session and in the diagnostic rather than being treated as a normal answer.
- Continuable child sessions: new delegations use `omp-dev --session-id`; continuations use
  `omp-dev --resume` with the same stored OMP session id. Continuations must keep the same
  working directory; the plugin verifies the actual OMP `session` event id and cwd.
  Parent-session ownership, concurrent-run rejection, fail-closed cross-process locks (live or
  stale PID locks are refused; stale locks are never auto-removed to avoid reclaim races that
  could allow two writers, and must be removed manually after confirming no OMP run is active),
  duplicate session-file refusal, and unload cleanup are enforced.
- Parent host-access gate: only `danger-full-access` parent sessions may start OMP. Missing,
  throwing, or invalid `sandboxPolicy` results fail closed, every call (including resume) is
  rechecked, and there is no bypass setting.
- Bundled `bin/omp-dev` wrapper with isolated `700` agent directories, `config.yml`/`models.yml`
  copying, API-key-only credential import (OAuth and refresh entries are not imported; the
  selected API keys are stored only in OMP's temporary `agent.db` inside the scratch tree and
  removed after the run), fixed rules, session storage, approval modes, and a `600` delegation
  record.
- `--untrusted-project` for OMP: project `.omp` configuration, rules, extensions, prompts, and
  skills are not loaded. Project `AGENTS.md`/`CLAUDE.md` are not read or injected by default;
  explicit `projectInstructions: true` (wrapper `--project-instructions`) opts in to reading
  only the current directory's files and injecting them after the fixed rules and before the
  task, for trusted repositories only.
- Temporary `overlay.yml` disables OMP auto-update and autolearn. The wrapper clears
  `OMP_PROFILE`, `PI_CODING_AGENT_SESSION_DIR`, and `PI_CONFIG_DIR` while keeping provider
  API-key environment variables.
- Process-group cancellation: detached POSIX group, `SIGTERM` → `SIGKILL` after `graceMs`,
  and waiting for the whole group before unlocking a child session. The plugin passes its
  per-run scratch directory as `TMPDIR` and removes the whole scratch after the group exits,
  even if the wrapper had to be SIGKILLed.
- Compact `summary` logs (default) and full wrapper logs, both with mode `600`; log directory
  and session directory kept at mode `700`.
- `maxTime` (optional) and `maxLineBytes` (default 32 MiB) to bound long retries and large
  OMP event lines; tool execution durations fall back to the elapsed time between
  `tool_execution_start` and `tool_execution_end` when OMP omits `durationMs`.
- `scripts/cleanup.mjs` for old `omp-logs` and list-only reporting of old `omp-sessions`
  files; `.locks` is ignored.
- English and Chinese documentation, locale metadata, `SECURITY.md`, an OMP-themed SVG and PNG
  icon, sanitized demo screenshots, and CI syntax/unit-test coverage on Node 22 and 24.
- 95 offline tests with fake OMP/DSH services, plus opt-in `test/real-omp.mjs` (wrapper
  create/resume/cancel/resume) and `test/real-plugin.mjs` (plugin-level cancel/resume).

### Security limits

- OMP has no OS sandbox and inherits the host user's permissions; `cwd` is not a write
  boundary. The default `workspace-write` parent session is refused.
- `approvalMode: "yolo"` is the default and does not add an OS sandbox.
- `--share-agent` / `isolate: false` uses the real agent directory and is not isolated; it may
  update real OMP state and load global prompts.
- Cancellation covers only the process group started by the plugin; descendants that call
  `setsid` or daemonize themselves are outside that guarantee.
- The plugin itself has no network access or telemetry; the OMP child process uses the user's
  OMP configuration and network access.

### Origin

- Derived from `dsh-pi-subagent` v0.3.0 (MIT, same author). Pi-specific features (such as
  `--approve`, legacy backfill, and Pi's model/credential handling) were removed and replaced
  with OMP's semantics.
