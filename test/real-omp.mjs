/**
 * Opt-in end-to-end check for the bundled `bin/omp-dev` wrapper and the real
 * local OMP CLI.
 *
 * Run it directly: `node test/real-omp.mjs`. It is NOT part of `node --test`
 * and exits as a no-op when `NODE_TEST_CONTEXT` is set, so CI never spends a
 * model call.
 *
 * The script uses one throwaway workspace and session directory and performs
 * three rounds:
 *
 * 1. create `first.txt` and run a shell command through OMP;
 * 2. `--resume` the same OMP session and ask for a token that only existed in
 *    the first conversation (it was never written to a file);
 * 3. start a fresh session that runs `sleep 60`, wait for the bash tool to
 *    start, cancel the whole process group, then `--resume` that same session.
 *
 * The real wrapper is exercised as-is: isolation, API-key import, session
 * storage, fixed rules, and the delegation record all stay in the normal path.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const OMP_DEV = fileURLToPath(new URL('../bin/omp-dev', import.meta.url));
const USE_PROCESS_GROUP = process.platform !== 'win32';
const NORMAL_TIMEOUT_MS = 300_000;
const TOOL_START_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 5_000;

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

function keepTail(previous, chunk, maxBytes = 65_536) {
  const merged = previous + chunk;
  return merged.length > maxBytes ? merged.slice(-maxBytes) : merged;
}

function processGroupAlive(pid) {
  if (!USE_PROCESS_GROUP || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function signalGroup(child, signal) {
  if (!USE_PROCESS_GROUP || !Number.isInteger(child.pid) || child.pid <= 0) {
    try { child.kill(signal); } catch { /* already gone */ }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  }
}

function assistantText(record) {
  if (record?.type !== 'message_end' || record.message?.role !== 'assistant') return '';
  const content = Array.isArray(record.message.content) ? record.message.content : [];
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trimEnd();
}

/** Start one wrapper process and return its close result plus a group-cancel handle. */
function startWrapper(args, options = {}) {
  const child = spawn(OMP_DEV, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: USE_PROCESS_GROUP,
  });
  const decoder = new StringDecoder('utf8');
  const records = [];
  const nonJson = [];
  let buffer = '';
  let finalText = '';
  let stderr = '';
  let settled = false;
  let closeResolve;
  const closed = new Promise((resolve) => { closeResolve = resolve; });

  const consumeLine = (line) => {
    if (line.trim() === '') return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      nonJson.push(line);
      return;
    }
    if (record === null || typeof record !== 'object' || typeof record.type !== 'string') {
      nonJson.push(line);
      return;
    }
    records.push(record);
    const text = assistantText(record);
    if (text.trim() !== '') finalText = text;
    try {
      options.onRecord?.(record);
    } catch {
      /* a diagnostic callback must not break the run */
    }
  };

  const finish = (result) => {
    if (settled) return;
    settled = true;
    closeResolve({
      ...result,
      records,
      finalText: finalText !== '' ? finalText : nonJson.join('\n').trimEnd(),
      stderr,
    });
  };

  child.stdout?.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      consumeLine(buffer.slice(0, index).replace(/\r$/, ''));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  });
  child.stderr?.on('data', (chunk) => {
    stderr = keepTail(stderr, chunk.toString('utf8'));
  });
  child.once('error', (error) => finish({ status: null, signal: null, error }));
  child.once('close', (status, signal) => {
    buffer += decoder.end();
    if (buffer !== '') consumeLine(buffer.replace(/\r$/, ''));
    finish({ status, signal, error: undefined });
  });

  let termination;
  const terminate = () => {
    if (termination !== undefined) return termination;
    termination = (async () => {
      signalGroup(child, 'SIGTERM');
      const exited = await raceTimeout(closed.then(() => true), CANCEL_GRACE_MS, false);
      if (!exited || (USE_PROCESS_GROUP && processGroupAlive(child.pid))) {
        signalGroup(child, 'SIGKILL');
      }
      const closedAfterKill = await raceTimeout(closed.then(() => true), 5_000, false);
      if (!closedAfterKill) throw new Error(`wrapper process ${child.pid} did not close after SIGKILL`);
      const deadline = Date.now() + 5_000;
      while (USE_PROCESS_GROUP && processGroupAlive(child.pid) && Date.now() < deadline) {
        await sleep(25);
      }
      if (USE_PROCESS_GROUP && processGroupAlive(child.pid)) {
        throw new Error(`wrapper process group ${child.pid} is still alive after cancellation`);
      }
      return closed;
    })();
    return termination;
  };

  return { child, closed, terminate };
}

async function runToCompletion(args, options = {}) {
  const run = startWrapper(args, options);
  const timeoutMs = options.timeoutMs ?? NORMAL_TIMEOUT_MS;
  const outcome = await raceTimeout(
    run.closed.then((result) => ({ kind: 'done', result })),
    timeoutMs,
    { kind: 'timeout' },
  );
  if (outcome.kind === 'timeout') {
    await run.terminate();
    throw new Error(`omp-dev timed out after ${timeoutMs}ms (${args.join(' ')})`);
  }
  return outcome.result;
}

