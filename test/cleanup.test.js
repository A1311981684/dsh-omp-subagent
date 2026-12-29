/**
 * Unit tests for `scripts/cleanup.mjs`.
 *
 * Each case builds its own `$HOME` under a scratch root and runs the script in
 * a child process with `HOME` overridden, so the real `~/.dsh` is never touched.
 * Old files are simulated with `utimes` instead of waiting.
 */
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const SCRIPT = fileURLToPath(new URL('../scripts/cleanup.mjs', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_A = '20260101T000000_11111111-2222-3333-4444-555555555555.jsonl';
const SESSION_B = '20260102T000000_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl';

let root = '';
let captureSequence = 0;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-cleanup-'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeHome(name) {
  return mkdtemp(join(root, `${name}-`));
}

async function makeLog(home, name, ageDays, size = 128) {
  const dir = join(home, '.dsh', 'omp-logs');
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, 'x'.repeat(size), 'utf8');
  const when = new Date(Date.now() - ageDays * DAY_MS);
  await utimes(path, when, when);
  return path;
}

async function makeSession(home, name, ageDays, size = 128) {
  const dir = join(home, '.dsh', 'omp-sessions');
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, 's'.repeat(size), 'utf8');
  const when = new Date(Date.now() - ageDays * DAY_MS);
  await utimes(path, when, when);
  return path;
}

function run(args, home) {
  captureSequence += 1;
  const outPath = join(home, `capture-${captureSequence}.out`);
  const errPath = join(home, `capture-${captureSequence}.err`);
  const outFd = openSync(outPath, 'w');
  const errFd = openSync(errPath, 'w');
  let result;
  try {
    result = spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, HOME: home },
      stdio: ['ignore', outFd, errFd],
    });
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: readFileSync(outPath, 'utf8'),
    stderr: readFileSync(errPath, 'utf8'),
  };
}

test('cleanup --dry-run：只列不删，按 --days 筛选 omp-logs', async () => {
  const home = await makeHome('dry');
  const oldPath = await makeLog(home, 'old.log', 30, 4096);
  const freshPath = await makeLog(home, 'fresh.log', 0, 16);

  const result = run(['--days', '14', '--dry-run'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /old\.log/);
  assert.match(result.stdout, /omp-logs: would delete 1 file/);
  assert.match(result.stdout, /dry run/i);
  assert.doesNotMatch(result.stdout, /fresh\.log/);
  assert.equal(existsSync(oldPath), true, '--dry-run must not delete');
  assert.equal(existsSync(freshPath), true);
});

test('cleanup：删除过期 omp-logs、保留新日志并报出数量', async () => {
  const home = await makeHome('delete');
  const oldPath = await makeLog(home, 'old.log', 30, 2048);
  const newPath = await makeLog(home, 'new.log', 0, 16);

  const result = run(['--days', '14'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /omp-logs: deleted 1 file/);
  assert.equal(existsSync(oldPath), false);
  assert.equal(existsSync(newPath), true);
});

test('cleanup --days：0 天把所有日志文件都算作候选', async () => {
  const home = await makeHome('days');
  await makeLog(home, 'a.log', 30);
  await makeLog(home, 'b.log', 5);

  const older = run(['--days', '10', '--dry-run'], home);
  assert.match(older.stdout, /would delete 1 file/);
  assert.match(older.stdout, /a\.log/);

  const everything = run(['--days', '0', '--dry-run'], home);
  assert.match(everything.stdout, /would delete 2 file/);
});

test('cleanup --sessions：只列 omp-sessions 顶层旧会话文件，不删除并给出注意事项', async () => {
  const home = await makeHome('sessions');
  const oldPath = await makeSession(home, SESSION_A, 30, 2048);
  const freshPath = await makeSession(home, SESSION_B, 0, 16);
  const otherPath = await makeSession(home, 'notes.txt', 30, 16);
  const nestedDir = join(home, '.dsh', 'omp-sessions', 'nested');
  await mkdir(nestedDir, { recursive: true });
  const nestedPath = join(nestedDir, SESSION_A);
  await writeFile(nestedPath, 'nested', 'utf8');
  const when = new Date(Date.now() - 30 * DAY_MS);
  await utimes(nestedPath, when, when);
  const locksDir = join(home, '.dsh', 'omp-sessions', '.locks');
  await mkdir(locksDir, { recursive: true });
  const lockPath = join(locksDir, 'old-omp-session.lock');
  await writeFile(lockPath, '{"pid":1}', 'utf8');
  await utimes(lockPath, when, when);
  const lockNestedSession = join(locksDir, SESSION_A);
  await writeFile(lockNestedSession, 'lock-dir-file', 'utf8');
  await utimes(lockNestedSession, when, when);

  const result = run(['--days', '14', '--sessions'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(SESSION_A.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(result.stdout, new RegExp(SESSION_B.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(result.stdout, /notes\.txt/);
  assert.doesNotMatch(result.stdout, /nested/);
  assert.doesNotMatch(result.stdout, /\.locks/);
  assert.doesNotMatch(result.stdout, /old-omp-session\.lock/);
  assert.match(result.stdout, /omp-sessions: 1 candidate/);
  assert.match(result.stdout, /not deleted/);
  assert.match(result.stdout, /out-of-band/);
  assert.match(result.stdout, /stop DSH and any OMP process/);
  assert.equal(existsSync(oldPath), true, '--sessions must never delete');
  assert.equal(existsSync(freshPath), true);
  assert.equal(existsSync(otherPath), true);
  assert.equal(existsSync(nestedPath), true);
  assert.equal(existsSync(lockPath), true);
  assert.equal(existsSync(lockNestedSession), true);
});

test('cleanup --sessions：新会话不算候选', async () => {
  const home = await makeHome('sessions-fresh');
  await makeSession(home, SESSION_B, 0, 16);

  const result = run(['--days', '14', '--sessions'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /omp-sessions: nothing older than 14 day\(s\)/);
  assert.doesNotMatch(result.stdout, new RegExp(SESSION_B.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('cleanup：缺少目录时正常退出，--help 正常，参数错误时报错', async () => {
  const home = await makeHome('missing');
  const result = run([], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /omp-logs: .* not found/);

  const sessions = run(['--sessions'], home);
  assert.equal(sessions.status, 0, sessions.stderr);
  assert.match(sessions.stdout, /omp-sessions: .* not found/);

  const help = run(['--help'], home);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--sessions/);
  assert.match(help.stdout, /--dry-run/);

  const bad = run(['--days', 'soon'], home);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--days needs a non-negative integer/);

  const unknown = run(['--nope'], home);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown argument/);
});
