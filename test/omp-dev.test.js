/**
 * Unit tests for the bundled `bin/omp-dev` wrapper.
 *
 * The wrapper runs with a fake OMP binary that records its argv, environment,
 * agent-directory contents, and imported credentials. No real OMP process or
 * model call is involved.
 */
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { closeSync, existsSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const WRAPPER = fileURLToPath(new URL('../bin/omp-dev', import.meta.url));
const RULES = fileURLToPath(new URL('../rules/OMP-DEV-RULES.md', import.meta.url));

const API_KEY = 'test-api-key-not-real';
const API_KEY_WITH_REFRESH = 'test-api-key-with-refresh-not-real';
const OAUTH_ACCESS = 'test-oauth-access-not-real';
const OAUTH_REFRESH = 'test-oauth-refresh-not-real';
const DEFAULT_TOOLS = 'read,bash,edit,write,grep,glob,todo,wait';

let root = '';
let fakeOmp = '';
let brief = '';
let emptyBrief = '';
let sourceAgent = '';
let tempRoot = '';
let sequence = 0;

const fakeOmpSource = `#!/usr/bin/env node
import { appendFileSync, readFileSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const sleeper = new Int32Array(new SharedArrayBuffer(4));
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
const recordInvocation = (kind) => {
  if (process.env.FAKE_OMP_INVOCATIONS) {
    appendFileSync(process.env.FAKE_OMP_INVOCATIONS, JSON.stringify({
      kind,
      args,
      cwd: process.cwd(),
      agentDir: process.env.PI_CODING_AGENT_DIR || null,
      ompProfile: process.env.OMP_PROFILE || null,
      agentSessionDir: process.env.PI_CODING_AGENT_SESSION_DIR || null,
      configDir: process.env.PI_CONFIG_DIR || null,
      providerKey: process.env.DEEPSEEK_API_KEY || null,
      tmpdir: process.env.TMPDIR ?? null,
    }) + '\\n');
  }
};

if (args[0] === 'auth' && args[1] === 'export') {
  recordInvocation('export');
  if (process.env.FAKE_OMP_EXPORT_STDERR) writeAll(2, process.env.FAKE_OMP_EXPORT_STDERR);
  if (process.env.FAKE_OMP_EXPORT_FAIL === '1') process.exit(1);
  writeAll(1, process.env.FAKE_OMP_EXPORT_JSON ?? '{"version":1,"credentials":[]}');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'import') {
  recordInvocation('import');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (process.env.FAKE_OMP_IMPORT_OUT) writeFileSync(process.env.FAKE_OMP_IMPORT_OUT, raw, 'utf8');
  if (process.env.FAKE_OMP_IMPORT_NOISE === '1') {
    writeAll(1, 'import-stdout-noise\\n');
    writeAll(2, 'import-stderr-noise\\n');
  }
  if (process.env.FAKE_OMP_IMPORT_FAIL === '1') process.exit(1);
  process.exit(0);
}

recordInvocation('run');
if (process.env.FAKE_OMP_ARGS_FILE) {
  writeFileSync(process.env.FAKE_OMP_ARGS_FILE, JSON.stringify(args), 'utf8');
}
if (process.env.FAKE_OMP_PROMPT_FILE) {
  writeFileSync(process.env.FAKE_OMP_PROMPT_FILE, args[args.length - 1] ?? '', 'utf8');
}
if (process.env.FAKE_OMP_AGENT_SNAPSHOT) {
  const dir = process.env.PI_CODING_AGENT_DIR;
  const files = readdirSync(dir).sort();
  const contents = {};
  for (const file of files) {
    if (file.endsWith('.yml')) contents[file] = readFileSync(join(dir, file), 'utf8');
  }
  writeFileSync(process.env.FAKE_OMP_AGENT_SNAPSHOT, JSON.stringify({ dir, files, contents }), 'utf8');
}
if (process.env.FAKE_OMP_CONFIG_SNAPSHOT) {
  const configs = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== '--config') continue;
    const path = args[index + 1];
    let content = null;
    let stateFiles = null;
    try {
      content = readFileSync(path, 'utf8');
      stateFiles = readdirSync(dirname(path)).sort();
    } catch {
      // a user-supplied --config path may not exist in this fake
    }
    configs.push({ path, content, stateFiles });
  }
  writeFileSync(process.env.FAKE_OMP_CONFIG_SNAPSHOT, JSON.stringify(configs), 'utf8');
}
if (process.env.FAKE_OMP_RUN_STDERR) writeAll(2, process.env.FAKE_OMP_RUN_STDERR);
if (process.env.FAKE_OMP_RUN_STDOUT) writeAll(1, process.env.FAKE_OMP_RUN_STDOUT);
process.exit(0);
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-wrapper-'));
  tempRoot = join(root, 'tmp');
  await mkdir(tempRoot, { recursive: true });
  fakeOmp = join(root, 'fake-omp.mjs');
  await writeFile(fakeOmp, fakeOmpSource, 'utf8');
  await chmod(fakeOmp, 0o755);

  brief = join(root, 'brief.md');
  await writeFile(brief, 'Fix one bug\n', 'utf8');
  emptyBrief = join(root, 'empty-brief.md');
  await writeFile(emptyBrief, '  \n\t\n', 'utf8');

  sourceAgent = join(root, 'source-agent');
  await mkdir(join(sourceAgent, 'sessions'), { recursive: true });
  await writeFile(join(sourceAgent, 'config.yml'), 'model: test-model-from-config\n', 'utf8');
  await writeFile(join(sourceAgent, 'models.yml'), 'models: []\n', 'utf8');
  await writeFile(join(sourceAgent, 'APPEND_SYSTEM.md'), 'GLOBAL_PROMPT_MUST_NOT_COPY\n', 'utf8');
  await writeFile(join(sourceAgent, 'agent.db'), 'fake-agent-db\n', 'utf8');
  await writeFile(join(sourceAgent, 'sessions', 'stored.jsonl'), '{"type":"session"}\n', 'utf8');
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

function standardEnv(extraEnv = {}) {
  return {
    ...process.env,
    HOME: root,
    TMPDIR: tempRoot,
    OMP_BIN: fakeOmp,
    OMP_DEV_AGENT_DIR: sourceAgent,
    OMP_DEV_RECORD_DIR: join(root, 'records'),
    OMP_DEV_RULES: '',
    OMP_DEV_MODEL: '',
    OMP_DEV_TOOLS: '',
    OMP_DEV_APPROVAL_MODE: '',
    OMP_DEV_SESSION_DIR: '',
    PI_CODING_AGENT_DIR: '',
    ...extraEnv,
  };
}

/**
 * Run a command with file-backed stdio. This is equivalent to piping in a
 * normal environment, but stays reliable when Node's pipe writes are restricted
 * by an outer sandbox (and avoids spawnSync(input) waiting on a closed pipe).
 */
async function spawnCapture(command, args, options = {}) {
  sequence += 1;
  const outPath = join(root, `capture-${sequence}.out`);
  const errPath = join(root, `capture-${sequence}.err`);
  const inPath = options.input === undefined ? undefined : join(root, `capture-${sequence}.in`);
  if (inPath !== undefined) await writeFile(inPath, options.input, 'utf8');
  const outFd = openSync(outPath, 'w');
  const errFd = openSync(errPath, 'w');
  const inFd = inPath === undefined ? 'ignore' : openSync(inPath, 'r');
  let result;
  try {
    result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [inFd, outFd, errFd],
      timeout: options.timeout,
    });
  } finally {
    if (inFd !== 'ignore') closeSync(inFd);
    closeSync(outFd);
    closeSync(errFd);
  }
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: await readFile(outPath, 'utf8'),
    stderr: await readFile(errPath, 'utf8'),
  };
}

async function runWrapper(extra = [], options = {}) {
  sequence += 1;
  const invocations = join(root, `invocations-${sequence}.jsonl`);
  const argsFile = join(root, `omp-args-${sequence}.txt`);
  const promptFile = join(root, `omp-prompt-${sequence}.txt`);
  const configSnapshotFile = join(root, `omp-configs-${sequence}.json`);
  const env = standardEnv({
    FAKE_OMP_INVOCATIONS: invocations,
    FAKE_OMP_ARGS_FILE: argsFile,
    FAKE_OMP_PROMPT_FILE: promptFile,
    FAKE_OMP_CONFIG_SNAPSHOT: configSnapshotFile,
    ...(options.env ?? {}),
  });
  const result = await spawnCapture('bash', [WRAPPER, '--brief', options.brief ?? brief, '--cwd', options.cwd ?? root, ...extra], {
    cwd: root,
    env,
    input: options.input,
  });
  const invocationsText = existsSync(invocations) ? await readFile(invocations, 'utf8') : '';
  const records = invocationsText.trim() === ''
    ? []
    : invocationsText.trimEnd().split('\n').map((line) => JSON.parse(line));
  const argsText = existsSync(argsFile) ? await readFile(argsFile, 'utf8') : '';
  const args = argsText.trim() === '' ? [] : JSON.parse(argsText);
  const promptText = existsSync(promptFile) ? await readFile(promptFile, 'utf8') : '';
  const configs = existsSync(configSnapshotFile)
    ? JSON.parse(await readFile(configSnapshotFile, 'utf8'))
    : [];
  return {
    result,
    records,
    args,
    prompt: promptText,
    configs,
    argsFile,
    promptFile,
    invocations,
  };
}

function flagValue(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

test('默认隔离运行：argv 顺序、默认工具/审批、session 目录 700、配置复制与凭据过滤', async () => {
  const sessionDir = join(root, 'sessions-default');
  const importFile = join(root, 'imported.json');
  const snapshotFile = join(root, 'agent-snapshot.json');
  const isolatedLog = join(root, 'isolated-logs', 'run.log');
  const authExport = JSON.stringify({
    version: 1,
    credentials: [
      { provider: 'fake-provider', credential: { type: 'api_key', key: API_KEY } },
      { provider: 'fake-provider', credential: { type: 'oauth', access: OAUTH_ACCESS, refresh: OAUTH_REFRESH } },
      { provider: 'fake-provider-2', credential: { type: 'api_key', key: API_KEY_WITH_REFRESH, refresh: OAUTH_REFRESH } },
    ],
  });
  const { result, records, args, prompt, configs } = await runWrapper(
    ['--session-id', 'session-abc', '--session-dir', sessionDir, '--log', isolatedLog],
    {
      env: {
        FAKE_OMP_EXPORT_JSON: authExport,
        FAKE_OMP_EXPORT_STDERR: 'export-warning-must-be-hidden\n',
        FAKE_OMP_IMPORT_OUT: importFile,
        FAKE_OMP_IMPORT_NOISE: '1',
        FAKE_OMP_AGENT_SNAPSHOT: snapshotFile,
        FAKE_OMP_RUN_STDOUT: 'ok\n',
        FAKE_OMP_RUN_STDERR: 'Working...\n',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'ok\n', 'stdout must stay clean');
  assert.equal(result.stderr, 'Working...\n', 'stderr stays separate and import/export noise is hidden');
  const overlayPath = configs[0].path;
  assert.deepEqual(args, [
    '-p', '--cwd', root, '--untrusted-project',
    '--session-id', 'session-abc', '--session-dir', sessionDir,
    '--no-tools', '--tools', DEFAULT_TOOLS,
    '--no-skills', '--no-rules', '--no-extensions', '--no-lsp',
    '--approval-mode', 'yolo',
    '--config', overlayPath,
    prompt,
  ]);
  assert.equal(args.includes('--no-context-files'), false);
  assert.equal(configs.length, 1, 'only the built-in overlay config is passed by default');
  assert.equal(configs[0].content, 'update:\n  auto: false\nautolearn:\n  enabled: false\n');
  assert.deepEqual(configs[0].stateFiles, ['agent', 'overlay.yml'], 'isolated state holds only overlay and temp agent');
  assert.equal(existsSync(dirname(overlayPath)), false, 'wrapper EXIT trap removes the state directory');

  const rules = await readFile(RULES, 'utf8');
  assert.ok(prompt.startsWith(rules.trimEnd()), 'fixed rules are prepended');
  assert.equal(prompt.includes('# 项目说明文件'), false, 'no project notes exist in this cwd');
  assert.match(prompt, /# 本次任务\n\nFix one bug/);
  assert.equal((await stat(sessionDir)).mode & 0o777, 0o700);

  const run = records.find((record) => record.kind === 'run');
  const exportCall = records.find((record) => record.kind === 'export');
  const importCall = records.find((record) => record.kind === 'import');
  assert.ok(run && exportCall && importCall);
  assert.equal(run.cwd, root);
  assert.equal(exportCall.agentDir, sourceAgent, 'export reads the source agent directory');
  assert.equal(importCall.agentDir, run.agentDir, 'import writes the isolated agent directory');
  assert.notEqual(run.agentDir, sourceAgent);
  assert.ok(run.agentDir.startsWith(tempRoot), 'throwaway agent dir lives under the child TMPDIR');
  assert.equal(existsSync(dirname(run.agentDir)), false, 'wrapper EXIT trap removes the state directory');

  const snapshot = JSON.parse(await readFile(snapshotFile, 'utf8'));
  assert.deepEqual(snapshot.files, ['config.yml', 'models.yml']);
  assert.equal(snapshot.contents['config.yml'], 'model: test-model-from-config\n');
  assert.equal(snapshot.contents['models.yml'], 'models: []\n');
  assert.equal(snapshot.files.includes('APPEND_SYSTEM.md'), false);
  assert.equal(snapshot.files.includes('agent.db'), false);

  const imported = JSON.parse(await readFile(importFile, 'utf8'));
  assert.equal(imported.version, 1);
  assert.deepEqual(imported.credentials, [
    { provider: 'fake-provider', credential: { type: 'api_key', key: API_KEY } },
  ]);
  const combined = `${result.stdout}\n${result.stderr}`;
  const logText = await readFile(isolatedLog, 'utf8');
  const recordText = await readFile(join(root, 'records', 'omp-delegations.log'), 'utf8');
  for (const secret of [API_KEY, API_KEY_WITH_REFRESH, OAUTH_ACCESS, OAUTH_REFRESH]) {
    assert.equal(combined.includes(secret), false, 'output must not contain credentials');
    assert.equal(logText.includes(secret), false, 'log must not contain credentials');
    assert.equal(recordText.includes(secret), false, 'record must not contain credentials');
  }
  assert.equal((await stat(isolatedLog)).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, 'records', 'omp-delegations.log'))).mode & 0o777, 0o600);

  const sourceFiles = (await readdir(sourceAgent)).sort();
  assert.deepEqual(sourceFiles, ['APPEND_SYSTEM.md', 'agent.db', 'config.yml', 'models.yml', 'sessions']);
  assert.equal(await readFile(join(sourceAgent, 'config.yml'), 'utf8'), 'model: test-model-from-config\n');
});

test('OMP_DEV_AGENT_DIR 未设置时从 PI_CODING_AGENT_DIR 取源目录，且覆盖前已捕获', async () => {
  const snapshotFile = join(root, 'agent-snapshot-fallback.json');
  const { result, records } = await runWrapper(['--session-id', 'session-fallback'], {
    env: {
      OMP_DEV_AGENT_DIR: '',
      PI_CODING_AGENT_DIR: sourceAgent,
      FAKE_OMP_AGENT_SNAPSHOT: snapshotFile,
      FAKE_OMP_RUN_STDOUT: 'fallback-ok\n',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'fallback-ok\n');
  const run = records.find((record) => record.kind === 'run');
  const exportCall = records.find((record) => record.kind === 'export');
  assert.ok(run && exportCall);
  assert.equal(exportCall.agentDir, sourceAgent);
  assert.notEqual(run.agentDir, sourceAgent);
  assert.ok(run.agentDir.startsWith(tempRoot));
  const snapshot = JSON.parse(await readFile(snapshotFile, 'utf8'));
  assert.deepEqual(snapshot.files, ['config.yml', 'models.yml']);
  assert.equal(snapshot.files.includes('APPEND_SYSTEM.md'), false);
});

test('模式与参数：json/model/thinking/max-time/tools/approval/config 按固定顺序转发', async () => {
  const sessionDir = join(root, 'sessions-custom');
  const customCwd = join(root, 'work-dir');
  const configOne = join(root, 'overlay-one.yml');
  const configTwo = join(root, 'overlay-two.yml');
  await mkdir(sessionDir, { recursive: true });
  await mkdir(customCwd, { recursive: true });
  await writeFile(configOne, 'first: true\n', 'utf8');
  await writeFile(configTwo, 'second: true\n', 'utf8');
  await chmod(sessionDir, 0o755);
  const { result, records, args, prompt, configs } = await runWrapper([
    '--mode', 'json',
    '--model', 'test-model',
    '--thinking', 'high',
    '--max-time', '5m',
    '--tools', 'read,bash',
    '--approval-mode', 'write',
    '--config', configOne,
    '--config', configTwo,
    '--resume', 'session-resume',
    '--session-dir', sessionDir,
  ], { cwd: customCwd, env: { FAKE_OMP_RUN_STDOUT: '{"type":"agent_end"}\n' } });

  assert.equal(result.status, 0, result.stderr);
  const overlayPath = configs[0].path;
  assert.deepEqual(args, [
    '-p', '--cwd', customCwd, '--untrusted-project',
    '--resume', 'session-resume', '--session-dir', sessionDir,
    '--no-tools', '--tools', 'read,bash',
    '--no-skills', '--no-rules', '--no-extensions', '--no-lsp',
    '--approval-mode', 'write',
    '--mode', 'json',
    '--model', 'test-model',
    '--thinking', 'high',
    '--max-time', '5m',
    '--config', overlayPath,
    '--config', configOne,
    '--config', configTwo,
    prompt,
  ]);
  assert.equal(configs.length, 3);
  assert.equal(configs[0].path, overlayPath);
  assert.equal(configs[0].content, 'update:\n  auto: false\nautolearn:\n  enabled: false\n');
  assert.equal(configs[1].path, configOne);
  assert.equal(configs[1].content, 'first: true\n');
  assert.equal(configs[2].path, configTwo);
  assert.equal(configs[2].content, 'second: true\n');
  assert.equal(args.includes('--session-id'), false, 'resume must not use --session-id');
  assert.equal((await stat(sessionDir)).mode & 0o777, 0o700, 'existing session dir is tightened to 700');
  assert.equal(records.find((record) => record.kind === 'run').cwd, customCwd);
});

test('默认 session 目录：--session-id 未给 --session-dir 时用 $HOME/.dsh/omp-sessions；无 session 参数用 --no-session', async () => {
  const withSession = await runWrapper(['--session-id', 'session-def'], { env: { FAKE_OMP_RUN_STDOUT: 'ok\n' } });
  assert.equal(withSession.result.status, 0, withSession.result.stderr);
  assert.equal(flagValue(withSession.args, '--session-dir'), join(root, '.dsh', 'omp-sessions'));
  assert.equal(withSession.args.includes('--no-session'), false);
  assert.equal((await stat(join(root, '.dsh', 'omp-sessions'))).mode & 0o777, 0o700);

  const withoutSession = await runWrapper([], { env: { FAKE_OMP_RUN_STDOUT: 'ok\n' } });
  assert.equal(withoutSession.result.status, 0, withoutSession.result.stderr);
  assert.ok(withoutSession.args.includes('--no-session'));
  assert.equal(withoutSession.args.includes('--session-id'), false);
  assert.equal(withoutSession.args.includes('--resume'), false);
  assert.equal(withoutSession.args.includes('--session-dir'), false);
});

test('环境变量默认值：OMP_DEV_MODEL/TOOLS/APPROVAL_MODE 可覆盖默认参数', async () => {
  const { result, args } = await runWrapper(['--session-id', 'session-env'], {
    env: {
      OMP_DEV_MODEL: 'env-model',
      OMP_DEV_TOOLS: 'read',
      OMP_DEV_APPROVAL_MODE: 'always-ask-cached',
      FAKE_OMP_RUN_STDOUT: 'ok\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(flagValue(args, '--model'), 'env-model');
  assert.equal(flagValue(args, '--tools'), 'read');
  assert.equal(flagValue(args, '--approval-mode'), 'always-ask-cached');
});

test('--log：stdout/stderr 分路，日志包含两路且权限 600', async () => {
  const logPath = join(root, 'logs', 'run.log');
  const { result } = await runWrapper(['--log', logPath, '--session-id', 'session-log'], {
    env: {
      FAKE_OMP_RUN_STDOUT: 'stdout-only-line\n',
      FAKE_OMP_RUN_STDERR: 'stderr-only-line\n',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'stdout-only-line\n', 'stderr must not leak into stdout');
  assert.equal(result.stderr, 'stderr-only-line\n', 'stdout must not leak into stderr');
  const log = await readFile(logPath, 'utf8');
  assert.match(log, /stdout-only-line/);
  assert.match(log, /stderr-only-line/);
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
});

test('凭据导入失败：只打一行通用 stderr 警告，任务继续执行', async () => {
  const { result } = await runWrapper(['--session-id', 'session-warning'], {
    env: {
      FAKE_OMP_EXPORT_JSON: JSON.stringify({ version: 1, credentials: [{ provider: 'p', credential: { type: 'api_key', key: API_KEY } }] }),
      FAKE_OMP_IMPORT_FAIL: '1',
      FAKE_OMP_IMPORT_NOISE: '1',
      FAKE_OMP_RUN_STDOUT: 'still-ok\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'still-ok\n');
  const lines = result.stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /warning: could not import API-key credentials/);
  assert.equal(result.stderr.includes(API_KEY), false);
});

test('凭据导出失败：只打一行通用 stderr 警告，任务继续执行', async () => {
  const { result } = await runWrapper(['--session-id', 'session-export-warning'], {
    env: {
      FAKE_OMP_EXPORT_FAIL: '1',
      FAKE_OMP_EXPORT_STDERR: 'export-secret-warning-must-be-hidden\n',
      FAKE_OMP_IMPORT_NOISE: '1',
      FAKE_OMP_RUN_STDOUT: 'still-ok\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'still-ok\n');
  const lines = result.stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /warning: could not import API-key credentials/);
  assert.equal(result.stderr.includes('export-secret-warning-must-be-hidden'), false);
});

test('凭据过滤：没有 api_key 时只导入空列表，不导入 oauth 或带 refresh 的条目', async () => {
  const importFile = join(root, 'imported-oauth-only.json');
  const authExport = JSON.stringify({
    version: 1,
    credentials: [
      { provider: 'fake-oauth', credential: { type: 'oauth', access: OAUTH_ACCESS, refresh: OAUTH_REFRESH } },
      { provider: 'fake-refresh-key', credential: { type: 'api_key', key: API_KEY_WITH_REFRESH, refresh: OAUTH_REFRESH } },
    ],
  });
  const { result, records } = await runWrapper(['--session-id', 'session-oauth-only'], {
    env: {
      FAKE_OMP_EXPORT_JSON: authExport,
      FAKE_OMP_IMPORT_OUT: importFile,
      FAKE_OMP_RUN_STDOUT: 'oauth-only-ok\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'oauth-only-ok\n');
  assert.equal(result.stderr, '');
  const importedText = await readFile(importFile, 'utf8');
  const imported = JSON.parse(importedText);
  assert.equal(imported.version, 1);
  assert.deepEqual(imported.credentials, []);
  for (const secret of [API_KEY_WITH_REFRESH, OAUTH_ACCESS, OAUTH_REFRESH]) {
    assert.equal(importedText.includes(secret), false, 'OAuth/refresh material must not reach auth import');
  }
  assert.equal(records.filter((record) => record.kind === 'export').length, 1);
  assert.equal(records.filter((record) => record.kind === 'import').length, 1);
});

test('--share-agent：不复制凭据、不设置 PI_CODING_AGENT_DIR，state 只放 overlay', async () => {
  const sourceBefore = (await readdir(sourceAgent)).sort();
  const { result, records, args, configs } = await runWrapper(['--share-agent', '--session-id', 'session-share'], {
    env: { FAKE_OMP_RUN_STDOUT: 'shared-ok\n' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'shared-ok\n');
  const run = records.find((record) => record.kind === 'run');
  assert.ok(run);
  assert.equal(run.agentDir, null, 'share-agent must not set PI_CODING_AGENT_DIR itself');
  assert.equal(run.cwd, root);
  assert.equal(records.some((record) => record.kind === 'export' || record.kind === 'import'), false);
  assert.equal(args.includes('--share-agent'), false, 'the flag belongs to the wrapper, not OMP');
  assert.ok(args.includes('--untrusted-project'));
  assert.equal(configs.length, 1);
  assert.equal(configs[0].content, 'update:\n  auto: false\nautolearn:\n  enabled: false\n');
  assert.deepEqual(configs[0].stateFiles, ['overlay.yml'], 'shared run state contains only the overlay');
  assert.equal(existsSync(dirname(configs[0].path)), false, 'state directory is removed after the run');
  assert.deepEqual((await readdir(sourceAgent)).sort(), sourceBefore);
  assert.equal(existsSync(join(sourceAgent, 'omp-dev-state')), false);
});

test('项目说明：默认不读取不注入，--project-instructions 显式开启后注入当前目录 AGENTS.md/CLAUDE.md', async () => {
  const project = join(root, 'project-notes');
  const nested = join(project, 'nested');
  await mkdir(nested, { recursive: true });
  await writeFile(join(project, 'AGENTS.md'), 'AGENT_MARKER_ONE\n', 'utf8');
  await writeFile(join(project, 'CLAUDE.md'), 'CLAUDE_MARKER_TWO\n', 'utf8');
  await writeFile(join(nested, 'AGENTS.md'), 'NESTED_MARKER_MUST_NOT_LOAD\n', 'utf8');
  const rules = await readFile(RULES, 'utf8');

  const defaultRun = await runWrapper(['--session-id', 'session-notes-default'], {
    cwd: project,
    env: { FAKE_OMP_RUN_STDOUT: 'ok\n' },
  });
  assert.equal(defaultRun.result.status, 0, defaultRun.result.stderr);
  assert.ok(defaultRun.args.includes('--untrusted-project'), 'OMP must not trust the project');
  assert.equal(defaultRun.args.includes('--project-instructions'), false, 'the wrapper flag must not be forwarded to OMP');
  assert.ok(defaultRun.prompt.startsWith(rules.trimEnd()), 'fixed rules stay first');
  assert.equal(defaultRun.prompt.includes('# 项目说明文件'), false, 'project notes must stay off by default');
  assert.equal(defaultRun.prompt.includes('AGENT_MARKER_ONE'), false, 'AGENTS.md must not be injected by default');
  assert.equal(defaultRun.prompt.includes('CLAUDE_MARKER_TWO'), false, 'CLAUDE.md must not be injected by default');
  assert.equal(defaultRun.prompt.includes('NESTED_MARKER_MUST_NOT_LOAD'), false);
  assert.match(defaultRun.prompt, /# 本次任务\n\nFix one bug/);

  const optIn = await runWrapper(['--project-instructions', '--session-id', 'session-notes-opt-in'], {
    cwd: project,
    env: { FAKE_OMP_RUN_STDOUT: 'ok\n' },
  });
  assert.equal(optIn.result.status, 0, optIn.result.stderr);
  assert.ok(optIn.args.includes('--untrusted-project'), 'OMP must not trust the project');
  assert.equal(optIn.args.includes('--project-instructions'), false, 'the wrapper flag must not be forwarded to OMP');
  assert.ok(optIn.prompt.startsWith(rules.trimEnd()), 'fixed rules stay first');
  const notesAt = optIn.prompt.indexOf('# 项目说明文件');
  const agentsAt = optIn.prompt.indexOf('AGENT_MARKER_ONE');
  const claudeAt = optIn.prompt.indexOf('CLAUDE_MARKER_TWO');
  const taskAt = optIn.prompt.indexOf('# 本次任务');
  assert.ok(notesAt > 0, 'project notes section must be present');
  assert.ok(notesAt > rules.trimEnd().length, 'project notes come after fixed rules');
  assert.ok(agentsAt > notesAt && claudeAt > notesAt, 'both project note files are injected');
  assert.ok(agentsAt < claudeAt, 'AGENTS.md is injected before CLAUDE.md');
  assert.ok(claudeAt < taskAt, 'project notes come before the task');
  assert.equal(optIn.prompt.includes('NESTED_MARKER_MUST_NOT_LOAD'), false, 'only the cwd is read, not subdirectories');
});

test('环境隔离：清理 OMP_PROFILE/PI_CODING_AGENT_SESSION_DIR/PI_CONFIG_DIR，保留 provider key', async () => {
  const providerKey = 'provider-api-key-not-real';
  const { result, records, configs } = await runWrapper(['--session-id', 'session-clean-env'], {
    env: {
      OMP_PROFILE: 'host-profile',
      PI_CODING_AGENT_SESSION_DIR: join(root, 'host-sessions'),
      PI_CONFIG_DIR: join(root, 'host-config'),
      DEEPSEEK_API_KEY: providerKey,
      FAKE_OMP_RUN_STDOUT: 'ok\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  for (const kind of ['export', 'import', 'run']) {
    const record = records.find((item) => item.kind === kind);
    assert.ok(record !== undefined, `missing ${kind} invocation`);
    assert.equal(record.ompProfile, null, `${kind} must not see OMP_PROFILE`);
    assert.equal(record.agentSessionDir, null, `${kind} must not see PI_CODING_AGENT_SESSION_DIR`);
    assert.equal(record.configDir, null, `${kind} must not see PI_CONFIG_DIR`);
    assert.equal(record.providerKey, providerKey, `${kind} must keep provider API-key environment variables`);
  }
  const exportCall = records.find((item) => item.kind === 'export');
  const importCall = records.find((item) => item.kind === 'import');
  const run = records.find((item) => item.kind === 'run');
  assert.equal(exportCall.agentDir, sourceAgent);
  assert.equal(importCall.agentDir, run.agentDir);
  assert.ok(run.agentDir.startsWith(tempRoot));
  assert.equal(configs.length, 1);
  assert.equal(configs[0].content, 'update:\n  auto: false\nautolearn:\n  enabled: false\n');
});

test('参数校验：互斥、session-dir、mode、approval、cwd、brief、model/thinking/tools 与 --help', async () => {
  const both = await runWrapper(['--session-id', 'a', '--resume', 'b']);
  assert.equal(both.result.status, 2);
  assert.match(both.result.stderr, /--session-id and --resume are mutually exclusive/);

  const dirOnly = await runWrapper(['--session-dir', join(root, 'dir')]);
  assert.equal(dirOnly.result.status, 2);
  assert.match(dirOnly.result.stderr, /--session-dir requires --session-id or --resume/);

  const badMode = await runWrapper(['--mode', 'xml']);
  assert.equal(badMode.result.status, 2);
  assert.match(badMode.result.stderr, /--mode must be text or json/);

  const badApproval = await runWrapper(['--approval-mode', 'nope']);
  assert.equal(badApproval.result.status, 2);
  assert.match(badApproval.result.stderr, /--approval-mode must be/);

  const missingCwd = await runWrapper([], { cwd: join(root, 'missing-cwd') });
  assert.equal(missingCwd.result.status, 2);
  assert.match(missingCwd.result.stderr, /working directory does not exist/);

  const empty = await runWrapper([], { brief: emptyBrief });
  assert.equal(empty.result.status, 2);
  assert.match(empty.result.stderr, /the brief is empty/);

  const dashModel = await runWrapper(['--model', '-bad']);
  assert.equal(dashModel.result.status, 2);
  assert.match(dashModel.result.stderr, /--model must not start with -/);

  const dashThinking = await runWrapper(['--thinking', '-bad']);
  assert.equal(dashThinking.result.status, 2);
  assert.match(dashThinking.result.stderr, /--thinking must not start with -/);

  const dashMaxTime = await runWrapper(['--max-time', '-5m']);
  assert.equal(dashMaxTime.result.status, 2);
  assert.match(dashMaxTime.result.stderr, /--max-time must not start with -/);

  const controlMaxTime = await runWrapper(['--max-time', '5m\nnext']);
  assert.equal(controlMaxTime.result.status, 2);
  assert.match(controlMaxTime.result.stderr, /--max-time must not contain control characters/);

  const emptyTools = await runWrapper(['--tools', '']);
  assert.equal(emptyTools.result.status, 2);
  assert.match(emptyTools.result.stderr, /--tools must not be empty/);

  const help = await spawnCapture('bash', [WRAPPER, '--help'], { env: standardEnv() });
  assert.equal(help.status, 0, help.stderr);
  for (const flag of [
    '--resume',
    '--session-id',
    '--approval-mode',
    '--project-instructions',
    '--share-agent',
    '--config',
    '--mode',
    '--max-time',
    '--untrusted-project',
  ]) {
    assert.match(help.stdout, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(help.stdout, /--config <path>/);
  assert.doesNotMatch(help.stdout, /--config <key=value>/);
  assert.doesNotMatch(help.stdout, /--approve\b/);
});

test('--brief -：从 stdin 读取任务说明', async () => {
  const { result, prompt } = await runWrapper(
    ['--session-id', 'session-stdin'],
    { brief: '-', input: 'stdin task body\n', env: { FAKE_OMP_RUN_STDOUT: 'ok\n' } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(prompt, /# 本次任务\n\nstdin task body/);
});
