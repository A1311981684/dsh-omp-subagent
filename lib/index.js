/**
 * OMP (`omp-dev`) as a DSH subagent backend, with live session projection.
 *
 * One `omp-dev` child per delegation, owned here: the plugin registers its own
 * `omp` tool (it does not go through `@deepseek-ai/dsh-tool-subagent`), so the
 * same call can do two things that used to be impossible together:
 *
 * 1. run the delegation — write the brief, spawn `omp-dev`, and return OMP's
 *    final answer;
 * 2. project the run into a real DSH child session *as it happens* — the child
 *    session is created first (`sessionData.create` + `sessions.prepare` +
 *    `data.flush` + `enter`/`announce`), its opening events (`turn/start`, the
 *    `subagent/descriptor`, the task text) and the parent's `subagent/catalog`
 *    row are appended before the child is spawned, and every NDJSON record OMP
 *    emits is then projected line by line: one `step/start`…`step/end` bracket
 *    per OMP turn, `assistant/message` with reasoning/text/tool-call blocks,
 *    `tool/call` + `tool/result` for every tool execution, and a `turn/end`
 *    carrying the real end state. Timestamps are real, long runs do not lose
 *    their early events, and the child row is visible in DSH while OMP works.
 *
 * Projection is strictly a bonus. Every step is guarded: a missing service, a
 * rejected append, or unparseable child output degrades the projection (or the
 * whole child session) with a `ctx.logger.warn`, while the delegation result is
 * returned unchanged. `omp-dev` itself stays the owner of the run environment:
 * isolated agent directory, API-key handoff, fixed rules, OMP session storage,
 * the log, and the delegation record.
 *
 * A delegation can be continued: the tool returns the child session id, and a
 * later call that passes it back appends a new turn to the same child session
 * and lets OMP continue its own stored session (same project memory, no re-read).
 * Those sessions are tracked in-process and kept live until the plugin unloads.
 * The default `logMode: "summary"` writes a few-KB log itself instead of having
 * the wrapper tee the whole JSON event stream (`logMode: "full"`).
 *
 * JSON mode is detected up front by running `omp-dev --help` once (a wrapper
 * that does not advertise `--mode` gets the plain-text contract instead of a
 * failed attempt), so a run is never started twice.
 *
 * OMP has no OS sandbox and inherits the host user's permissions, so only
 * parent sessions in `danger-full-access` mode may start it. That check runs
 * before every delegation, including continuations.
 *
 * No `@deepseek-ai/*` import and no runtime dependency: only `node:` built-ins.
 * `@deepseek-ai/cordis` injects `tools`, `sessions`, `sessionData`, and
 * `sandboxPolicy`; the event/message payloads below are plain JSON objects matching the
 * 0.4.0-rc.1 type declarations (an event log is JSON by contract).
 *
 * @module dsh-omp-subagent
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

/** Registry name of this plugin. */
export const name = 'subagent-omp';

/**
 * `tools` to register the `omp` tool; `sessions` + `sessionData` to project
 * each run into a durable, inspectable child session; `sandboxPolicy` to gate
 * host access before every run.
 */
export const inject = ['tools', 'sessions', 'sessionData', 'sandboxPolicy'];

/** Diagnostic prefix, also used for the per-run scratch directory. */
const PREFIX = 'subagent-omp';

/**
 * The wrapper that carries every delegation rule; overridable through config.
 * The bundled wrapper keeps the plugin installable without a separate host
 * setup step.
 */
const DEFAULT_COMMAND = fileURLToPath(new URL('../bin/omp-dev', import.meta.url));

/** Default log directory, relative to `$HOME`. */
const DEFAULT_LOG_SUBDIR = join('.dsh', 'omp-logs');

/** Default directory for OMP's own continuable sessions, relative to `$HOME`. */
const DEFAULT_SESSION_SUBDIR = join('.dsh', 'omp-sessions');

/** Directory under `sessionDir` holding cross-process OMP session locks. */
const SESSION_LOCK_DIR = '.locks';

/** Longest first line of the task kept in the compact log. */
const SUMMARY_PROMPT_MAX_CHARS = 100;

/** Default SIGTERM → SIGKILL grace for a cancelled child. */
const DEFAULT_GRACE_MS = 5_000;

/** Default in-memory cap for one collected stream. */
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

/** The model-facing cap for provider-authored diagnostics. */
const MAX_DIAGNOSTIC_BYTES = 4_096;

/** Longest default label (prompt first line plus the configured prefix). */
const LABEL_MAX_CHARS = 60;

/** Default prefix for a newly projected child's label. */
const DEFAULT_LABEL_PREFIX = 'omp · ';

/** Default tool allow-list passed to the wrapper and OMP. */
const DEFAULT_TOOLS = 'read,bash,edit,write,grep,glob,todo,wait';

/** Default unattended approval mode for OMP. */
const DEFAULT_APPROVAL_MODE = 'yolo';

/** Approval modes accepted by OMP. */
const APPROVAL_MODES = new Set(['always-ask', 'always-ask-cached', 'write', 'yolo']);

/** Sandbox modes reported by DSH's sandboxPolicy service. */
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

/** Control characters (including newlines) a label prefix may not contain. */
const LABEL_PREFIX_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

/** The provider name stamped into the child descriptor and messages. */
const PROVIDER = 'omp';

/** Why host access is restricted, included in every refusal. */
const HOST_ACCESS_HINT = 'OMP has no OS sandbox and inherits the host user\'s filesystem and process permissions, so cwd is not a write boundary. Only sessions in "danger-full-access" mode may delegate to OMP; switch this session to full access and retry.';

/** `SUBAGENT_DESCRIPTOR_VERSION` from `@deepseek-ai/dsh-subagent/descriptor`. */
const DESCRIPTOR_VERSION = 3;

/** `SUBAGENT_CATALOG_VERSION` from `@deepseek-ai/dsh-subagent/catalog`. */
const CATALOG_VERSION = 0;

/** How long the one-shot `--help` capability probe may take. */
const PROBE_TIMEOUT_MS = 5_000;

/** Longest NDJSON line kept by default (32 MiB); a longer line is dropped whole. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** Model-facing text for a tool call that never settled before its step closed. */
const UNSETTLED_TOOL_TEXT = 'The tool call did not return a result before the task ended.';

/** Whether the host supports POSIX process groups. */
const USE_PROCESS_GROUP = process.platform !== 'win32';

/** How often a cancelled run checks whether its process group is empty. */
const GROUP_POLL_MS = 25;

/** Normalize an unknown thrown value to a message. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Log a projection/run failure without letting the sink break the run. */
function warn(ctx, message, error) {
  try {
    ctx?.logger?.warn?.(`${PREFIX}: ${message}: ${errorMessage(error)}`);
  } catch {
    /* a broken logger must never fail a delegation */
  }
}

/**
 * Abort when any of the supplied signals is already aborted, preserving an
 * Error reason or wrapping a non-Error reason.
 * @param signals - cancellation signals to inspect.
 */
function throwIfAborted(...signals) {
  for (const signal of signals) {
    if (signal?.aborted !== true) continue;
    const reason = signal.reason;
    throw reason instanceof Error ? reason : new Error(`${PREFIX}: the operation was aborted`);
  }
}

/**
 * Combine optional cancellation signals into one signal for lifecycle checks.
 * @param signals - cancellation signals, any of which may be undefined.
 * @returns a signal that aborts with any input, or undefined when none exist.
 */