async function waitFor(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${description}`);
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
        found.push({ pid: Number(entry), command: raw.split('\0').filter(Boolean).join(' ') });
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
        return match === null ? undefined : { pid: Number(match[1]), command: match[2] };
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

function assertCompleted(result, label) {
  if (result.error !== undefined) throw new Error(`${label}: could not start omp-dev: ${errorMessage(result.error)}`);
  if (result.status !== 0) {
    throw new Error(`${label}: omp-dev exited with ${result.status ?? result.signal}\n${result.stderr}`);
  }
  if (result.records.length === 0) {
    throw new Error(`${label}: OMP did not emit a JSON event stream\n${result.stderr}`);
  }
}

async function writeBrief(root, name, text) {
  const path = join(root, name);
  await writeFile(path, text, { encoding: 'utf8', mode: 0o600 });
  return path;
}

async function main() {
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    console.log('real-omp: 当前在 node --test 下运行，跳过（直接跑 node test/real-omp.mjs）');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-real-'));
  const work = join(root, 'work');
  const sessionDir = join(root, 'sessions');
  const scratch = join(root, 'tmp');
  await mkdir(work, { recursive: true });
  await mkdir(scratch, { recursive: true });
  const env = {
    ...process.env,
    TMPDIR: scratch,
    OMP_DEV_SESSION_DIR: sessionDir,
    OMP_DEV_RECORD_DIR: join(root, 'records'),
  };

  try {
    const token = `real-token-${randomUUID()}`;
    const firstSession = randomUUID();
    const firstBrief = await writeBrief(root, 'round1.md', [
      'Work only in the current working directory.',
      `Remember this exact token for the next turn: ${token}`,
      'Do not write this token to any file.',
      'Create a file named first.txt containing exactly OMP_REAL_OK (no trailing newline).',
      'Then use the bash tool to run `wc -c first.txt` and reply with exactly FIRST_DONE.',
    ].join('\n'));
    const first = await runToCompletion([
      '--brief', firstBrief,
      '--cwd', work,
      '--session-id', firstSession,
      '--session-dir', sessionDir,
      '--mode', 'json',
    ], { cwd: work, env });
    assertCompleted(first, 'round 1');
    const firstFile = (await readFile(join(work, 'first.txt'), 'utf8')).trim();
    if (firstFile !== 'OMP_REAL_OK') {
      throw new Error(`round 1: first.txt contains ${JSON.stringify(firstFile)}, expected OMP_REAL_OK`);
    }
    if (!first.records.some((record) => record.type === 'tool_execution_end' && record.toolName === 'bash')) {
      throw new Error('round 1: OMP did not execute a bash tool call');
    }
    console.log('real-omp: round 1 OK (file created and bash command executed)');

    const secondBrief = await writeBrief(root, 'round2.md', [
      'Do not read any files and do not run any tools.',
      'Reply with exactly the token I asked you to remember in the previous turn, and nothing else.',
    ].join('\n'));
    const second = await runToCompletion([
      '--brief', secondBrief,
      '--cwd', work,
      '--resume', firstSession,
      '--session-dir', sessionDir,
      '--mode', 'json',
    ], { cwd: work, env });
    assertCompleted(second, 'round 2');
    if (!second.finalText.includes(token)) {
      throw new Error(`round 2: resumed session did not answer the remembered token; got: ${JSON.stringify(second.finalText)}`);
    }
    console.log('real-omp: round 2 OK (--resume remembered the first-turn token)');

    const thirdSession = randomUUID();
    const cancelMarker = `real-cancel-${randomUUID()}`;
    const thirdBrief = await writeBrief(root, 'round3.md', [
      'Use the bash tool to run this exact command and wait for it to finish:',
      `bash -c 'exec -a ${cancelMarker} sleep 60'`,
      'Do not do anything else until it finishes.',
    ].join('\n'));
    let bashStarted = false;
    const thirdRun = startWrapper([
      '--brief', thirdBrief,
      '--cwd', work,
      '--session-id', thirdSession,
      '--session-dir', sessionDir,
      '--mode', 'json',
    ], {
      cwd: work,
      env,
      onRecord(record) {
        if (record.type === 'tool_execution_start' && record.toolName === 'bash') bashStarted = true;
        if (record.type === 'message_end' && record.message?.role === 'assistant'
          && Array.isArray(record.message.content)
          && record.message.content.some((block) => block?.type === 'toolCall' && block.name === 'bash')) {
          bashStarted = true;
        }
      },
    });
    try {
      await waitFor(() => bashStarted, TOOL_START_TIMEOUT_MS, 'the bash tool to start');
      const sleepProcesses = await waitForProcesses([cancelMarker], 5_000);
      if (sleepProcesses.length === 0) {
        throw new Error('round 3: the sleep command did not appear in the process table');
      }
    } catch (error) {
      await thirdRun.terminate();
      throw error;
    }
    const cancelled = await thirdRun.terminate();
    if (cancelled.error !== undefined) throw new Error(`round 3 cancellation failed: ${errorMessage(cancelled.error)}`);

    const leftover = await waitForNoProcesses([cancelMarker, thirdSession], 3_000);
    if (leftover.length > 0) {
      throw new Error(`round 3: processes stayed alive after cancellation: ${leftover.map((entry) => `${entry.pid}:${entry.command}`).join('; ')}`);
    }
    console.log('real-omp: round 3 OK (sleep tool started, process group cancelled cleanly)');

    const resumeBrief = await writeBrief(root, 'round4.md', [
      'Do not use any tools.',
      'Reply with exactly OMP_RESUME_AFTER_CANCEL and nothing else.',
    ].join('\n'));
    const resumed = await runToCompletion([
      '--brief', resumeBrief,
      '--cwd', work,
      '--resume', thirdSession,
      '--session-dir', sessionDir,
      '--mode', 'json',
    ], { cwd: work, env });
    assertCompleted(resumed, 'round 4');
    if (!resumed.finalText.includes('OMP_RESUME_AFTER_CANCEL')) {
      throw new Error(`round 4: resumed session did not answer after cancellation; got: ${JSON.stringify(resumed.finalText)}`);
    }
    console.log('real-omp: round 4 OK (same session resumed after cancellation)');
    console.log('real-omp: OK');
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

try {
  await main();
} catch (error) {
  console.error(`real-omp: FAILED: ${errorMessage(error)}`);
  process.exitCode = 1;
}
