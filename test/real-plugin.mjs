/**
 * Opt-in end-to-end check for the real `omp` tool against the real local OMP CLI.
 *
 * Run it directly: `node test/real-plugin.mjs`. It is NOT part of `node --test`
 * and exits as a no-op when `NODE_TEST_CONTEXT` is set, so CI never spends a
 * model call.
 *
 * A fake DSH context provides `tools`, `sessions`, `sessionData`, and
 * `sandboxPolicy` while the real plugin runs the bundled `bin/omp-dev` wrapper
 * and real OMP. The first delegation asks OMP to remember a random token and
 * run `sleep 60` through the bash tool; after observing the projected bash
 * `tool/call`, the script aborts the tool call, verifies `stopReason:
 * 'aborted'`, scans the process table for the token and session ids, and then
 * resumes the same child session and asks for the remembered token.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../lib/index.js';

const NORMAL_TIMEOUT_MS = 300_000;
const TOOL_START_TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function raceTimeout(promise, timeoutMs, timeoutValue) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeoutValue), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function fakeHeader(id, meta = {}) {
  return { version: 4, id, createdAt: 1_760_000_000_000, isSeeded: false, ...meta };
}

function makeSession(header) {
  const events = [];
  return {
    id: header.id,
    header,
    events,
    snapshotEvents() {
      return structuredClone(events);
    },
    append(type, data, options) {
      events.push({
        type,
        data: structuredClone(data),
        ...(options === undefined ? {} : { opts: structuredClone(options) }),
      });
      return { type, data, seq: events.length - 1 };
    },
  };
}

class FakeSessionData {
  constructor() {
    this.created = [];
    this.flushed = [];
    this.closed = [];
  }

  async create(id, meta) {
    const header = fakeHeader(id, meta);
    const service = this;
    const data = {
      header,
      snapshotEvents() {
        return [];
      },
      async flush() {
        service.flushed.push(id);
      },
      async close() {
        service.closed.push(id);
      },
    };
    this.created.push({ id, meta, header, data });
    return data;
  }
}

class FakeSessions {
  constructor() {
    this.prepared = [];
    this.entered = [];
    this.announced = [];
    this.detached = [];
    this.flushes = [];
  }

  prepare(data, options) {
    if (data === null || typeof data !== 'object' || data.header === undefined) {
      throw new TypeError('sessions.prepare expects writable SessionData');
    }
    if (options?.mode !== 'create') {
      throw new TypeError("sessions.prepare requires { mode: 'create' }");
    }
    const session = makeSession(data.header);
    this.prepared.push({ id: data.header.id, data, options, session });
    return session;
  }

  enter(session) {
    this.entered.push(session);
    return () => {
      this.detached.push(session);
    };
  }

  announce(session) {
    this.announced.push(session);
  }

  async flush(session) {
    this.flushes.push(session.id);
    return true;
  }
}

async function readCommandLines() {
  try {
    const entries = await readdir('/proc');
    const found = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const raw = await readFile(`/proc/${entry}/cmdline`, 'utf8');
        if (raw === '') continue;
        const args = raw.split('\0').filter(Boolean);
        found.push({ pid: Number(entry), args, command: args.join(' ') });
      } catch {
        /* the process exited while scanning */
      }
    }
    return found;
  } catch {
    const result = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    if (result.error !== undefined || typeof result.stdout !== 'string') return null;
    return result.stdout.split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => {
        const match = /^(\d+)\s+(.*)$/.exec(line);
        if (match === null) return undefined;
        return { pid: Number(match[1]), args: match[2].split(/\s+/), command: match[2] };
      })
      .filter((entry) => entry !== undefined);
  }
}

async function findProcesses(needles) {
  const processes = await readCommandLines();
  if (processes === null) return [];
  return processes.filter((entry) => entry.pid !== process.pid
    && needles.some((needle) => needle !== '' && entry.command.includes(needle)));
}