function combineSignals(...signals) {
  const active = signals.filter((signal) => signal !== undefined && signal !== null);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/** Whether a value is a plain JSON object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keep the last `maxBytes` bytes of `text` without splitting a UTF-8
 * sequence, so the result is still valid text and fits the budget.
 * @param text - the source text.
 * @param maxBytes - the byte budget; non-positive means "nothing fits".
 * @returns the tail, at most `maxBytes` bytes.
 */
function utf8Tail(text, maxBytes) {
  if (typeof text !== 'string' || text === '' || !Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - Math.floor(maxBytes);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
}

/**
 * Build a diagnostic that keeps `head` intact and spends the remaining
 * 4096-byte budget on the tail of `detail` (the child's stderr).
 * @param head - the fixed failure line (exit code, or the internal error).
 * @param detail - child-owned detail; only its tail survives.
 * @returns the diagnostic, at most {@link MAX_DIAGNOSTIC_BYTES} bytes.
 */
function diagnosticText(head, detail) {
  const headBytes = Buffer.byteLength(head, 'utf8');
  if (headBytes >= MAX_DIAGNOSTIC_BYTES) return utf8Tail(head, MAX_DIAGNOSTIC_BYTES);
  const tail = utf8Tail(detail ?? '', MAX_DIAGNOSTIC_BYTES - headBytes - 1);
  return tail === '' ? head : `${head}\n${tail}`;
}

/**
 * `YYYYMMDD-HHmmss` in local time, the log-name stamp.
 * @param now - the clock reading.
 * @returns the stamp.
 */
function logStamp(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

/**
 * A fixed-size byte collector: appends every chunk and keeps the tail, so a
 * chatty child cannot grow the plugin's memory without bound and the most
 * relevant diagnostics (usually the end of stderr, or the tail of a plain-text
 * answer) survive.
 */
class TailBuffer {
  /** @type {number} */
  #maxBytes;
  /** @type {Buffer} */
  #buffer = Buffer.alloc(0);

  /**
   * @param maxBytes - positive byte budget.
   */
  constructor(maxBytes) {
    this.#maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  /**
   * @param chunk - the next stream chunk.
   */
  push(chunk) {
    if (chunk === undefined || chunk === null || chunk.length === 0) return;
    const merged = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    this.#buffer = merged.length > this.#maxBytes
      ? merged.subarray(merged.length - this.#maxBytes)
      : merged;
  }

  /** @returns the retained text, decoded from a character boundary. */
  text() {
    const buffer = this.#buffer;
    let start = 0;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
    return buffer.subarray(start).toString('utf8');
  }
}

/**
 * Split one byte stream into lines without splitting a UTF-8 sequence.
 *
 * A partial line is buffered until its LF arrives; a line longer than
 * `maxBytes` is discarded whole (and reported once) so one pathological record
 * cannot grow the buffer without bound.
 */
class LineSplitter {
  /** @type {StringDecoder} */
  #decoder = new StringDecoder('utf8');
  /** @type {string} */
  #buffer = '';
  /** @type {boolean} */
  #discarding = false;
  /** @type {number} */
  #maxBytes;

  /**
   * @param maxBytes - positive per-line character budget (an approximation of bytes).
   */
  constructor(maxBytes) {
    this.#maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  /**
   * Feed the next chunk and emit every complete line.
   * @param chunk - the next stream chunk.
   * @param onLine - receives each complete line (CR stripped).
   * @param onOverflow - receives the size of a dropped line.
   */
  push(chunk, onLine, onOverflow) {
    if (chunk === undefined || chunk === null || chunk.length === 0) return;
    this.#buffer += this.#decoder.write(chunk);
    this.#drain(onLine, onOverflow);
  }

  /**
   * Emit the final partial line, if any.
   * @param onLine - receives the trailing line.
   */
  flush(onLine) {
    this.#buffer += this.#decoder.end();
    if (this.#buffer === '') return;
    const line = this.#buffer;
    this.#buffer = '';
    const discarding = this.#discarding;
    this.#discarding = false;
    if (discarding) return;
    if (line.length > this.#maxBytes) return;
    onLine(stripCr(line));
  }

  /**
   * Emit all complete lines currently buffered.
   * @param onLine - receives each complete line.
   * @param onOverflow - receives the size of a dropped line.
   */
  #drain(onLine, onOverflow) {
    let index = this.#buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      index = this.#buffer.indexOf('\n');
      if (this.#discarding) {
        this.#discarding = false;
        continue;
      }
      if (line.length > this.#maxBytes) {
        onOverflow(line.length);
        continue;
      }
      onLine(stripCr(line));
    }
    if (this.#buffer.length > this.#maxBytes) {
      const dropped = this.#buffer.length;
      this.#buffer = '';
      if (!this.#discarding) {
        this.#discarding = true;
        onOverflow(dropped);
      }
    }
  }
}

/** Strip one trailing CR from a line. */
function stripCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * Build the child argv. `--brief` and `--cwd` are always present; `--log` is
 * passed only in `logMode: "full"` (the wrapper then tees the whole output),
 * `--mode json` only when the wrapper advertised support and projection is on,
 * `--project-instructions` only when the profile opts in with
 * `projectInstructions: true`, and an OMP session id (with its storage
 * directory). A fresh delegation uses
 * `--session-id`; a continuation uses `--resume` for the same id so a missing
 * stored session fails instead of being silently recreated. The optional
 * switches (including `--max-time` when configured) follow in a fixed order,
 * and `config.args` goes last so a profile can append anything `omp-dev` grows
 * later.
 * @param config - the resolved plugin config.
 * @param input - brief path, cwd, optional log path, JSON mode, OMP session id,
 *   and whether the id is a continuation.
 * @returns the argv handed to the child.
 */
function childArgv(config, input) {
  const argv = [config.command, '--brief', input.briefPath, '--cwd', input.cwd];
  if (input.logPath !== undefined) argv.push('--log', input.logPath);
  if (input.json === true) argv.push('--mode', 'json');
  if (input.resume === true) {
    argv.push('--resume', input.ompSessionId, '--session-dir', config.sessionDir);
  } else {
    argv.push('--session-id', input.ompSessionId, '--session-dir', config.sessionDir);
  }
  if (config.model !== undefined) argv.push('--model', config.model);
  if (config.thinking !== undefined) argv.push('--thinking', config.thinking);
  if (config.maxTime !== undefined) argv.push('--max-time', config.maxTime);
  argv.push('--tools', config.tools);
  argv.push('--approval-mode', config.approvalMode);
  if (config.projectInstructions) argv.push('--project-instructions');
  if (!config.isolate) argv.push('--share-agent');
  argv.push(...config.args);
  return argv;
}

/**
 * Ask the wrapper whether it understands `--mode`, by running `--help` once
 * with stdin ignored and a short timeout. Failure of any kind (spawn error,
 * hang, non-zero exit, help text without the flag) means "text mode": the run
 * must never depend on retrying a failed attempt.
 * @param ctx - the plugin context (diagnostics only).
 * @param config - the resolved plugin config.
 * @param cwd - a validated existing directory for the probe process.
 * @param env - the environment for the probe process.
 * @returns whether `--help` mentions `--mode`.
 */
function probeJsonSupport(ctx, config, cwd, env = process.env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(config.command, ['--help'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (error) {
      warn(ctx, 'could not probe the omp-dev wrapper for --mode support', error);
      resolve(false);
      return;
    }
    const output = new TailBuffer(config.maxOutputBytes);
    let settled = false;
    const finish = (supported) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(supported);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(output.text().includes('--mode'));
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => output.push(chunk));
    child.stderr?.on('data', (chunk) => output.push(chunk));
    child.once('error', (error) => {
      warn(ctx, 'could not probe the omp-dev wrapper for --mode support', error);
      finish(false);
    });
    child.once('close', () => finish(output.text().includes('--mode')));
  });
}

/**
 * Map OMP's `Usage` onto the DSH `TokenUsage` fields. OMP reports reasoning
 * tokens as `reasoningTokens`; some older streams use `reasoning`. Both map to
 * DSH's `reasoningTokens`, preferring the explicit OMP field when both are
 * present. `totalTokens` and `cost` are derived and stay out of the log.
 * @param usage - OMP's usage object, when present.
 * @returns the DSH usage, or undefined when the message reported none.
 */
function tokenUsageOf(usage) {
  if (!isRecord(usage)) return undefined;
  const count = (key) => (typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0
    ? usage[key]
    : undefined);
  const inputTokens = count('input');
  const outputTokens = count('output');
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const mapped = { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 };
  for (const [from, to] of [['cacheRead', 'cacheReadTokens'], ['cacheWrite', 'cacheWriteTokens']]) {
    const value = count(from);
    if (value !== undefined) mapped[to] = value;
  }
  const reasoning = count('reasoningTokens') ?? count('reasoning');
  if (reasoning !== undefined) mapped.reasoningTokens = reasoning;
  return mapped;
}

/**
 * Convert one OMP assistant `message_end.message` into DSH content blocks.
 *
 * OMP's `thinking` becomes `reasoning` and OMP's camel-case `toolCall` becomes
 * DSH's `tool-call`; the block's `arguments` is the raw JSON string DSH
 * requires, produced once and reused verbatim by the matching `tool/call`
 * (the durable log rejects a call whose string differs).
 *
 * @param message - an OMP assistant message.
 * @returns the DSH blocks and the tool calls they advertise.
 */
function ompContentBlocks(message) {
  const content = [];
  const calls = [];
  if (!isRecord(message) || !Array.isArray(message.content)) return { content, calls };
  for (const block of message.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') content.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'thinking') {
      if (typeof block.thinking === 'string' && block.thinking !== '') {
        content.push({ type: 'reasoning', text: block.thinking });
      }
      continue;
    }
    if (block.type !== 'toolCall') continue;
    const id = typeof block.id === 'string' && block.id !== '' ? block.id : undefined;
    const callName = typeof block.name === 'string' && block.name !== '' ? block.name : undefined;
    if (id === undefined || callName === undefined) continue;
    let args;
    if (typeof block.arguments === 'string') args = block.arguments;
    else {
      try {
        args = JSON.stringify(block.arguments ?? {});
      } catch {
        args = '{}';
      }
    }
    content.push({ type: 'tool-call', id, name: callName, arguments: args });
    calls.push({ id, name: callName, arguments: args });
  }
  return { content, calls };
}

/**
 * The model-facing text of one OMP assistant message.
 * @param content - the DSH blocks already converted from it.
 * @returns the concatenated text blocks, right-trimmed; empty when none.
 */
function contentText(content) {
  const parts = [];
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text);
  }
  return parts.join('').trimEnd();
}

/**
 * The model-facing text of one `tool_execution_end.result`: its text blocks
 * joined, else the serialized structured content.
 * @param result - OMP's tool result value.
 * @returns the result text; empty when the tool reported neither.
 */
function toolResultText(result) {
  if (!isRecord(result)) return '';
  const blocks = Array.isArray(result.content) ? result.content : [];
  const parts = [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  const text = parts.join('');
  if (text !== '') return text;
  if (result.structuredContent === undefined) return '';
  try {
    return JSON.stringify(result.structuredContent) ?? '';
  } catch {
    return '';
  }
}

/**
 * Project one live OMP run into the already-open child session.
 *
 * The instance is the whole state machine: it owns the open step, the pending
 * tool calls, the last assistant text, and the run's abort flag. When the
 * session is absent (projection off, or the child session could not be
 * created) every append is a no-op and only the run facts are tracked, so the
 * caller uses one code path for both.
 *
 * Event order is what the durable log's restore-time relationship checks
 * demand: every `assistant/message` (and its `tool/call`s) sits inside the open
 * `step/start`…`step/end` bracket, every advertised `tool/call` is answered by
 * exactly one `tool/result` before that `step/end`, and the single `turn/end`
 * comes after the last step closed.
 */
class ChildProjection {
  /** @type {object|undefined} */
  #ctx;
  /** @type {object|undefined} */
  #session;
  /** @type {boolean} */
  #json;
  /** @type {number} */
  #turn;
  /** @type {string} */
  #defaultProvider;
  /** @type {string} */
  #defaultModel;
  /** @type {TailBuffer} */
  #raw;
  /** @type {number} */
  #records = 0;
  /** @type {boolean} */
  #turnOpen = false;
  /** @type {number} */
  #step = 0;
  /** @type {number} */
  #nextStep = 1;
  /** @type {Map<string, {id: string, name: string, arguments: string}>} */
  #pending = new Map();
  /** @type {{name: string, durationMs: number, isError: boolean}[]} */
  #tools = [];
  /** @type {{input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number}|undefined} */
  #usage;
  /** @type {string} */
  #finalText = '';
  /** @type {boolean} */
  #aborted = false;
  /** @type {string|undefined} */
  #lastStopReason;
  /** @type {string|undefined} */
  #lastErrorMessage;
  /** @type {Error|undefined} */
  #sessionError;
  /** @type {string|undefined} */
  #expectedOmpSessionId;
  /** @type {string|undefined} */
  #expectedCwd;
  /** @type {string|undefined} */
  #expectedCwdReal;
  /** @type {((error: Error) => void)|undefined} */
  #onSessionError;
  /** @type {Map<string, number>} */
  #toolStartedAt = new Map();
  /** @type {boolean} */
  #failed = false;
  /** @type {boolean} */
  #finished = false;

  /**
   * @param options - context, the child session (or undefined), JSON mode, the
   *   DSH turn this run appends to, the raw-output budget, the fallback
   *   provider/model, and the expected OMP session identity/cwd.
   */
  constructor(options) {
    this.#ctx = options.ctx;
    this.#session = options.session;
    this.#json = options.json === true;
    this.#turn = Number.isSafeInteger(options.turn) && options.turn > 0 ? options.turn : 1;
    this.#defaultProvider = options.provider;
    this.#defaultModel = options.model;
    this.#raw = new TailBuffer(options.maxOutputBytes);
    this.#expectedOmpSessionId = options.ompSessionId;
    this.#expectedCwd = options.cwd;
    this.#expectedCwdReal = options.cwdReal ?? options.cwd;
    this.#onSessionError = options.onSessionError;
    // The caller already appended `turn/start`; without a session there is
    // nothing to close.
    this.#turnOpen = options.session !== undefined;
  }

  /** @returns the last assistant text seen, the value the parent model gets. */
  get finalText() {
    return this.#finalText;
  }

  /** @returns whether the run itself claimed to be aborted. */
  get aborted() {
    return this.#aborted;
  }

  /** @returns the final error text when the last OMP message reported an error. */
  get selfReportedError() {
    if (this.#lastStopReason !== 'error') return undefined;
    return this.#lastErrorMessage ?? 'OMP reported an error';
  }

  /** @returns the session-event validation failure, when one was detected. */
  get sessionError() {
    return this.#sessionError;
  }

  /** @returns one entry per finished tool execution, in order. */
  get tools() {
    return this.#tools;
  }

  /** @returns the summed raw token usage, or undefined when OMP reported none. */
  get usage() {
    return this.#usage;
  }

  /**
   * Append one event, degrading instead of throwing.
   *
   * A failed content append stops further content (a half-written step must not
   * gain more references), while structural closers are still attempted so a
   * transient rejection cannot leave an open step or turn behind.
   *
   * @param type - the session event type.
   * @param data - the JSON payload.
   * @param opts - surface options.
   * @param structural - whether this event only closes a bracket.
   * @returns whether the event was appended.
   */
  append(type, data, opts, structural = false) {
    if (this.#session === undefined) return false;
    if (this.#failed && !structural) return false;
    try {
      this.#session.append(type, data, opts);
      return true;
    } catch (error) {
      this.#failed = true;
      warn(this.#ctx, `could not append ${type} to the child session; later content is not projected`, error);
      return false;
    }
  }

  /**
   * Project one stdout line: an NDJSON record in JSON mode, or plain answer
   * text (also the fallback when JSON mode was requested but the wrapper printed
   * text anyway).
   * @param line - one complete line without its LF.
   */
  acceptLine(line) {
    if (line.trim() === '') return;
    if (!this.#json) {
      this.#raw.push(Buffer.from(`${line}\n`, 'utf8'));
      return;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      record = undefined;
    }
    if (!isRecord(record) || typeof record.type !== 'string') {
      if (this.#records === 0) this.#raw.push(Buffer.from(`${line}\n`, 'utf8'));
      return;
    }
    this.#records += 1;
    this.handleRecord(record);
  }

  /**
   * Project one parsed OMP record.
   * @param record - a JSON object with a string `type`.
   */
  handleRecord(record) {
    if (this.#sessionError !== undefined) return;
    switch (record.type) {
      case 'session':
        this.#checkSession(record);
        break;
      case 'turn_start':
        // One OMP turn is one model call: one DSH step.
        this.#openStep();
        break;
      case 'message_end': {
        const message = record.message;
        if (isRecord(message) && message.role === 'assistant') this.#acceptMessage(message);
        break;
      }
      case 'turn_end':
        // The message on turn_end repeats the final assistant message; read
        // its stop/error state without projecting the content a second time.
        this.#observeOutcome(record.message);
        this.#closeStep();
        break;
      case 'tool_execution_start':
        this.#recordToolStart(record);
        break;
      case 'tool_execution_end':
        this.#acceptToolResult(record);
        break;
      default:
        /* message_start, message_update, auto_retry_start, agent_end, agent_settled … */
        break;
    }
  }

  /**
   * Validate the actual OMP session id and cwd against what was requested.
   * A mismatch is fatal for the run: it stops the child and fails the call
   * instead of silently working in another directory or session.
   * @param record - OMP's `session` record.
   */
  #checkSession(record) {
    const mismatch = (message) => {
      const error = new Error(`${PREFIX}: ${message}`);
      this.#sessionError = error;
      try {
        this.#onSessionError?.(error);
      } catch {
        /* an abort callback must never break line parsing */
      }
    };
    if (this.#expectedOmpSessionId !== undefined) {
      const actualId = record.id;
      if (typeof actualId !== 'string' || actualId !== this.#expectedOmpSessionId) {
        mismatch(`OMP session event id mismatch: expected "${this.#expectedOmpSessionId}", got "${typeof actualId === 'string' ? actualId : String(actualId)}"`);
        return;
      }
    }
    if (this.#expectedCwd !== undefined) {
      const actualCwd = record.cwd;
      if (typeof actualCwd !== 'string' || actualCwd === '') {
        mismatch(`OMP session event is missing cwd: expected "${this.#expectedCwd}"`);
        return;
      }
      let actualReal;
      try {
        actualReal = realpathSync(actualCwd);
      } catch {
        actualReal = actualCwd;
      }
      if (actualReal !== this.#expectedCwdReal) {
        mismatch(`OMP session event cwd mismatch: expected "${this.#expectedCwd}" (${this.#expectedCwdReal}), got "${actualCwd}" (${actualReal})`);
      }
    }
  }

  /**
   * Record the run's last self-reported stop/error state from an assistant
   * message (or the repeated message on turn_end). A later successful message
   * supersedes an earlier retryable error; an aborted message stays sticky.
   * @param message - OMP's assistant message, when present.
   */
  #observeOutcome(message) {
    if (!isRecord(message)) return;
    const stopReason = typeof message.stopReason === 'string' && message.stopReason !== ''
      ? message.stopReason
      : undefined;
    const errorText = typeof message.errorMessage === 'string' && message.errorMessage !== ''
      ? message.errorMessage
      : undefined;
    if (stopReason === 'aborted') {
      this.#aborted = true;
      this.#lastStopReason = 'aborted';
    } else if (stopReason !== undefined) {
      this.#lastStopReason = stopReason;
    } else if (errorText !== undefined) {
      this.#lastStopReason = 'error';
    }
    if (stopReason === 'error' || (stopReason === undefined && errorText !== undefined)) {
      this.#lastErrorMessage = errorText;
    } else if (stopReason !== undefined) {
      this.#lastErrorMessage = undefined;
    }
  }

  /**
   * Mark when a tool execution starts so a later `tool_execution_end` without
   * `durationMs` can report the elapsed time in the compact log.
   * @param record - OMP's `tool_execution_start` record.
   */
  #recordToolStart(record) {
    const callId = record.toolCallId;
    if (typeof callId !== 'string' || callId === '') return;
    this.#toolStartedAt.set(callId, Date.now());
  }

  /**
   * Close every bracket and append the turn's real end reason.
   * @param input - the run's stop reason and, for an error, its message.
   * @returns nothing; read {@link finalText} and {@link aborted} afterwards.
   */
  finish(input) {
    if (this.#finished) return;
    this.#finished = true;
    const rawText = this.#records === 0 ? this.#raw.text().trimEnd() : '';
    if (rawText !== '') {
      // Plain-text run, or JSON mode whose output was never JSONL: one
      // assistant message carrying the whole answer.
      this.#openStep();
      if (this.#step !== 0) {
        this.append('assistant/message', {
          turn: this.#turn,
          step: this.#step,
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: [{ type: 'text', text: rawText }],
            source: { kind: 'model', provider: this.#defaultProvider, model: this.#defaultModel },
          },
          stream: [],
        }, { surfaceOp: 'append' });
      }
      this.#finalText = rawText;
    }
    this.#closeStep();
    if (this.#turnOpen) {
      this.append('turn/end', { turn: this.#turn, reason: this.#endReason(input) }, undefined, true);
      this.#turnOpen = false;
    }
  }

  /**
   * The `turn/end` reason for this run.
   * @param input - stop reason and failure message.
   * @returns a `TurnEndReason` shape from `@deepseek-ai/dsh-session`.
   */
  #endReason(input) {
    if (input.stopReason === 'aborted' || this.#aborted) {
      return { kind: 'aborted', reason: { kind: 'user' } };
    }
    if (input.stopReason === 'error') {
      return { kind: 'error', error: { message: input.failureMessage ?? 'omp-dev failed', code: 'UNKNOWN' } };
    }
    return { kind: 'completed' };
  }

  /**
   * Open the next step, closing an unexpectedly still-open one first.
   */
  #openStep() {
    if (this.#step !== 0) this.#closeStep();
    const step = this.#nextStep;
    if (!this.append('step/start', { turn: this.#turn, step })) return;
    this.#step = step;
    this.#nextStep = step + 1;
  }

  /**
   * Answer any tool call still pending in this step, then close it. The
   * durable log rejects a `step/end` that leaves an advertised call unresolved.
   */
  #closeStep() {
    if (this.#step === 0) return;
    this.#settlePending();
    this.append('step/end', { turn: this.#turn, step: this.#step }, undefined, true);
    this.#step = 0;
  }

  /**
   * Append an error result for every tool call this step advertised but never
   * settled (a crash, a cancel, or an OMP stream that ended mid-tool).
   */
  #settlePending() {
    for (const call of this.#pending.values()) {
      this.append('tool/result', {
        turn: this.#turn,
        step: this.#step,
        message: {
          id: randomUUID(),
          role: 'tool',
          content: [{ type: 'text', text: UNSETTLED_TOOL_TEXT }],
          source: { kind: 'tool', callId: call.id },
          toolCallId: call.id,
          isError: true,
        },
      }, { surfaceOp: 'append' });
    }
    this.#pending.clear();
  }

  /**
   * Project one assistant message and advertise its tool calls.
   * @param message - OMP's assistant message.
   */
  #acceptMessage(message) {
    this.#observeOutcome(message);
    this.#recordUsage(message.usage);
    const { content, calls } = ompContentBlocks(message);
    const text = contentText(content);
    // The answer is recorded even when the session cannot be written: the
    // delegation result never depends on the projection.
    if (text !== '') this.#finalText = text;
    const errorMessage = typeof message.errorMessage === 'string' && message.errorMessage !== ''
      ? message.errorMessage
      : undefined;
    const projected = content.slice();
    if (message.stopReason === 'error' && projected.length === 0 && errorMessage !== undefined) {
      projected.push({ type: 'text', text: `OMP error: ${errorMessage}` });
    }
    if (projected.length === 0) return;
    if (this.#session === undefined) return;
    if (this.#step === 0) this.#openStep();
    if (this.#step === 0) return;
    const provider = typeof message.provider === 'string' && message.provider !== ''
      ? message.provider
      : this.#defaultProvider;
    const model = typeof message.model === 'string' && message.model !== ''
      ? message.model
      : this.#defaultModel;
    const usage = tokenUsageOf(message.usage);
    const payload = {
      turn: this.#turn,
      step: this.#step,
      message: { id: randomUUID(), role: 'assistant', content: projected, source: { kind: 'model', provider, model } },
      stream: [],
    };
    if (usage !== undefined) payload.usage = usage;
    if (!this.append('assistant/message', payload, { surfaceOp: 'append' })) return;
    for (const call of calls) {
      const appended = this.append('tool/call', {
        turn: this.#turn,
        step: this.#step,
        callId: call.id,
        name: call.name,
        arguments: call.arguments,
      });
      if (!appended) return;
      this.#pending.set(call.id, call);
    }
  }

  /**
   * Project one finished tool execution against the call its assistant message
   * advertised.
   * @param record - OMP's `tool_execution_end` record.
   */
  #acceptToolResult(record) {
    const name = typeof record.toolName === 'string' && record.toolName !== '' ? record.toolName : 'unknown';
    const callId = record.toolCallId;
    const startedAt = typeof callId === 'string' && callId !== '' ? this.#toolStartedAt.get(callId) : undefined;
    if (typeof callId === 'string' && callId !== '') this.#toolStartedAt.delete(callId);
    let durationMs;
    if (typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)) {
      durationMs = record.durationMs;
    } else if (startedAt !== undefined) {
      durationMs = Math.max(0, Date.now() - startedAt);
    } else {
      durationMs = 0;
    }
    // The compact log records every tool, whether or not anything is projected.
    this.#tools.push({ name, durationMs, isError: record.isError === true });
    if (this.#session === undefined) return;
    if (typeof callId !== 'string' || callId === '') {
      warn(this.#ctx, 'ignoring a tool result without a call id', new Error(String(record.toolName ?? '')));
      return;
    }
    if (this.#step === 0 || !this.#pending.has(callId)) {
      warn(this.#ctx, `ignoring the result of tool call ${callId}; no matching call is open`, new Error('unmatched tool result'));
      return;
    }
    const appended = this.append('tool/result', {
      turn: this.#turn,
      step: this.#step,
      message: {
        id: randomUUID(),
        role: 'tool',
        content: [{ type: 'text', text: toolResultText(record.result) }],
        source: { kind: 'tool', callId },
        toolCallId: callId,
        ...(record.isError === true ? { isError: true } : {}),
      },
    }, { surfaceOp: 'append' });
    if (appended) this.#pending.delete(callId);
  }

  /**
   * Add one OMP usage report to the run totals kept for the compact log.
   * @param usage - OMP's raw usage object, when present.
   */
  #recordUsage(usage) {
    if (!isRecord(usage)) return;
    const totals = this.#usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      const value = usage[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) totals[key] += value;
    }
    const reasoning = typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens >= 0
      ? usage.reasoningTokens
      : usage.reasoning;
    if (typeof reasoning === 'number' && Number.isFinite(reasoning) && reasoning >= 0) totals.reasoning += reasoning;
    this.#usage = totals;
  }
}

/**
 * Whether any live process still belongs to the process group led by `pid`.
 * @param pid - the group leader pid.
 * @returns true when the group still has a live member.
 */
function processGroupAlive(pid) {
  if (!USE_PROCESS_GROUP || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Signal a child process group on POSIX, or the direct child on Windows.
 * @param child - the spawned child.
 * @param signal - the signal name.
 */
function signalChildGroup(child, signal) {
  if (child === undefined || child === null) return;
  if (USE_PROCESS_GROUP && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
}

/**
 * Spawn `omp-dev`, stream its stdout lines to `onLine`, and settle the run
 * facts. Only stderr is retained (bounded) for diagnostics; stdout is not
 * buffered for projection, so a long run cannot lose its early records.
 *
 * On POSIX the child is a detached process-group leader. Cancellation sends
 * SIGTERM to the whole group, escalates to SIGKILL after `graceMs`, and waits
 * until both the direct child has closed and the group has no live processes
 * before resolving. That keeps a continuation from overlapping a cancelled
 * OMP run. Normal completion never signals leftover processes. Never rejects:
 * a spawn failure is reported through `error` on the returned facts.
 *
 * @param ctx - the plugin context (diagnostics only).
 * @param config - the resolved plugin config.
 * @param spec - argv, child cwd, environment, cancellation signal, and line sink.
 * @returns the child's exit facts and its retained stderr.
 */
function runOmpChild(ctx, config, spec) {
  const { argv, cwd, env = process.env, signal, onLine } = spec;
  return new Promise((resolve) => {
    const stderr = new TailBuffer(config.maxOutputBytes);
    const splitter = new LineSplitter(config.maxLineBytes);
    const safeLine = (line) => {
      try {
        onLine(line);
      } catch (error) {
        warn(ctx, 'could not project a child output line', error);
      }
    };
    const overflow = (bytes) => {
      warn(ctx, `dropping a ${bytes}-character output line (limit ${config.maxLineBytes})`, new Error('oversized line'));
    };
    let settled = false;
    let childClosed = false;
    let closeFacts;
    let terminationStarted = false;
    let polling = false;
    let killTimer;
    let pollTimer;

    const stopTimers = () => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      killTimer = undefined;
      pollTimer = undefined;
    };

    const settle = (facts) => {
      if (settled) return;
      settled = true;
      stopTimers();
      if (signal !== undefined) signal.removeEventListener('abort', terminate);
      try {
        splitter.flush(safeLine);
      } catch (error) {
        warn(ctx, 'could not flush the child output stream', error);
      }
      resolve({ ...facts, stderr: stderr.text(), aborted: signal?.aborted === true });
    };

    /** Wait for every process in a cancelled group to disappear. */
    const pollGroup = () => {
      if (settled || polling || !USE_PROCESS_GROUP) return;
      if (!processGroupAlive(child?.pid)) {
        if (childClosed) settle(closeFacts);
        return;
      }
      polling = true;
      const tick = () => {
        if (settled) return;
        if (!processGroupAlive(child?.pid)) {
          polling = false;
          if (childClosed) settle(closeFacts);
          return;
        }
        pollTimer = setTimeout(tick, GROUP_POLL_MS);
      };
      pollTimer = setTimeout(tick, GROUP_POLL_MS);
    };

    /** SIGTERM the group now, SIGKILL after the grace window. */
    const terminate = () => {
      if (settled || terminationStarted) return;
      terminationStarted = true;
      signalChildGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (settled) return;
        if (USE_PROCESS_GROUP) {
          if (processGroupAlive(child?.pid)) signalChildGroup(child, 'SIGKILL');
        } else {
          try {
            child?.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }, config.graceMs);
      killTimer.unref?.();
      pollGroup();
    };

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        detached: USE_PROCESS_GROUP,
      });
    } catch (error) {
      resolve({ exitCode: null, termSignal: null, error, stderr: '', aborted: signal?.aborted === true });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      try {
        splitter.push(chunk, safeLine, overflow);
      } catch (error) {
        warn(ctx, 'could not read the child output stream', error);
      }
    });
    child.stderr?.on('data', (chunk) => stderr.push(chunk));
    child.once('error', (error) => settle({ exitCode: null, termSignal: null, error }));
    child.once('close', (exitCode, termSignal) => {
      childClosed = true;
      closeFacts = { exitCode, termSignal, error: undefined };
      if (terminationStarted && USE_PROCESS_GROUP && processGroupAlive(child?.pid)) {
        pollGroup();
        return;
      }
      settle(closeFacts);
    });

    if (signal !== undefined) {
      if (signal.aborted) terminate();
      else signal.addEventListener('abort', terminate, { once: true });
    }
  });
}

/**
 * Describe a failed run: a spawn error, or a non-zero exit with its stderr.
 * @param run - the child's collected facts.
 * @returns the failure head and its capped diagnostic; or undefined for a
 *   clean or cancelled run.
 */
function failureOf(run) {
  if (run.aborted) return undefined;
  if (run.error !== undefined) {
    const head = `${PREFIX}: could not start the omp-dev child: ${errorMessage(run.error)}`;
    return { message: head, diagnostic: diagnosticText(head, run.stderr) };
  }
  if (run.exitCode === 0) return undefined;
  const term = typeof run.termSignal === 'string' ? ` (${run.termSignal})` : '';
  const head = run.exitCode === null ? `omp-dev exit code null${term}` : `omp-dev exit code ${run.exitCode}`;
  return { message: head, diagnostic: diagnosticText(head, run.stderr) };
}

/**
 * Combine every source of a run's final state: fatal session-event validation,
 * user cancellation, OMP's self-reported stop/error state, and the child
 * process exit status. An OMP process that exits 0 after an error message is
 * still an error; an aborted message without `agent_end` is still aborted.
 * @param run - the child's collected facts.
 * @param projector - the live projection state machine.
 * @returns the final stop reason and optional failure message/diagnostic.
 */
function outcomeOf(run, projector) {
  const sessionError = projector?.sessionError;
  if (sessionError !== undefined) {
    const head = errorMessage(sessionError);
    return {
      stopReason: 'error',
      failure: { message: head, diagnostic: diagnosticText(head, run.stderr) },
    };
  }
  if (run.aborted === true || projector?.aborted === true) {
    return { stopReason: 'aborted', failure: undefined };
  }
  const exitFailure = failureOf(run);
  const selfError = projector?.selfReportedError;
  if (exitFailure !== undefined && selfError !== undefined) {
    const head = `${exitFailure.message}; OMP error: ${selfError}`;
    return { stopReason: 'error', failure: { message: head, diagnostic: diagnosticText(head, run.stderr) } };
  }
  if (exitFailure !== undefined) {
    return { stopReason: 'error', failure: exitFailure };
  }
  if (selfError !== undefined) {
    const head = `OMP error: ${selfError}`;
    return { stopReason: 'error', failure: { message: head, diagnostic: diagnosticText(head, run.stderr) } };
  }
  return { stopReason: 'completed', failure: undefined };
}

/** The message-facing description of the `omp` tool. */
const TOOL_DESCRIPTION = [
  'Delegate a development task to the local OMP coding agent (`omp-dev`) and get its final answer back.',
  'OMP runs as a separate process with its own context: it reads and edits files, runs commands, and returns one answer, so use it for self-contained implementation, investigation, or review work that does not build on this conversation.',
  'OMP inherits the host user\'s filesystem and process permissions and has no OS sandbox; `cwd` is not a write boundary, so OMP can access anything the user can. For that reason only parent sessions in `danger-full-access` mode may use this tool; `workspace-write` and `read-only` sessions are refused.',
  'Each delegation also creates a real child session in DSH as the task starts, projected live: the task text, OMP\'s reasoning and replies with token usage, its tool calls and their results, one step per model call, and the run end state; that child session is read-only history.',
  'The result carries that child session\'s `session` id. To continue the same delegation with OMP\'s own memory of the earlier work, pass the id back as `session`; omit it to start a fresh delegation.',
  'A continuation must use the same working directory as the original delegation; start a new delegation to change directories.',
].join(' ');

/** The model-facing parameter schema of the `omp` tool. */
const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: 'The complete, self-contained task for OMP. OMP does not see this conversation, so include everything it needs.',
    },
    cwd: {
      type: 'string',
      description: 'Absolute working directory for the OMP run; it must exist. `cwd` is not a write boundary because OMP has no OS sandbox. Omit to use this session\'s working directory.',
    },
    label: {
      type: 'string',
      description: 'Short label for the child session shown in DSH\'s subagent list. Omit to use the first line of `prompt`, at most 60 characters.',
    },
    session: {
      type: 'string',
      description: 'Child session id returned by an earlier `omp` call. When set, the new task is appended to that same child session as a new turn and OMP continues its own earlier conversation; the working directory must stay the same. Omit it to start a fresh delegation.',
    },
  },
  required: ['prompt'],
  additionalProperties: false,
};

/** The canonical successful value of the `omp` tool. */
const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    output: { type: 'string' },
    childSessionId: { type: 'string' },
    session: { type: 'string' },
    logPath: { type: 'string' },
    stopReason: { type: 'string' },
    diagnostic: { type: 'string' },
  },
  required: ['output', 'childSessionId', 'session', 'logPath', 'stopReason'],
  additionalProperties: false,
};

/**
 * Render the tool value for the model: the answer, an optional diagnostic, and
 * the pointers it needs afterwards (the child session, the log, and how to
 * continue the same delegation).
 * @param _args - the (frozen) tool arguments.
 * @param value - the validated canonical value.
 * @returns one text block.
 */
function renderOmpResult(_args, value) {
  const lines = [value.output.trim() === '' ? '(omp produced no text)' : value.output];
  if (value.diagnostic !== undefined) lines.push(value.diagnostic);
  if (value.stopReason !== 'completed') lines.push(`omp run status: ${value.stopReason}`);
  const sessionId = value.session ?? value.childSessionId;
  lines.push(`subagent session: ${sessionId === '' ? '(not projected)' : sessionId}`);
  if (sessionId !== '') {
    lines.push(`to continue this delegation, pass session: ${sessionId}`);
  }
  lines.push(`full output: ${value.logPath === '' ? '(none)' : value.logPath}`);
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * Validate one required string tool argument.
 * @param value - the raw argument.
 * @param field - the field name, for the diagnostic.
 * @returns the non-empty string.
 */
function requiredToolText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${PREFIX}: \`${field}\` is required and must be a non-empty string`);
  }
  return value;
}

/**
 * Validate one optional string tool argument.
 * @param value - the raw argument.
 * @param field - the field name, for the diagnostic.
 * @returns the string, or undefined when absent/empty.
 */
function optionalToolText(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${PREFIX}: \`${field}\` must be a string`);
  return value;
}

/**
 * The default child label: the first non-empty line of the prompt. The length
 * cap is applied after {@link prefixedLabel} adds the configured prefix, so the
 * two together stay within {@link LABEL_MAX_CHARS}.
 * @param prompt - the task text.
 * @returns the untruncated first line.
 */
function defaultLabel(prompt) {
  return prompt.split('\n').map((part) => part.trim()).find((part) => part !== '') ?? '';
}

/**
 * Compose the label written to the child descriptor and the parent catalog row.
 * A prompt-derived label is capped at {@link LABEL_MAX_CHARS} including the
 * prefix; an explicit `label` argument keeps its previous uncapped behavior.
 * @param prefix - the configured `labelPrefix` (may be empty).
 * @param label - the parsed label (explicit argument or prompt first line).
 * @param cap - whether to apply the default-label length cap.
 * @returns the final label.
 */
function prefixedLabel(prefix, label, cap) {
  const composed = `${prefix}${label}`;
  return cap && composed.length > LABEL_MAX_CHARS ? composed.slice(0, LABEL_MAX_CHARS) : composed;
}

/**
 * Assert `cwd` can host the child: absolute (it doubles as the workspace
 * identity) and an existing directory (fail here with a clear message instead
 * of as an ambiguous spawn error).
 * @param cwd - the working directory.
 * @returns `cwd`, validated.
 */
async function assertUsableCwd(cwd) {
  if (typeof cwd !== 'string' || cwd === '') throw new Error(`${PREFIX}: child cwd is required`);
  if (!isAbsolute(cwd)) throw new Error(`${PREFIX}: child cwd must be absolute, got "${cwd}"`);
  let info;
  try {
    info = await stat(cwd);
  } catch (error) {
    throw new Error(`${PREFIX}: child cwd is not accessible: "${cwd}" (${errorMessage(error)})`);
  }
  if (!info.isDirectory()) throw new Error(`${PREFIX}: child cwd is not a directory: "${cwd}"`);
  return cwd;
}

/**
 * Resolve a path with `realpath`, falling back to the input when resolution
 * fails. Used to compare symlinked spellings of the same directory.
 * @param path - the path to resolve.
 * @returns the canonical path, or `path` itself.
 */
async function realPathOf(path) {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * Resolve the working directory for a run. A continuation keeps the stored
 * directory; an explicit `cwd` may only name the same directory after
 * `realpath` resolution, because OMP silently reuses an existing session's
 * original cwd even when given a different `--cwd`.
 * @param requestedCwd - the caller-supplied cwd, when present.
 * @param entry - the retained child-session entry for a continuation.
 * @param parentAgent - the calling agent (for a fresh delegation's default cwd).
 * @returns the validated cwd.
 */
async function resolveChildCwd(requestedCwd, entry, parentAgent) {
  if (entry === undefined) {
    return assertUsableCwd(requestedCwd ?? parentWorkingDirectory(parentAgent));
  }
  const entryCwd = await assertUsableCwd(entry.cwd);
  if (requestedCwd !== undefined) {
    const requested = await assertUsableCwd(requestedCwd);
    const [entryReal, requestedReal] = await Promise.all([realPathOf(entryCwd), realPathOf(requested)]);
    if (entryReal !== requestedReal) {
      throw new Error(`${PREFIX}: cannot continue session ${entry.session.id} with a different cwd (was "${entry.cwd}", got "${requestedCwd}"); start a new delegation to change directories`);
    }
  }
  return entryCwd;
}

/**
 * Create `sessionDir` and its `.locks` subdirectory at mode 700 without
 * touching any parent directory's permissions.
 * @param sessionDir - the configured OMP session directory.
 */
async function ensureSessionDir(sessionDir) {
  try {
    await mkdir(sessionDir, { recursive: true });
    await chmod(sessionDir, 0o700);
    const lockDir = join(sessionDir, SESSION_LOCK_DIR);
    await mkdir(lockDir, { recursive: true });
    await chmod(lockDir, 0o700);
  } catch (error) {
    throw new Error(`${PREFIX}: could not prepare the OMP session directory "${sessionDir}": ${errorMessage(error)}`);
  }
}

/**
 * Whether a PID names a live process. Only `ESRCH` means it is gone; other
 * errors (for example `EPERM`) conservatively count as alive.
 * @param pid - the PID to probe.
 * @returns true when the process exists.
 */
function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * Read an existing lock file's owner.
 * @param lockPath - the lock file path.
 * @returns `{ missing: true }` when the file disappeared, or `{ pid, startedAt }`.
 */
async function readLockOwner(lockPath) {
  let raw;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    throw new Error(`${PREFIX}: could not read the OMP session lock (${lockPath}): ${errorMessage(error)}`);
  }
  try {
    const parsed = JSON.parse(raw);
    const pid = parsed?.pid;
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('missing pid');
    return { pid, startedAt: parsed.startedAt };
  } catch (error) {
    throw new Error(`${PREFIX}: the OMP session lock is unreadable (${lockPath}): ${errorMessage(error)}; remove it manually if no OMP run is active`);
  }
}

/**
 * Atomically acquire the cross-process lock for one OMP session id. A live
 * owner is refused; a stale or unreadable lock is also refused and left in
 * place (fail closed), so two processes cannot reclaim the same lock and write
 * to one OMP session.
 * @param sessionDir - the OMP session directory.
 * @param ompSessionId - the internal OMP session id.
 * @returns the held lock handle (`{ path }`) for the caller's finally block.
 */
async function acquireSessionLock(sessionDir, ompSessionId) {
  const lockPath = join(sessionDir, SESSION_LOCK_DIR, `${ompSessionId}.lock`);
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let created = false;
    try {
      await writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      created = true;
      await chmod(lockPath, 0o600);
      return { path: lockPath };
    } catch (error) {
      if (created) {
        await rm(lockPath, { force: true }).catch(() => {});
        throw new Error(`${PREFIX}: could not set the OMP session lock mode (${lockPath}): ${errorMessage(error)}`);
      }
      if (error?.code !== 'EEXIST') {
        throw new Error(`${PREFIX}: could not create the OMP session lock (${lockPath}): ${errorMessage(error)}`);
      }
    }
    const owner = await readLockOwner(lockPath);
    if (owner.missing === true) continue;
    if (pidIsAlive(owner.pid)) {
      throw new Error(`${PREFIX}: OMP session ${ompSessionId} is already running in another process (pid ${owner.pid})`);
    }
    throw new Error(`${PREFIX}: stale OMP session lock at "${lockPath}" (pid ${owner.pid} is not running); confirm no OMP run is active, remove the lock file manually, then retry`);
  }
  throw new Error(`${PREFIX}: could not acquire the OMP session lock (${lockPath})`);
}

/**
 * Verify a continuation has exactly one stored session file before OMP runs.
 * OMP may silently recreate or pick arbitrarily among duplicates, so both zero
 * and multiple matches are refused with the filenames involved.
 * @param sessionDir - the OMP session directory.
 * @param ompSessionId - the internal OMP session id.
 */
async function assertResumableSessionFile(sessionDir, ompSessionId) {
  let entries;
  try {
    entries = await readdir(sessionDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`${PREFIX}: could not read the OMP session directory "${sessionDir}": ${errorMessage(error)}`);
  }
  const suffix = `_${ompSessionId}.jsonl`;
  const matches = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
  if (matches.length === 0) {
    throw new Error(`${PREFIX}: no stored OMP session file matching "*${suffix}" in "${sessionDir}"; cannot resume session ${ompSessionId} (start a new delegation instead)`);
  }
  if (matches.length > 1) {
    throw new Error(`${PREFIX}: multiple stored OMP session files match OMP session ${ompSessionId} in "${sessionDir}": ${matches.join(', ')}; remove the stale files manually before resuming`);
  }
}

/**
 * The calling agent, which owns the parent session this tool records into.
 * @param exec - the tool run context.
 * @returns the parent agent.
 */
function parentAgentOf(exec) {
  const agent = exec?.agent;
  if (agent === undefined || agent === null || agent.session === undefined || agent.session === null) {
    throw new Error(`${PREFIX}: the omp tool needs the calling parent agent (exec.agent) to record the child session; it is unavailable in this call`);
  }
  return agent;
}

/**
 * The parent's working directory, used when the call omits `cwd`.
 * @param agent - the parent agent.
 * @returns an absolute path.
 */
function parentWorkingDirectory(agent) {
  const cwd = agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
}

/**
 * Delegation depth for the child: the parent's own depth plus one. The
 * persisted header is the monotone floor; runtime options may deepen it.
 * @param agent - the parent agent.
 * @returns the child's non-negative depth.
 */
function delegationDepthOf(agent) {
  const persisted = agent?.session?.header?.delegationDepth;
  const runtime = agent?.options?.subagentDepth;
  const floor = Number.isSafeInteger(persisted) && persisted >= 0 ? persisted : 0;
  const extra = Number.isSafeInteger(runtime) && runtime >= 0 ? runtime : 0;
  return Math.max(floor, extra) + 1;
}

/**
 * Resolve one injected service without assuming the service exists.
 * @param ctx - the plugin context.
 * @param key - the context property name.
 * @returns the service, or undefined.
 */
function serviceOf(ctx, key) {
  const direct = ctx?.[key];
  if (direct !== undefined && direct !== null) return direct;
  return typeof ctx?.get === 'function' ? ctx.get(key) : undefined;
}

/**
 * Refuse every delegation unless the parent session is explicitly in
 * `danger-full-access` mode. OMP has no OS sandbox, so `workspace-write` and
 * `read-only` would otherwise be false promises. Every call checks the current
 * mode again, including continuations; there is no bypass switch.
 * @param ctx - the plugin context.
 * @param parentAgent - the calling parent agent.
 */
async function assertHostAccess(ctx, parentAgent) {
  const sandboxPolicy = serviceOf(ctx, 'sandboxPolicy');
  if (sandboxPolicy === undefined || sandboxPolicy === null || typeof sandboxPolicy.resolve !== 'function') {
    throw new Error(`${PREFIX}: cannot verify the parent session's sandbox mode because the sandboxPolicy service is unavailable; refusing to start OMP. ${HOST_ACCESS_HINT}`);
  }
  let scope;
  try {
    scope = await sandboxPolicy.resolve({ session: parentAgent.session });
  } catch (error) {
    throw new Error(`${PREFIX}: could not verify the parent session's sandbox mode (${errorMessage(error)}); refusing to start OMP. ${HOST_ACCESS_HINT}`);
  }
  const mode = isRecord(scope) ? scope.mode : undefined;
  if (!SANDBOX_MODES.has(mode)) {
    throw new Error(`${PREFIX}: the sandboxPolicy service returned an invalid mode (${String(mode)}); refusing to start OMP. ${HOST_ACCESS_HINT}`);
  }
  if (mode !== 'danger-full-access') {
    throw new Error(`${PREFIX}: the parent session is in "${mode}" mode; refusing to start OMP. ${HOST_ACCESS_HINT}`);
  }
}

/** An identified user message on the child's surface. */
function userMessageData(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * Append the child's opening events, before its process exists: the turn
 * bracket, the descriptor, and the task text. Throws on a rejected append so
 * the caller can abandon the whole child session.
 * @param session - the live child session.
 * @param input - label and task text.
 */
function appendOpening(session, input) {
  session.append('turn/start', { turn: 1 });
  session.append('subagent/descriptor', {
    version: DESCRIPTOR_VERSION,
    mode: 'one-shot',
    provider: PROVIDER,
    ...(input.label === '' ? {} : { label: input.label }),
  });
  session.append('user/message', userMessageData(input.prompt), { surfaceOp: 'append' });
}

/**
 * Append the parent's discovery row for a child that is about to start work.
 * @param parent - the parent session.
 * @param session - the child session.
 * @param label - the child's label.
 */
function appendCatalog(parent, session, label) {
  parent.append('subagent/catalog', {
    version: CATALOG_VERSION,
    childId: session.id,
    childCreatedAt: session.header.createdAt,
    mode: 'one-shot',
    label,
  });
}

/**
 * Create the durable child session for one run and publish it, before the
 * child process starts, so the task (and its catalog row) is visible while OMP
 * works.
 *
 * Order follows DSH 0.4: `sessionData.create` → `sessions.prepare(data, { mode:
 * 'create' })` → `data.flush()` → `sessions.enter` → `sessions.announce` →
 * append. The child stays live and detachable, and its caller-owned writable
 * data stays open after the run too, so a later call can append another turn to
 * the same durable log. Once entered, live events are stored by the backend's
 * `session/event` listener, so `data.flush()` must never be called again; the
 * data is closed when the plugin unloads.
 *
 * @param ctx - the plugin context.
 * @param input - child identity, parent agent, cwd, label, task text, and
 *   optional cancellation signal.
 * @returns the live child session plus the resources needed to release it.
 */
async function openChildSession(ctx, input) {
  const { childId, parentAgent, cwd, label, prompt, signal } = input;
  const sessions = serviceOf(ctx, 'sessions');
  const sessionData = serviceOf(ctx, 'sessionData');
  if (sessions === undefined || typeof sessions.prepare !== 'function') {
    throw new Error(`${PREFIX}: the sessions service is unavailable`);
  }
  if (sessionData === undefined || typeof sessionData.create !== 'function') {
    throw new Error(`${PREFIX}: the sessionData service is unavailable`);
  }
  const parent = parentAgent.session;
  throwIfAborted(signal);
  const data = await sessionData.create(childId, {
    cwd,
    parentSession: parent.id,
    origin: 'subagent',
    delegationDepth: delegationDepthOf(parentAgent),
  });
  let session;
  let detach;
  try {
    throwIfAborted(signal);
    session = sessions.prepare(data, { mode: 'create' });
    throwIfAborted(signal);
    await data.flush();
    throwIfAborted(signal);
    detach = sessions.enter(session);
    throwIfAborted(signal);
    sessions.announce(session);
    throwIfAborted(signal);
    appendOpening(session, { label, prompt });
    throwIfAborted(signal);
    appendCatalog(parent, session, label);
    throwIfAborted(signal);
  } catch (error) {
    await releaseChildSession(ctx, { data, detach });
    throw error;
  }
  return { sessions, session, parent, data, detach };
}

/**
 * Flush both sessions. Flushing is idempotent: it is the whole post-run step
 * for a retained child session (the writable data stays open for the next
 * turn) and the first half of {@link closeChildSession}.
 * @param ctx - the plugin context.
 * @param opened - the live sessions.
 */
async function flushChildSessions(ctx, opened) {
  const { sessions, session, parent } = opened;
  try {
    await sessions.flush(session);
  } catch (error) {
    warn(ctx, 'could not flush the child session', error);
  }
  try {
    await sessions.flush(parent);
  } catch (error) {
    warn(ctx, 'could not flush the parent session', error);
  }
}

/**
 * Detach a child from the store when it was entered, then close the
 * caller-owned writable data. Cleanup failures are warnings only so the caller
 * can preserve the primary error or finish unloading.
 * @param ctx - the plugin context.
 * @param opened - the data and optional detach capability to release.
 */
async function releaseChildSession(ctx, opened) {
  const { data, detach } = opened;
  if (detach !== undefined) {
    try {
      detach();
    } catch (error) {
      warn(ctx, 'could not detach the child session', error);
    }
  }
  try {
    await data.close();
  } catch (error) {
    warn(ctx, 'could not close the child session data', error);
  }
}

/**
 * Flush both sessions and release the child: detach first, then close the
 * caller-owned data, so the store does not keep a live session behind. Called
 * when the plugin unloads, on backfill completion, and when a session that was
 * just opened cannot be used.
 * @param ctx - the plugin context.
 * @param opened - what {@link openChildSession} (or a retained entry) returned.
 */
async function closeChildSession(ctx, opened) {
  await flushChildSessions(ctx, opened);
  await releaseChildSession(ctx, opened);
}

/**
 * The in-process registry of continuable child sessions: `childId → entry`.
 *
 * Reuse only works for a session this host process opened, so the entry keeps
 * the live session, its writable SessionData, the parent session, the next
 * free turn number, the working directory, the label, the parent session id
 * that owns it, and the OMP session id OMP itself continues from. An entry
 * stays claimed while its run is in flight, which is what makes a concurrent
 * reuse fail fast instead of interleaving two runs.
 */
class SessionRegistry {
  /** @type {Map<string, object>} */
  #entries = new Map();

  /**
   * Reserve one retained session for a run.
   * @param sessionId - the requested child session id, when the call supplied one.
   * @param parentSessionId - the calling parent session id.
   * @returns the entry, or undefined for a fresh delegation.
   */
  claim(sessionId, parentSessionId) {
    if (sessionId === undefined) return undefined;
    const entry = this.#entries.get(sessionId);
    if (entry === undefined) {
      throw new Error(`session ${sessionId} is not continuable in this host process; omit session to start a new one`);
    }
    if (entry.parentSessionId !== parentSessionId) {
      throw new Error(`session ${sessionId} belongs to another parent session (${entry.parentSessionId}); it cannot be continued from ${parentSessionId}`);
    }
    if (entry.running) {
      throw new Error(`session ${sessionId} is already running; wait for it to finish or start a new one`);
    }
    entry.running = true;
    return entry;
  }

  /**
   * Remember a freshly opened child session so a later call can continue it.
   * @param entry - the session resources plus the continuation state.
   * @returns `entry`.
   */
  retain(entry) {
    this.#entries.set(entry.session.id, entry);
    return entry;
  }

  /**
   * Forget one session (the entry itself must be released separately).
   * @param sessionId - the child session id.
   * @returns whether this call actually removed a retained entry.
   */
  release(sessionId) {
    return this.#entries.delete(sessionId);
  }

  /** @returns every retained entry. */
  all() {
    return [...this.#entries.values()];
  }
}

/**
 * Append a new turn to an already-open child session. The descriptor and the
 * parent's catalog row describe the delegation as a whole, so a continuation
 * adds only the turn bracket and the new task text.
 * @param ctx - the plugin context.
 * @param entry - the retained session.
 * @param input - the turn number and the new task text.
 * @returns the live session, or undefined when even `turn/start` was rejected.
 */
function resumeChildSession(ctx, entry, input) {
  try {
    entry.session.append('turn/start', { turn: input.turn });
  } catch (error) {
    warn(ctx, 'could not open a new turn on the reused child session; this run is not projected', error);
    return undefined;
  }
  try {
    entry.session.append('user/message', userMessageData(input.prompt), { surfaceOp: 'append' });
  } catch (error) {
    warn(ctx, 'could not append the reused task text to the child session', error);
  }
  return entry;
}

/**
 * The first line of the task, trimmed and cut for the compact log header.
 * @param prompt - the task text.
 * @returns at most {@link SUMMARY_PROMPT_MAX_CHARS} characters.
 */
function promptFirstLine(prompt) {
  const first = prompt.split('\n')[0].trim();
  const line = first === ''
    ? (prompt.split('\n').map((part) => part.trim()).find((part) => part !== '') ?? '')
    : first;
  return line.length > SUMMARY_PROMPT_MAX_CHARS ? line.slice(0, SUMMARY_PROMPT_MAX_CHARS) : line;
}

/**
 * Render the compact log written in `logMode: "summary"`: the task's first
 * line, the final answer, one line per tool, and one line of run facts.
 * @param input - answer, tool records, usage totals, stop reason, session id.
 * @returns the file contents.
 */
function summaryLogText(input) {
  const lines = [input.firstLine];
  const answer = input.answer.trimEnd();
  if (answer !== '') lines.push(answer);
  for (const tool of input.tools) {
    lines.push(`tool ${tool.name.replace(/\s+/g, ' ')} ${tool.durationMs}ms ${tool.isError ? 'error' : 'ok'}`);
  }
  const usage = input.usage === undefined
    ? 'usage none'
    : `usage input=${input.usage.input} output=${input.usage.output} cacheRead=${input.usage.cacheRead} cacheWrite=${input.usage.cacheWrite} reasoning=${input.usage.reasoning}`;
  lines.push(`${usage} stopReason=${input.stopReason} session=${input.sessionId === '' ? '(not projected)' : input.sessionId}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Write the compact log, degrading to a warning like every other bonus step.
 * @param ctx - the plugin context.
 * @param logPath - the target file.
 * @param input - what {@link summaryLogText} needs.
 * @returns whether the file was written.
 */
async function writeSummaryLog(ctx, logPath, input) {
  try {
    await writeFile(logPath, summaryLogText(input), { encoding: 'utf8', mode: 0o600 });
    await chmod(logPath, 0o600);
    return true;
  } catch (error) {
    warn(ctx, 'could not write the summary log', error);
    return false;
  }
}

/**
 * Run one delegation and stream its projection into a child session.
 *
 * Without `session` this opens a fresh child session (and a fresh OMP session,
 * which is still stored under `sessionDir` so it can be continued). With
 * `session` it appends a new turn to the same child session and asks OMP to
 * resume the same OMP session, keeping OMP's own conversation memory.
 *
 * Every call first verifies that the current parent session is in
 * `danger-full-access` mode, including continuations, before any child session
 * is opened or process is spawned.
 *
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config.
 * @param registry - the in-process continuable-session registry.
 * @param args - the model's tool arguments.
 * @param exec - the tool run context (`agent` and `signal`).
 * @param lifetimeSignal - aborts when the plugin unloads.
 * @returns the canonical tool value.
 */
async function executeOmp(ctx, config, registry, args, exec, lifetimeSignal) {
  const input = isRecord(args) ? args : {};
  const prompt = requiredToolText(input.prompt, 'prompt');
  const requestedLabel = optionalToolText(input.label, 'label');
  const requestedCwd = optionalToolText(input.cwd, 'cwd');
  const requestedSession = optionalToolText(input.session, 'session');
  const parentAgent = parentAgentOf(exec);
  const signal = exec?.signal;

  await assertHostAccess(ctx, parentAgent);

  // Claim before the first await, so a concurrent call for the same id sees
  // `running` and fails instead of interleaving two runs in one log.
  let entry = registry.claim(requestedSession, parentAgent.session.id);
  const continuing = entry !== undefined;
  let openedHere = false;
  let projection;
  let projector;
  let run;
  let json = false;
  // A continuation keeps its id even when this turn's projection is rejected,
  // so the caller can still pass it back later.
  let childSessionId = entry?.session.id ?? '';
  let logPath = '';
  let scratch;
  let lock;
  const turn = entry?.nextTurn ?? 1;

  try {
    const cwd = await resolveChildCwd(requestedCwd, entry, parentAgent);
    const cwdReal = await realPathOf(cwd);
    const childId = entry?.session.id ?? randomUUID();
    const ompSessionId = entry?.ompSessionId ?? randomUUID();
    const parsedLabel = requestedLabel ?? entry?.label ?? defaultLabel(prompt);
    // A continuation adds no descriptor or catalog row, so its retained label
    // is left untouched; a new row gets the configured prefix once.
    const label = entry === undefined
      ? prefixedLabel(config.labelPrefix, parsedLabel, requestedLabel === undefined)
      : parsedLabel;
    logPath = join(config.logDir, `${logStamp(new Date())}-${childId.slice(0, 8)}.log`);

    // Prepare the cross-process lock before opening a DSH session or spawning.
    // A continuation also verifies its stored OMP session file first.
    await ensureSessionDir(config.sessionDir);
    lock = await acquireSessionLock(config.sessionDir, ompSessionId);
    if (continuing) await assertResumableSessionFile(config.sessionDir, ompSessionId);

    scratch = await mkdtemp(join(tmpdir(), `${PREFIX}-`));
    await chmod(scratch, 0o700);
    const briefPath = join(scratch, 'brief.md');
    const childEnv = { ...process.env, TMPDIR: scratch };

    try {
      await writeFile(briefPath, prompt, 'utf8');
      try {
        await mkdir(config.logDir, { recursive: true, mode: 0o700 });
        await chmod(config.logDir, 0o700);
      } catch (error) {
        warn(ctx, 'could not create the log directory', error);
      }

      if (entry !== undefined) {
        // Continuation: the child session and OMP's own session stay the same.
        projection = resumeChildSession(ctx, entry, { turn, prompt });
      } else if (config.projection) {
        // The child session exists (and the parent can list it) before the
        // child process does; a rejected opening append abandons it entirely.
        try {
          const openSignal = combineSignals(signal, lifetimeSignal);
          const opened = await openChildSession(ctx, {
            childId,
            parentAgent,
            cwd,
            label,
            prompt,
            signal: openSignal,
          });
          if (openSignal?.aborted === true) {
            await closeChildSession(ctx, opened);
            throwIfAborted(openSignal);
          }
          projection = opened;
          openedHere = true;
          entry = registry.retain({
            sessions: projection.sessions,
            session: projection.session,
            parent: projection.parent,
            detach: projection.detach,
            data: projection.data,
            nextTurn: turn + 1,
            cwd,
            label,
            ompSessionId,
            parentSessionId: parentAgent.session.id,
            running: true,
          });
        } catch (error) {
          warn(ctx, 'session projection failed; the delegation result is unaffected', error);
        }
      }

      // Probe once for `--mode`; a wrapper without it still runs, in text mode.
      if (config.projection) {
        json = await probeJsonSupport(ctx, config, cwd, childEnv);
        if (!json) {
          warn(
            ctx,
            'the omp-dev wrapper does not advertise --mode; running in text mode, the session projection degrades to plain text',
            new Error('no --mode in the wrapper help'),
          );
        }
      }
      if (projection !== undefined) childSessionId = projection.session.id;

      const sessionAbort = new AbortController();
      projector = new ChildProjection({
        ctx,
        session: projection?.session,
        json,
        turn,
        maxOutputBytes: config.maxOutputBytes,
        provider: PROVIDER,
        model: config.model ?? 'omp',
        ompSessionId,
        cwd,
        cwdReal,
        onSessionError: () => sessionAbort.abort(new Error(`${PREFIX}: OMP session identity mismatch`)),
      });

      run = await runOmpChild(ctx, config, {
        argv: childArgv(config, {
          briefPath,
          cwd,
          logPath: config.logMode === 'full' ? logPath : undefined,
          json,
          ompSessionId,
          resume: continuing,
        }),
        cwd,
        env: childEnv,
        signal: combineSignals(signal, sessionAbort.signal),
        onLine: (line) => projector.acceptLine(line),
      });
    } catch (error) {
      // A session opened by this call must not stay live if the run never
      // started; a retained one is left untouched for a later attempt.
      if (projection !== undefined && openedHere) {
        const owned = entry === undefined || registry.release(projection.session.id);
        if (owned) await closeChildSession(ctx, projection);
        entry = undefined;
      }
      throw error;
    } finally {
      if (scratch !== undefined) {
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }

    const { stopReason, failure } = outcomeOf(run, projector);
    projector.finish({ stopReason, failureMessage: failure?.message });

    if (projection !== undefined) {
      await flushChildSessions(ctx, projection);
      if (entry !== undefined) entry.nextTurn = Math.max(entry.nextTurn, turn + 1);
    }

    let reportedLogPath = logPath;
    if (config.logMode === 'summary') {
      const written = await writeSummaryLog(ctx, logPath, {
        firstLine: promptFirstLine(prompt),
        answer: projector.finalText,
        tools: projector.tools,
        usage: projector.usage,
        stopReason,
        sessionId: childSessionId,
      });
      // `logPath` must name a file that was actually written.
      if (!written) reportedLogPath = '';
    }

    return {
      output: projector.finalText,
      childSessionId,
      session: childSessionId,
      logPath: reportedLogPath,
      stopReason,
      ...(failure === undefined ? {} : { diagnostic: failure.diagnostic }),
    };
  } finally {
    if (lock !== undefined) {
      await rm(lock.path, { force: true }).catch((error) => {
        warn(ctx, 'could not remove the OMP session lock', error);
      });
    }
    if (entry !== undefined) entry.running = false;
  }
}

/**
 * Build the `omp` tool definition. Registered as a plain object (not through
 * `defineTool`) so the plugin keeps its zero-dependency surface.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config.
 * @param registry - the in-process continuable-session registry.
 * @param lifetimeSignal - aborts when the plugin unloads.
 * @returns the registry-ready definition.
 */
function createOmpTool(ctx, config, registry, lifetimeSignal) {
  return {
    name: 'omp',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: renderOmpResult,
    },
    execute: (args, exec) => executeOmp(ctx, config, registry, args, exec, lifetimeSignal),
  };
}

/**
 * Validate one optional string config value.
 * @param field - the config field name, for the diagnostic.
 * @param value - the raw value; `undefined`, `null`, and `''` mean "absent".
 * @returns the value, or `undefined` when absent.
 */
function optionalText(field, value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new TypeError(`${PREFIX}: ${field} must be a string`);
  return value;
}

/**
 * Validate one required string config value.
 * @param field - the config field name, for the diagnostic.
 * @param value - the raw value; `undefined` and `null` select the fallback.
 * @param fallback - the default.
 * @returns the configured value or the fallback.
 */
function requiredText(field, value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${PREFIX}: ${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Validate one numeric config value: it bounds a teardown or drain wait, so
 * zero, negative, or non-finite would skip or wedge it.
 * @param field - the config field name, for the diagnostic.
 * @param value - the raw value; `undefined` and `null` select the fallback.
 * @param fallback - the default.
 * @returns the configured value or the fallback.
 */
function positiveNumber(field, value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${PREFIX}: ${field} must be a positive finite number`);
  }
  return value;
}

/**
 * Validate an optional command-line value that must not look like a flag or
 * carry control characters.
 * @param field - the config field name.
 * @param value - the raw value.
 * @returns the value, or undefined when absent.
 */
function optionalFlagValue(field, value) {
  const text = optionalText(field, value);
  if (text === undefined) return undefined;
  if (text.startsWith('-')) throw new TypeError(`${PREFIX}: ${field} must not start with "-"`);
  if (LABEL_PREFIX_CONTROL_CHARS.test(text)) {
    throw new TypeError(`${PREFIX}: ${field} must not contain control characters`);
  }
  return text;
}

/**
 * Validate the tool allow-list. Unlike model/thinking, an explicitly empty
 * tools string is an error rather than "use the default".
 * @param value - the raw config value.
 * @returns the configured list or the default list.
 */
function toolsValue(value) {
  if (value === undefined || value === null) return DEFAULT_TOOLS;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${PREFIX}: tools must be a non-empty string`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new TypeError(`${PREFIX}: tools must not contain newlines or NUL`);
  }
  return value;
}

/**
 * Apply defaults and validate the plugin config. Throws at mount time, so a
 * bad value is a load error rather than a surprise on the first delegation.
 * @param config - the raw config object from the profile.
 * @returns the resolved config.
 */
function resolveConfig(config) {
  const raw = isRecord(config) ? config : {};

  let args = [];
  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args)) throw new TypeError(`${PREFIX}: args must be an array of strings`);
    args = raw.args.map((arg, index) => {
      if (typeof arg !== 'string') throw new TypeError(`${PREFIX}: args[${index}] must be a string`);
      return arg;
    });
  }

  const projection = raw.projection === undefined || raw.projection === null ? true : raw.projection;
  if (typeof projection !== 'boolean') throw new TypeError(`${PREFIX}: projection must be a boolean`);

  const isolate = raw.isolate === undefined || raw.isolate === null ? true : raw.isolate;
  if (typeof isolate !== 'boolean') throw new TypeError(`${PREFIX}: isolate must be a boolean`);

  const projectInstructions = raw.projectInstructions === undefined || raw.projectInstructions === null
    ? false
    : raw.projectInstructions;
  if (typeof projectInstructions !== 'boolean') {
    throw new TypeError(`${PREFIX}: projectInstructions must be a boolean`);
  }

  const approvalMode = raw.approvalMode === undefined || raw.approvalMode === null
    ? DEFAULT_APPROVAL_MODE
    : raw.approvalMode;
  if (typeof approvalMode !== 'string' || !APPROVAL_MODES.has(approvalMode)) {
    throw new TypeError(`${PREFIX}: approvalMode must be one of: always-ask, always-ask-cached, write, yolo`);
  }

  const logMode = raw.logMode === undefined || raw.logMode === null ? 'summary' : raw.logMode;
  if (logMode !== 'summary' && logMode !== 'full') {
    throw new TypeError(`${PREFIX}: logMode must be "summary" or "full"`);
  }

  const labelPrefix = raw.labelPrefix === undefined || raw.labelPrefix === null
    ? DEFAULT_LABEL_PREFIX
    : raw.labelPrefix;
  if (typeof labelPrefix !== 'string') throw new TypeError(`${PREFIX}: labelPrefix must be a string`);
  if (LABEL_PREFIX_CONTROL_CHARS.test(labelPrefix)) {
    throw new TypeError(`${PREFIX}: labelPrefix must not contain control characters`);
  }

  const home = typeof process.env.HOME === 'string' && process.env.HOME !== '' ? process.env.HOME : homedir();

  return {
    command: requiredText('command', raw.command, DEFAULT_COMMAND),
    args,
    model: optionalFlagValue('model', raw.model),
    thinking: optionalFlagValue('thinking', raw.thinking),
    maxTime: optionalFlagValue('maxTime', raw.maxTime),
    tools: toolsValue(raw.tools),
    projection,
    approvalMode,
    isolate,
    projectInstructions,
    labelPrefix,
    logMode,
    logDir: requiredText('logDir', raw.logDir, join(home, DEFAULT_LOG_SUBDIR)),
    sessionDir: requiredText('sessionDir', raw.sessionDir, join(home, DEFAULT_SESSION_SUBDIR)),
    graceMs: positiveNumber('graceMs', raw.graceMs, DEFAULT_GRACE_MS),
    maxOutputBytes: positiveNumber('maxOutputBytes', raw.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES),
    maxLineBytes: positiveNumber('maxLineBytes', raw.maxLineBytes, MAX_LINE_BYTES),
  };
}

/**
 * Close every retained child session at unload: flush, detach, and close the
 * caller-owned writable data. A failed flush or close is only a warning;
 * unloading must not throw.
 * @param ctx - the plugin context.
 * @param registry - the in-process continuable-session registry.
 */
async function closeRetainedSessions(ctx, registry) {
  for (const entry of registry.all()) {
    if (!registry.release(entry.session.id)) continue;
    await closeChildSession(ctx, entry);
  }
}

/**
 * Register the `omp` tool with the tool registry.
 * @param ctx - the plugin context; `tools`, `sessions`, `sessionData`, and
 *   `sandboxPolicy` are injected.
 * @param config - the profile config (see README for the table).
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  const registry = new SessionRegistry();
  const lifetime = new AbortController();
  ctx.tools.register(createOmpTool(ctx, resolved, registry, lifetime.signal));
  // Retained child sessions stay live between delegations so a later call can
  // append a turn; release them when the plugin unloads. The lifetime signal
  // also lets an in-flight open finish its own cleanup instead of retaining a
  // session after unload.
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        lifetime.abort(new Error(`${PREFIX}: the plugin unloaded`));
        return closeRetainedSessions(ctx, registry);
      },
      `${PREFIX}: retained child sessions`,
    );
  }
}
