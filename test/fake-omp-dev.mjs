#!/usr/bin/env node
/**
 * A stand-in for `omp-dev` used by the plugin unit tests.
 *
 * The plugin probes the wrapper with `--help` before every projected run and
 * only asks for `--mode json` when the help text mentions it. A copy whose file
 * name contains `old` or `no-mode` advertises text only; other copies advertise
 * JSON. No brief is read on the help path.
 *
 * The plugin writes the delegation brief to a scratch file and passes it as
 * `--brief`. This fixture reads brief directives:
 *
 * - `FIXTURE <path>` — JSON knobs: stdout, stdoutEarly, stderr, exitCode,
 *   delayMs, ignoreTerm, runCounterFile, spawnGrandchild, grandchildPidFile,
 *   grandchildIgnoreTerm, grandchildDelayMs, scratchMarkerRecord;
 * - `RECORD <path>` — writes `{ argv, cwd, brief, pid, env }`.
 *
 * `scratchMarkerRecord` creates a fake credential/agent marker under TMPDIR and
 * records its path, so a cancellation test can prove the plugin deletes the
 * whole scratch tree after the process group is gone.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Write synchronously so stdout/stderr stay reliable even under strict sandboxes. */
function writeAll(fd, text) {
  if (typeof text !== 'string' || text === '') return;
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      if (error?.code === 'EPIPE') return;
      if (error?.code === 'EAGAIN') {
        Atomics.wait(sleeper, 0, 0, 1);
        continue;
      }
      throw error;
    }
  }
}

const args = process.argv.slice(2);
const startedAt = Date.now();

if (args.includes('--help') || args.includes('-h')) {
  const supportsMode = !/old|no-mode/.test(basename(import.meta.filename));
  writeAll(1, supportsMode
    ? 'Usage: omp-dev --brief <file|-> [--mode text|json] [--log <file>]\n'
    : 'Usage: omp-dev --brief <file|-> [--log <file>]\n');
  process.exit(0);
}

const flagValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const sessionId = flagValue('--session-id') ?? flagValue('--resume');
const sessionDir = flagValue('--session-dir');
const cwdFromArgs = flagValue('--cwd') ?? process.cwd();
const jsonEscaped = (value) => JSON.stringify(value).slice(1, -1);
const renderOutput = (value) => {
  if (typeof value !== 'string') return value;
  let rendered = value;
  if (sessionId !== undefined) rendered = rendered.replaceAll('__OMP_SESSION_ID__', jsonEscaped(sessionId));
  if (cwdFromArgs !== undefined) rendered = rendered.replaceAll('__OMP_CWD__', jsonEscaped(cwdFromArgs));
  return rendered;
};
const briefPath = flagValue('--brief');
const brief = briefPath === undefined ? '' : readFileSync(briefPath, 'utf8');
const directive = (name) => brief
  .split('\n')
  .map((line) => line.trim())
  .find((line) => line.startsWith(`${name} `));
const trimmed = (name) => {
  const line = directive(name);
  return line === undefined ? undefined : line.slice(name.length + 1).trim();
};
const fixturePath = trimmed('FIXTURE');
const recordPath = trimmed('RECORD');
const fixture = fixturePath === undefined || fixturePath === ''
  ? {}
  : JSON.parse(readFileSync(fixturePath, 'utf8'));

if (fixture.ignoreTerm === true) process.on('SIGTERM', () => {});

if (fixture.createSessionFile !== false) {
  const freshId = flagValue('--session-id');
  if (freshId !== undefined && freshId !== '' && sessionDir !== undefined && sessionDir !== '') {
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `20260101T000000_${freshId}.jsonl`);
    appendFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: freshId, cwd: cwdFromArgs })}\n`);
  }
}

if (typeof fixture.runCounterFile === 'string' && fixture.runCounterFile !== '') {
  appendFileSync(fixture.runCounterFile, `${JSON.stringify({
    at: startedAt,
    pid: process.pid,
    argv: args,
  })}\n`);
}

if (typeof fixture.scratchMarkerRecord === 'string' && fixture.scratchMarkerRecord !== '') {
  const tempRoot = process.env.TMPDIR || '/tmp';
  const marker = join(tempRoot, 'omp-dev-state-fake', 'agent', 'auth-marker');
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, 'fake-credential-marker', { mode: 0o600 });
  writeFileSync(fixture.scratchMarkerRecord, JSON.stringify({ marker, tempRoot }), 'utf8');
}

if (recordPath !== undefined && recordPath !== '') {
  writeFileSync(recordPath, JSON.stringify({
    argv: args,
    cwd: process.cwd(),
    brief,
    pid: process.pid,
    startedAt,
    env: {
      TMPDIR: process.env.TMPDIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    },
  }));
}

let grandchild;
if (fixture.spawnGrandchild === true) {
  const code = [
    fixture.grandchildIgnoreTerm === true ? "process.on('SIGTERM', () => {});" : '',
    `setTimeout(() => {}, ${Number.isFinite(fixture.grandchildDelayMs) ? fixture.grandchildDelayMs : 60_000});`,
    typeof fixture.grandchildReadyFile === 'string' && fixture.grandchildReadyFile !== ''
      ? `require('node:fs').writeFileSync(${JSON.stringify(fixture.grandchildReadyFile)}, 'ready');`
      : '',
  ].filter((line) => line !== '').join('\n');
  grandchild = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  if (typeof fixture.grandchildPidFile === 'string' && fixture.grandchildPidFile !== '') {
    writeFileSync(fixture.grandchildPidFile, String(grandchild.pid));
  }
}

if (typeof fixture.stdoutEarly === 'string') writeAll(1, renderOutput(fixture.stdoutEarly));

let finished = false;
const finish = () => {
  if (finished) return;
  finished = true;
  if (typeof fixture.stdout === 'string') writeAll(1, renderOutput(fixture.stdout));
  if (typeof fixture.stderr === 'string') writeAll(2, fixture.stderr);
  process.exitCode = typeof fixture.exitCode === 'number' ? fixture.exitCode : 0;
};

const delayMs = typeof fixture.delayMs === 'number' ? fixture.delayMs : 0;
if (delayMs > 0) setTimeout(finish, delayMs);
else if (!grandchild) finish();
else setTimeout(() => {}, 60_000);

process.on('exit', () => {
  if (grandchild && !grandchild.killed) {
    try { grandchild.unref(); } catch { /* parent exit only; grandchild stays in the group */ }
  }
});