async function waitForProcesses(needles, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let found = [];
  while (Date.now() < deadline) {
    found = await findProcesses(needles);
    if (found.length > 0) return found;
    await sleep(50);
  }
  return found;
}

async function waitForNoProcesses(needles, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let found = await findProcesses(needles);
  while (found.length > 0 && Date.now() < deadline) {
    await sleep(50);
    found = await findProcesses(needles);
  }
  return found;
}

function sessionIdsFromProcesses(processes, sessionDir) {
  const ids = new Set();
  for (const entry of processes ?? []) {
    if (!entry.args.includes(sessionDir)) continue;
    for (let index = 0; index < entry.args.length - 1; index += 1) {
      if (entry.args[index] === '--session-id' || entry.args[index] === '--resume' || entry.args[index] === '--session') {
        ids.add(entry.args[index + 1]);
      }
    }
  }
  return [...ids];
}

function hasBashToolCall(sessions) {
  if (sessions.prepared.length === 0) return false;
  const session = sessions.prepared[0].session;
  return session.events.some((event) => event.type === 'tool/call'
    && event.data?.name === 'bash'
    && String(event.data?.arguments ?? '').includes('sleep'));
}

async function main() {
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    console.log('real-plugin: 当前在 node --test 下运行，跳过（直接跑 node test/real-plugin.mjs）');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-real-plugin-'));
  const work = join(root, 'work');
  const logDir = join(root, 'logs');
  const sessionDir = join(root, 'sessions');
  await mkdir(work, { recursive: true });

  const previousRecordDir = process.env.OMP_DEV_RECORD_DIR;
  const previousSessionDir = process.env.OMP_DEV_SESSION_DIR;
  process.env.OMP_DEV_RECORD_DIR = join(root, 'records');
  process.env.OMP_DEV_SESSION_DIR = sessionDir;

  const sessions = new FakeSessions();
  const sessionData = new FakeSessionData();
  const parent = makeSession(fakeHeader('real-plugin-parent', { cwd: work, delegationDepth: 0 }));
  const agent = { id: parent.id, session: parent, options: {} };
  const warnings = [];
  let definition;
  const disposers = [];
  const ctx = {
    logger: { warn: (...parts) => warnings.push(parts.join(' ')) },
    tools: {
      register(candidate) {
        definition = candidate;
        return () => {};
      },
    },
    sessions,
    sessionData,
    sandboxPolicy: {
      async resolve({ session }) {
        if (session !== parent) throw new Error('unexpected parent session');
        return { mode: 'danger-full-access', workspaceRoot: work };
      },
    },
    effect(callback) {
      disposers.push(callback());
    },
  };

  let controller;
  let firstPromise;
  try {
    apply(ctx, { logDir, sessionDir, graceMs: 2_000 });
    if (definition === undefined) throw new Error('apply did not register the omp tool');

    const token = `real-plugin-token-${randomUUID()}`;
    const cancelMarker = `real-plugin-cancel-${randomUUID()}`;
    const firstPrompt = [
      'Work only in the current working directory.',
      `Remember this exact token for the next turn: ${token}`,
      'Do not write this token to any file.',
      'Use the bash tool to run this exact command and wait for it to finish:',
      `bash -c 'exec -a ${cancelMarker} sleep 60'`,
      'Do not do anything else until it finishes.',
    ].join('\n');

    controller = new AbortController();
    let firstSettled = false;
    firstPromise = definition.execute({ prompt: firstPrompt }, {
      agent,
      signal: controller.signal,
      callId: 'real-plugin-1',
    }).then((value) => {
      firstSettled = true;
      return { kind: 'value', value };
    }, (error) => {
      firstSettled = true;
      return { kind: 'error', error };
    });

    const toolDeadline = Date.now() + TOOL_START_TIMEOUT_MS;
    while (Date.now() < toolDeadline) {
      if (hasBashToolCall(sessions)) break;
      if (firstSettled) {
        const outcome = await firstPromise;
        const why = outcome.kind === 'error'
          ? errorMessage(outcome.error)
          : `stopReason=${outcome.value.stopReason}`;
        throw new Error(`first delegation finished before the bash tool call was observed (${why})`);
      }
      await sleep(50);
    }
    if (!hasBashToolCall(sessions)) {
      throw new Error(`timed out after ${TOOL_START_TIMEOUT_MS}ms waiting for the projected bash tool call`);
    }

    const runningProcesses = await waitForProcesses([cancelMarker], 5_000);
    if (runningProcesses.length === 0) {
      throw new Error('the bash sleep command did not appear in the process table');
    }
    const observedProcesses = await readCommandLines();
    const observedSessionIds = sessionIdsFromProcesses(observedProcesses, sessionDir);
    const childSessionId = sessions.prepared[0].session.id;

    controller.abort();
    const firstOutcome = await firstPromise;
    if (firstOutcome.kind === 'error') throw firstOutcome.error;
    const first = firstOutcome.value;
    if (first.stopReason !== 'aborted') {
      throw new Error(`expected stopReason aborted after cancellation, got ${JSON.stringify(first.stopReason)}`);
    }
    if (first.session !== childSessionId) {
      throw new Error(`tool returned session ${first.session}, expected ${childSessionId}`);
    }

    const needles = [token, cancelMarker, childSessionId, ...observedSessionIds];
    const leftover = await waitForNoProcesses(needles, 5_000);
    if (leftover.length > 0) {
      throw new Error(`processes survived cancellation: ${leftover.map((entry) => `${entry.pid}:${entry.command}`).join('; ')}`);
    }
    console.log('real-plugin: cancel OK (stopReason=aborted, process group and session ids gone)');

    const resumeController = new AbortController();
    const resumePromise = definition.execute({
      prompt: 'Do not use any tools. Reply with exactly the token I asked you to remember in the previous turn, and nothing else.',
      session: childSessionId,
    }, {
      agent,
      signal: resumeController.signal,
      callId: 'real-plugin-2',
    });
    const resumeOutcome = await raceTimeout(
      resumePromise.then((value) => ({ kind: 'value', value }), (error) => ({ kind: 'error', error })),
      NORMAL_TIMEOUT_MS,
      { kind: 'timeout' },
    );
    if (resumeOutcome.kind === 'timeout') {
      resumeController.abort();
      await resumePromise.catch(() => {});
      throw new Error(`resumed delegation timed out after ${NORMAL_TIMEOUT_MS}ms`);
    }
    if (resumeOutcome.kind === 'error') throw resumeOutcome.error;
    const resumed = resumeOutcome.value;
    if (resumed.stopReason !== 'completed') {
      throw new Error(`resumed delegation failed: stopReason=${resumed.stopReason}\n${resumed.diagnostic ?? ''}`);
    }
    if (!resumed.output.includes(token)) {
      throw new Error(`resumed session did not answer the remembered token; got: ${JSON.stringify(resumed.output)}`);
    }
    if (resumed.session !== childSessionId) {
      throw new Error(`resume returned session ${resumed.session}, expected ${childSessionId}`);
    }
    console.log('real-plugin: resume OK (same child session remembered the token)');
    console.log('real-plugin: OK');
  } finally {
    controller?.abort();
    if (firstPromise !== undefined) await firstPromise.catch(() => {});
    for (const dispose of disposers) {
      try {
        await dispose();
      } catch {
        /* cleanup failures are only warnings in the plugin */
      }
    }
    if (previousRecordDir === undefined) delete process.env.OMP_DEV_RECORD_DIR;
    else process.env.OMP_DEV_RECORD_DIR = previousRecordDir;
    if (previousSessionDir === undefined) delete process.env.OMP_DEV_SESSION_DIR;
    else process.env.OMP_DEV_SESSION_DIR = previousSessionDir;
    if (warnings.length > 0) {
      for (const warning of warnings) console.error(`[logger] ${warning}`);
    }
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

try {
  await main();
} catch (error) {
  console.error(`real-plugin: FAILED: ${errorMessage(error)}`);
  process.exitCode = 1;
}
