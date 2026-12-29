/**
 * Unit tests for the `omp` tool and its live session projection.
 *
 * Every delegation spawns a real child process — `test/fake-omp-dev.mjs`, copied
 * into the scratch root and executed as the configured `command`. The fixture
 * reads the brief for its `FIXTURE`/`RECORD` directives, so one generic script
 * covers structured runs, early partial output, plain-text runs, failures, slow
 * runs, and SIGTERM-ignoring runs while every test can inspect the exact argv
 * the plugin built. Its own file name decides whether `--help` advertises
 * `--mode`, which is how the JSON/text probe is exercised.
 *
 * DSH is never loaded: the fake `ctx` below records what the plugin asks of
 * `tools`, `sessions`, and `sessionData`, and the assertions check the payloads
 * against the 0.4.0-rc.1 event shapes by hand (no `@deepseek-ai/*` import,
 * exactly like the plugin).
 *
 * `HOME` is redirected at module scope, *before* the plugin is imported, so the
 * HOME-derived log and session defaults point into the scratch root. The
 * default command is the bundled `bin/omp-dev`; the one test that exercises it
 * points `OMP_BIN` at a missing binary so no real OMP process can run.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const homeRoot = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-home-'));
const previousHome = process.env.HOME;
process.env.HOME = homeRoot;

const { apply, inject, name } = await import('../lib/index.js');

/** The bundled wrapper used by default. */
const DEFAULT_COMMAND = fileURLToPath(new URL('../bin/omp-dev', import.meta.url));
const DEFAULT_TOOLS = 'read,bash,edit,write,grep,glob,todo,wait';
const REQUIRED_INJECT = ['tools', 'sessions', 'sessionData', 'sandboxPolicy'];

/** The test-owned wrapper that advertises `--mode` in `--help`. */
let FAKE_OMP = '';

/** A wrapper whose `--help` does not mention `--mode` (text-mode degradation). */
let FAKE_OMP_OLD = '';

/** Scratch root for fixtures, logs, and the copied wrappers. */
let root = '';

let sequence = 0;

/** Build one fake session header. */
function fakeHeader(id, meta = {}) {
  return { version: 4, id, createdAt: 1_760_000_000_000, isSeeded: false, ...meta };
}

/** One fake DSH session: an id, a header, and the appended events in order. */
function fakeSession(headerOrId, meta, log, owner, appendError) {
  const header = typeof headerOrId === 'string'
    ? fakeHeader(headerOrId, meta)
    : headerOrId;
  const events = [];
  return {
    id: header.id,
    header,
    events,
    snapshotEvents() {
      return structuredClone(events);
    },
    append(type, data, opts) {
      log.push(`append:${owner}:${type}`);
      if (appendError !== undefined && appendError.type === type) throw appendError.error;
      events.push({
        type,
        data: structuredClone(data),
        ...(opts === undefined ? {} : { opts: structuredClone(opts) }),
      });
      return { type, data, seq: events.length - 1 };
    },
  };
}

/** The injected sessionData service: `create` returns caller-owned writable data. */
class FakeSessionData {
  constructor(options = {}) {
    this.log = options.log ?? [];
    this.createError = options.createError;
    this.onCreate = options.onCreate;
    this.flushError = options.flushError;
    this.onFlush = options.onFlush;
    this.closeError = options.closeError;
    this.created = [];
    this.flushed = [];
    this.closed = [];
  }

  async create(id, meta) {
    this.log.push('sessionData:create');
    if (this.createError !== undefined) throw this.createError;
    if (this.onCreate !== undefined) await this.onCreate(id, meta);
    const header = fakeHeader(id, meta);
    const log = this.log;
    const flushed = this.flushed;
    const closed = this.closed;
    const service = this;
    const data = {
      header,
      snapshotEvents() {
        return [];
      },
      async flush() {
        log.push('data:flush');
        if (service.onFlush !== undefined) await service.onFlush(id, data);
        if (service.flushError !== undefined) throw service.flushError;
        flushed.push(id);
      },
      async close() {
        log.push('data:close');
        if (service.closeError !== undefined) throw service.closeError;
        closed.push(id);
      },
    };
    this.created.push({ id, meta, header, data });
    return data;
  }
}

/** The injected session store, recording every call in the shared order log. */
class FakeSessions {
  constructor(options = {}) {
    this.log = options.log ?? [];
    this.prepareError = options.prepareError;
    this.enterError = options.enterError;
    this.announceError = options.announceError;
    this.detachError = options.detachError;
    this.appendError = options.appendError;
    this.flushes = [];
    this.prepared = [];
    this.entered = [];
    this.announced = [];
    this.detached = [];
  }

  prepare(data, options) {
    this.log.push('sessions:prepare');
    if (this.prepareError !== undefined) throw this.prepareError;
    if (typeof data === 'string' || data === null || typeof data !== 'object' || data.header === null || typeof data.header !== 'object' || typeof data.header.id !== 'string') {
      throw new TypeError('sessions.prepare expects writable SessionData, not a string id');
    }
    if (options?.mode !== 'create') {
      throw new TypeError("sessions.prepare requires { mode: 'create' } for a new session");
    }
    const session = fakeSession(data.header, undefined, this.log, 'child', this.appendError);
    this.prepared.push({ id: data.header.id, data, options, session });
    return session;
  }

  enter(session) {
    this.log.push('sessions:enter');
    if (this.enterError !== undefined) throw this.enterError;
    this.entered.push(session);
    return () => {
      this.log.push('sessions:detach');
      if (this.detachError !== undefined) throw this.detachError;
      this.detached.push(session);
    };
  }

  announce(session) {
    this.log.push('sessions:announce');
    if (this.announceError !== undefined) throw this.announceError;
    this.announced.push(session);
  }

  async flush(session) {
    this.log.push(`sessions:flush:${session.id}`);
    this.flushes.push(session);
    return true;
  }
}

/**
 * Mount the plugin on a fake context. Property reads for the DSH services the
 * plugin depends on throw when the service is absent from `inject`, matching
 * DSH 0.4's injected-service guard.
 * @param options - `config` overrides, `noSessions`/`noSessionData` to omit a
 *   service, and `sessionsOptions`/`sessionDataOptions` for the fakes.
 */
function mount(options = {}) {
  const log = [];
  const sessions = options.noSessions === true
    ? null
    : new FakeSessions({ log, ...(options.sessionsOptions ?? {}) });
  const sessionData = options.noSessionData === true
    ? null
    : new FakeSessionData({ log, ...(options.sessionDataOptions ?? {}) });
  const warned = [];
  const registered = [];
  const disposers = [];
  const sandboxCalls = [];
  const sandboxState = { mode: options.sandboxMode ?? 'danger-full-access' };
  const sandboxPolicy = options.noSandboxPolicy === true
    ? null
    : {
      async resolve(arg) {
        sandboxCalls.push(arg);
        if (options.sandboxResolveError !== undefined) throw options.sandboxResolveError;
        return { mode: sandboxState.mode, workspaceRoot: root };
      },
    };
  const rawCtx = {
    logger: { warn: (...parts) => warned.push(parts.join(' ')) },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    effect(callback) {
      disposers.push(callback());
    },
    ...(sessions === null ? {} : { sessions }),
    ...(sessionData === null ? {} : { sessionData }),
    ...(sandboxPolicy === null ? {} : { sandboxPolicy }),
  };
  const ctx = new Proxy(rawCtx, {
    get(target, property, receiver) {
      if (typeof property === 'string'
        && REQUIRED_INJECT.includes(property)
        && !inject.includes(property)) {
        throw new Error(`cannot get property "${property}" without inject`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  apply(ctx, { command: FAKE_OMP, logDir: join(root, 'logs'), ...(options.config ?? {}) });
  assert.equal(registered.length, 1, 'apply must register exactly one tool');
  return {
    definition: registered[0],
    ctx,
    sessions,
    sessionData,
    warned,
    log,
    disposers,
    sandboxPolicy,
    sandboxState,
    sandboxCalls,
  };
}

/** The parent session the fake agent drives. */
function fakeParent(meta = { cwd: root, delegationDepth: 2 }, log = []) {
  return fakeSession('parent-1', meta, log, 'parent');
}

/** A parent agent exposing what the plugin reads from `exec.agent`. */
function fakeAgent(parent, options = {}) {
  return { id: parent.id, session: parent, options };
}

/** Write one fixture file. */
async function writeFixture(fixture) {
  sequence += 1;
  const path = join(root, `fixture-${sequence}.json`);
  await writeFile(path, JSON.stringify(fixture), 'utf8');
  return path;
}

/** Reserve a record-file path. */
function recordPath() {
  sequence += 1;
  return join(root, `record-${sequence}.json`);
}

/** Reserve a run-counter path for the fake wrapper. */
function counterPath() {
  sequence += 1;
  return join(root, `runs-${sequence}.jsonl`);
}

/** Reserve a unique scratch path for one test artifact. */
function artifactPath(name) {
  sequence += 1;
  return join(root, `${name}-${sequence}`);
}

/** A brief carrying the test directives the fake wrapper reads. */
function briefWith(prompt, fixturePath, recorded) {
  return `${prompt}\n\nFIXTURE ${fixturePath}\nRECORD ${recorded}`;
}

/** JSONL framing for a list of records. */
function ndjson(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

/** Invoke the registered tool with a parent agent and a fresh signal. */
async function runTool(mounted, parent, args, execOptions = {}) {
  const controller = new AbortController();
  return mounted.definition.execute(args, {
    agent: execOptions.agent ?? fakeAgent(parent, execOptions.agentOptions ?? {}),
    signal: execOptions.signal ?? controller.signal,
    callId: 'call-1',
  });
}

/** Wait until `path` exists (the fake wrapper writes its record on startup). */
async function waitForFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

/** Wait until `predicate()` is truthy (a streamed event has landed). */
async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for the projection to reach a state');
}

/** One assistant message as OMP reports it in message_end and turn_end. */
function assistantMessage({
  content,
  usage,
  provider = 'deepseek',
  model = 'deepseek-flash',
  stopReason = 'stop',
  errorMessage,
}) {
  return {
    role: 'assistant',
    content,
    provider,
    model,
    ...(usage === undefined ? {} : { usage }),
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: 1_700_000_000_000,
  };
}

/** The message_end record for one assistant message. */
function assistantEnd(options) {
  return { type: 'message_end', message: assistantMessage(options) };
}

/**
 * Records for the canonical run: one tool-calling step, then a final text step.
 * The first assistant message carries both a thinking block and a tool call.
 */
function structuredRecords({
  text = '改完了：lib/index.js',
  sessionId = '__OMP_SESSION_ID__',
  sessionCwd = '__OMP_CWD__',
} = {}) {
  return [
    { type: 'session', version: 3, id: sessionId, cwd: sessionCwd },
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_start', message: { role: 'user', content: '任务', timestamp: 1_700_000_000_001 } },
    { type: 'message_end', message: { role: 'user', content: '任务', timestamp: 1_700_000_000_001 } },
    assistantEnd({
      content: [
        { type: 'thinking', thinking: '先看看文件' },
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
      ],
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
      stopReason: 'toolUse',
    }),
    { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' } },
    {
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'lib/index.js' }], structuredContent: { entries: ['lib/index.js'] } },
      isError: false,
      durationMs: 12,
    },
    { type: 'turn_end', message: {}, toolResults: [] },
    { type: 'turn_start' },
    assistantEnd({
      content: [{ type: 'text', text }],
      usage: { input: 20, output: 5, cacheRead: 3, cacheWrite: 4, reasoningTokens: 1 },
    }),
    { type: 'turn_end', message: {}, toolResults: [] },
    { type: 'agent_end', messages: [], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
}

/** The OMP session id and directory recorded for a run. */
async function ompRunIdentity(recordFile) {
  const { argv } = JSON.parse(await readFile(recordFile, 'utf8'));
  const freshIndex = argv.indexOf('--session-id');
  const resumeIndex = argv.indexOf('--resume');
  return {
    argv,
    ompSessionId: argv[freshIndex > -1 ? freshIndex + 1 : resumeIndex + 1],
    sessionDir: argv[argv.indexOf('--session-dir') + 1],
  };
}

/** List the lock files currently present in a session directory. */
async function lockFiles(sessionDir) {
  const dir = join(sessionDir, '.locks');
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).sort();
}

/** Find a PID that the OS reports as nonexistent. */
function exitedPid() {
  for (let pid = 2_147_483_647; pid > 1; pid -= 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return pid;
    }
  }
  throw new Error('could not find a nonexistent PID');
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-omp-subagent-test-'));
  FAKE_OMP = join(root, 'fake-omp-dev.mjs');
  FAKE_OMP_OLD = join(root, 'fake-omp-dev-old.mjs');
  const fixture = await readFile(new URL('./fake-omp-dev.mjs', import.meta.url), 'utf8');
  await writeFile(FAKE_OMP, fixture, 'utf8');
  await writeFile(FAKE_OMP_OLD, fixture, 'utf8');
  await chmod(FAKE_OMP, 0o755);
  await chmod(FAKE_OMP_OLD, 0o755);
});

after(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  await rm(root, { recursive: true, force: true });
  await rm(homeRoot, { recursive: true, force: true });
});

test('导出契约：name 与 inject', () => {
  assert.equal(name, 'subagent-omp');
  for (const service of REQUIRED_INJECT) {
    assert.ok(inject.includes(service), `inject must declare ${service}`);
  }
  assert.equal(new Set(inject).size, inject.length, 'inject must not contain duplicates');
});

test('DSH inject 守卫：工具路径访问的服务均已注入，不触发未注入属性错误', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('注入守卫', fixturePath, recorded) });
  assert.equal(value.stopReason, 'completed');
});

test('工具注册：名字、面向模型的描述、参数与输出声明', () => {
  const { definition } = mount();
  assert.equal(definition.name, 'omp');
  assert.match(definition.description, /OMP coding agent/);
  assert.match(definition.description, /no OS sandbox/);
  assert.match(definition.description, /cwd.*not a write boundary/);
  assert.match(definition.description, /danger-full-access/);
  assert.match(definition.description, /child session/);
  assert.match(definition.description, /tool calls/);
  assert.match(definition.description, /pass the id back as `session`/);
  assert.deepEqual(Object.keys(definition.parameters.properties), ['prompt', 'cwd', 'label', 'session']);
  assert.deepEqual(definition.parameters.required, ['prompt']);
  assert.equal(definition.parameters.properties.prompt.type, 'string');
  assert.equal(definition.parameters.properties.cwd.type, 'string');
  assert.equal(definition.parameters.properties.label.type, 'string');
  assert.equal(definition.parameters.properties.session.type, 'string');
  assert.deepEqual(definition.output.schema.required, ['output', 'childSessionId', 'session', 'logPath', 'stopReason']);
  assert.equal(typeof definition.output.render, 'function');
  assert.equal(typeof definition.execute, 'function');
});

test('探测：--help 广告 --mode → 走 JSON 流，argv 带 --mode json', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();
  const prompt = briefWith('修一个 bug', fixturePath, recorded);

  const value = await runTool(mounted, parent, { prompt });
  const record = JSON.parse(await readFile(recorded, 'utf8'));

  assert.equal(record.cwd, root);
  assert.equal(record.brief, prompt);
  assert.ok(record.argv.includes('--mode'));
  assert.equal(record.argv[record.argv.indexOf('--mode') + 1], 'json');
  assert.equal(record.argv[0], '--brief');
  assert.equal(record.argv.includes('--log'), false, 'summary mode must not ask the wrapper to tee the JSON stream');
  assert.match(value.logPath, /\d{8}-\d{6}-[0-9a-f]{8}\.log$/);
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '改完了：lib/index.js');
  assert.deepEqual(mounted.warned, []);
});

test('探测：--help 不提 --mode → 文本模式，不重试、不带 --mode', async () => {
  const counter = counterPath();
  const fixturePath = await writeFixture({ stdout: '改完了\n', runCounterFile: counter });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ config: { command: FAKE_OMP_OLD } });

  const value = await runTool(mounted, parent, { prompt: briefWith('老封装', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));

  assert.equal(record.argv.includes('--mode'), false);
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '改完了');
  assert.match(mounted.warned[0], /does not advertise --mode/);
  assert.equal((await readFile(counter, 'utf8')).trim().split('\n').length, 1, 'the no-mode probe must not retry the run');
  const events = mounted.sessions.prepared[0].session.events;
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);
  assert.deepEqual(events[4].data.message.content, [{ type: 'text', text: '改完了' }]);
});

test('projection=false：不探测、不传 --mode、不碰 sessions，结果照常返回', async () => {
  const fixturePath = await writeFixture({ stdout: '改完了' });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({
    noSessions: true,
    noSessionData: true,
    config: {
      projection: false,
      model: 'deepseek-flash',
      thinking: 'low',
      tools: 'read,bash',
      approvalMode: 'write',
      isolate: false,
      args: ['--extra', '1'],
    },
  });

  const value = await runTool(mounted, parent, { prompt: briefWith('任务', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));

  assert.equal(record.argv.includes('--mode'), false);
  assert.deepEqual(record.argv.slice(record.argv.indexOf('--model')), [
    '--model', 'deepseek-flash',
    '--thinking', 'low',
    '--tools', 'read,bash',
    '--approval-mode', 'write',
    '--share-agent',
    '--extra', '1',
  ]);
  assert.equal(value.output, '改完了');
  assert.equal(value.childSessionId, '');
  assert.deepEqual(mounted.warned, []);

  const rendered = mounted.definition.output.render({ prompt: '任务' }, value);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.match(rendered[0].text, /subagent session: \(not projected\)/);
  assert.match(rendered[0].text, new RegExp(`full output: ${value.logPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('参数校验：prompt 必填、cwd/label 必须是字符串、缺 exec.agent 报清楚', async () => {
  const { definition } = mount();
  const parent = fakeParent();
  const exec = { agent: fakeAgent(parent), signal: new AbortController().signal };

  await assert.rejects(() => definition.execute({}, exec), /`prompt` is required/);
  await assert.rejects(() => definition.execute({ prompt: '   ' }, exec), /`prompt` is required/);
  await assert.rejects(() => definition.execute({ prompt: 'x', cwd: 1 }, exec), /`cwd` must be a string/);
  await assert.rejects(() => definition.execute({ prompt: 'x', label: 1 }, exec), /`label` must be a string/);
  await assert.rejects(
    () => definition.execute({ prompt: 'x' }, { signal: new AbortController().signal }),
    /needs the calling parent agent \(exec\.agent\)/,
  );
});

test('cwd 校验：相对路径 / 不存在的目录都在建会话和 spawn 之前失败', async () => {
  const mounted = mount();
  const parent = fakeParent();
  await assert.rejects(
    () => runTool(mounted, parent, { prompt: 'x', cwd: 'relative/dir' }),
    /child cwd must be absolute/,
  );
  await assert.rejects(
    () => runTool(mounted, parent, { prompt: 'x', cwd: join(root, 'nope') }),
    /child cwd is not accessible/,
  );
  assert.deepEqual(mounted.sessions.prepared, []);
});

test('完成的运行：会话先建后跑，事件序列、flush 顺序、返回值与模型文本', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount();
  const parent = fakeParent(undefined, mounted.log);
  const prompt = briefWith('修一个 bug', fixturePath, recorded);

  const value = await runTool(mounted, parent, { prompt });
  const [{ id, options, session }] = mounted.sessions.prepared;
  const [created] = mounted.sessionData.created;

  // sessionData.create: the child's durable identity, parent lineage, and depth.
  assert.equal(mounted.sessionData.created.length, 1);
  assert.deepEqual(created.meta, {
    cwd: root,
    parentSession: 'parent-1',
    origin: 'subagent',
    delegationDepth: 3,
  });
  assert.deepEqual(options, { mode: 'create' });
  assert.equal(created.header, session.header);
  assert.equal(value.childSessionId, id);

  // Event sequence: the turn opens, the descriptor sits inside it, the prompt
  // lands, then one step per OMP turn (step 1 carries the tool call and step 2
  // the final text), and the turn closes.
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'assistant/message',
    'tool/call',
    'tool/result',
    'step/end',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);

  // Order around the projection: sessionData.create → prepare(data, mode=create)
  // → data.flush → enter → announce → append. The opening events and the parent
  // catalog row exist before the child process starts; session flush comes last
  // and data.flush is never called after entering the store.
  const position = (entry) => mounted.log.indexOf(entry);
  assert.ok(position('sessionData:create') < position('sessions:prepare'));
  assert.ok(position('sessions:prepare') < position('data:flush'));
  assert.ok(position('data:flush') < position('sessions:enter'));
  assert.ok(position('sessions:enter') < position('sessions:announce'));
  assert.ok(position('sessions:announce') < position('append:child:turn/start'));
  assert.ok(position('append:child:turn/start') < position('append:child:subagent/descriptor'));
  assert.ok(position('append:child:subagent/descriptor') < position('append:child:user/message'));
  assert.ok(position('append:child:user/message') < position('append:parent:subagent/catalog'));
  assert.ok(position('append:parent:subagent/catalog') < position('append:child:step/start'));
  assert.ok(position('append:child:turn/end') < position(`sessions:flush:${id}`));
  assert.ok(position(`sessions:flush:${id}`) < position('sessions:flush:parent-1'));
  assert.equal(mounted.log.filter((entry) => entry === 'data:flush').length, 1, 'data.flush must not run after enter');
  // Retained for reuse: no detach and no close after the run, only a flush.
  assert.equal(mounted.sessions.detached.length, 0, 'the projected child stays live so a later call can continue it');
  assert.deepEqual(mounted.sessionData.closed, []);

  // Model-facing text: answer first, then the session, the continuation hint,
  // and the log pointer.
  assert.deepEqual(mounted.definition.output.render({ prompt }, value), [{
    type: 'text',
    text: [
      '改完了：lib/index.js',
      `subagent session: ${id}`,
      `to continue this delegation, pass session: ${id}`,
      `full output: ${value.logPath}`,
    ].join('\n'),
  }]);
});

test('完整工具调用流：turn/start、descriptor、user/message、step、assistant、tool/call、tool/result、turn/end', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('修一个 bug', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;
  const events = session.events;
  const types = events.map((event) => event.type);

  // Opening order on the surface.
  assert.equal(types[0], 'turn/start');
  assert.equal(types[1], 'subagent/descriptor');
  assert.equal(types[2], 'user/message');
  assert.deepEqual(events[0].data, { turn: 1 });
  assert.deepEqual(events[1].data, { version: 3, mode: 'one-shot', provider: 'omp', label: 'omp · 修一个 bug' });
  assert.equal(events[2].data.content[0].type, 'text');
  assert.match(events[2].data.content[0].text, /^修一个 bug/);
  assert.deepEqual(events[2].opts, { surfaceOp: 'append' });

  // One step per OMP turn, brackets balanced and every in-step event carrying
  // its open step's number.
  const steps = events.filter((event) => event.type === 'step/start');
  const stepEnds = events.filter((event) => event.type === 'step/end');
  assert.deepEqual(steps.map((event) => event.data), [{ turn: 1, step: 1 }, { turn: 1, step: 2 }]);
  assert.deepEqual(stepEnds.map((event) => event.data), [{ turn: 1, step: 1 }, { turn: 1, step: 2 }]);
  let openStep = null;
  for (const event of events) {
    if (event.type === 'step/start') {
      assert.equal(openStep, null, 'a step must not open inside another step');
      openStep = event.data.step;
      continue;
    }
    if (event.type === 'step/end') {
      assert.equal(openStep, event.data.step, 'a step must close the one it opened');
      openStep = null;
      continue;
    }
    if (openStep !== null && ['assistant/message', 'tool/call', 'tool/result'].includes(event.type)) {
      assert.equal(event.data.turn, 1);
      assert.equal(event.data.step, openStep);
    }
  }
  assert.equal(openStep, null, 'every step must be closed');

  // Assistant message 1: reasoning + tool-call, the tool-call arguments being
  // the raw JSON string DSH stores.
  const assistants = events.filter((event) => event.type === 'assistant/message');
  assert.equal(assistants.length, 2);
  assert.deepEqual(assistants[0].data.message.content, [
    { type: 'reasoning', text: '先看看文件' },
    { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
  ]);
  assert.deepEqual(assistants[0].data.message.source, { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' });
  assert.equal(assistants[0].data.turn, 1);
  assert.equal(assistants[0].data.step, 1);
  assert.deepEqual(assistants[0].opts, { surfaceOp: 'append' });
  assert.deepEqual(assistants[1].data.message.content, [{ type: 'text', text: '改完了：lib/index.js' }]);
  assert.equal(assistants[1].data.step, 2);

  // The advertised call is answered: exact arguments, same call id, the tool
  // result on the surface.
  const call = events.find((event) => event.type === 'tool/call');
  assert.deepEqual(call.data, {
    turn: 1,
    step: 1,
    callId: 'call-1',
    name: 'bash',
    arguments: '{"command":"ls"}',
  });
  assert.equal(call.opts, undefined);
  const block = assistants[0].data.message.content.find((item) => item.type === 'tool-call');
  assert.equal(call.data.arguments, block.arguments);

  const result = events.find((event) => event.type === 'tool/result');
  assert.deepEqual(result.data, {
    turn: 1,
    step: 1,
    message: {
      id: result.data.message.id,
      role: 'tool',
      content: [{ type: 'text', text: 'lib/index.js' }],
      source: { kind: 'tool', callId: 'call-1' },
      toolCallId: 'call-1',
    },
  });
  assert.equal(result.data.message.isError, undefined);
  assert.deepEqual(result.opts, { surfaceOp: 'append' });

  // Every advertised call has exactly one result and is resolved before its
  // step closes (the durable log rejects an unresolved call).
  const advertised = assistants.flatMap((event) => event.data.message.content.filter((item) => item.type === 'tool-call'));
  const resolved = events.filter((event) => event.type === 'tool/result').map((event) => event.data.message.toolCallId);
  assert.deepEqual(advertised.map((item) => item.id), resolved);
  const resultIndex = types.indexOf('tool/result');
  assert.ok(types.indexOf('tool/call') < resultIndex);
  assert.ok(resultIndex < types.lastIndexOf('step/end'));

  assert.deepEqual(events[events.length - 1].data, { turn: 1, reason: { kind: 'completed' } });
  assert.equal(value.output, '改完了：lib/index.js');
});

test('多轮：两个 OMP turn → 两个 step，编号 1、2，只有一个 DSH turn', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '第一步' }], usage: { input: 1, output: 1 } }),
      { type: 'turn_end' },
      { type: 'turn_start' },
      assistantEnd({
        content: [{ type: 'thinking', thinking: '内部推理' }, { type: 'text', text: '第二步' }],
        provider: 'p',
        model: 'm',
      }),
      { type: 'turn_end' },
      { type: 'agent_settled', aborted: false },
    ]),
  });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('多轮', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.deepEqual(
    session.events.filter((event) => event.type === 'turn/start').map((event) => event.data),
    [{ turn: 1 }],
    'OMP turns are DSH steps, so the log has one DSH turn',
  );
  assert.deepEqual(
    session.events.filter((event) => event.type === 'step/start').map((event) => event.data),
    [{ turn: 1, step: 1 }, { turn: 1, step: 2 }],
  );
  const assistants = session.events.filter((event) => event.type === 'assistant/message');
  assert.deepEqual(assistants.map((event) => [event.data.step, event.data.message.content]), [
    [1, [{ type: 'text', text: '第一步' }]],
    [2, [{ type: 'reasoning', text: '内部推理' }, { type: 'text', text: '第二步' }]],
  ]);
  assert.deepEqual(assistants[0].data.usage, { inputTokens: 1, outputTokens: 1 });
  assert.equal(assistants[1].data.usage, undefined, '没有 usage 的那条不带 usage 字段');
  assert.deepEqual(session.events[0].data, { turn: 1 });
  assert.deepEqual(session.events[session.events.length - 1].data, { turn: 1, reason: { kind: 'completed' } });
  assert.equal(session.events.filter((event) => event.type === 'user/message').length, 1, '任务只投影一次');
  assert.equal(value.output, '第二步', '最终回答取最后一条非空文本');
});

test('参数与结果映射：thinking→reasoning、toolCall→tool-call、usage、错误结果 isError', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'turn_start' },
      assistantEnd({
        content: [
          { type: 'thinking', thinking: '想一下' },
          { type: 'text', text: '调用工具' },
          { type: 'toolCall', id: 'tc-9', name: 'read', arguments: { path: 'a.txt', lines: 3 } },
        ],
        usage: { input: 7, output: 4, cacheRead: 2, cacheWrite: 1, reasoning: 3 },
        stopReason: 'toolUse',
      }),
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-9',
        toolName: 'read',
        result: { content: [], structuredContent: { error: 'boom' } },
        isError: true,
        durationMs: 4,
      },
      { type: 'turn_end' },
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '失败但继续' }] }),
      { type: 'turn_end' },
      { type: 'agent_settled', aborted: false },
    ]),
  });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('映射', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;
  const assistant = session.events.find((event) => event.type === 'assistant/message');

  assert.deepEqual(assistant.data.message.content, [
    { type: 'reasoning', text: '想一下' },
    { type: 'text', text: '调用工具' },
    { type: 'tool-call', id: 'tc-9', name: 'read', arguments: '{"path":"a.txt","lines":3}' },
  ]);
  assert.deepEqual(assistant.data.usage, {
    inputTokens: 7,
    outputTokens: 4,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
  });
  assert.deepEqual(assistant.data.stream, []);

  const call = session.events.find((event) => event.type === 'tool/call');
  assert.equal(call.data.arguments, '{"path":"a.txt","lines":3}');

  const result = session.events.find((event) => event.type === 'tool/result');
  assert.equal(result.data.message.isError, true);
  assert.deepEqual(result.data.message.content, [{ type: 'text', text: '{"error":"boom"}' }]);
  assert.equal(result.data.message.toolCallId, 'tc-9');
  assert.deepEqual(result.data.message.source, { kind: 'tool', callId: 'tc-9' });

  // The step still closed and the run completed normally.
  const types = session.events.map((event) => event.type);
  assert.ok(types.indexOf('tool/result') < types.indexOf('step/end'));
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '失败但继续');
});

test('降级：stdout 不是 NDJSON → 全部当最终文本，只有一条助手消息', async () => {
  const text = '改完了\n加了一行注释\n';
  const counter = counterPath();
  const fixturePath = await writeFixture({ stdout: text, runCounterFile: counter });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('纯文本', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.output, '改完了\n加了一行注释');
  assert.equal(value.stopReason, 'completed');
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);
  const assistant = session.events[4];
  assert.deepEqual(assistant.data.message.content, [{ type: 'text', text: '改完了\n加了一行注释' }]);
  assert.equal(assistant.data.usage, undefined);
  assert.deepEqual(assistant.data.message.source, { kind: 'model', provider: 'omp', model: 'omp' });
  assert.equal((await readFile(counter, 'utf8')).trim().split('\n').length, 1, 'bad JSON must only degrade parsing, never rerun');
});

test('降级：stdout 为空 → 没有助手消息，提示与结束状态照样记录', async () => {
  const fixturePath = await writeFixture({ stdout: '' });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('空输出', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.output, '');
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'turn/end',
  ]);
  assert.match(mounted.definition.output.render({}, value)[0].text, /^\(omp produced no text\)/);
});

test('失败：非零退出 → stopReason error，turn/end error，诊断带 stderr', async () => {
  const fixturePath = await writeFixture({
    stdout: '半截输出\n',
    stderr: 'omp-dev: 找不到固定规矩',
    exitCode: 2,
  });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('失败', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.stopReason, 'error');
  assert.equal(value.output, '半截输出');
  assert.match(value.diagnostic, /^omp-dev exit code 2\n/);
  assert.match(value.diagnostic, /找不到固定规矩/);

  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd.data, { turn: 1, reason: { kind: 'error', error: { message: 'omp-dev exit code 2', code: 'UNKNOWN' } } });

  const rendered = mounted.definition.output.render({}, value)[0].text;
  assert.match(rendered, /半截输出/);
  assert.match(rendered, /omp-dev exit code 2/);
  assert.match(rendered, /omp run status: error/);
  assert.match(rendered, /subagent session: [0-9a-f-]{36}/);
});

test('诊断截断：stderr 超长时保留退出码并截到 4096 字节以内', async () => {
  const fixturePath = await writeFixture({ stderr: 'x'.repeat(10_000), exitCode: 1 });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const value = await runTool(mounted, parent, { prompt: briefWith('截断', fixturePath, recorded) });
  assert.equal(value.stopReason, 'error');
  assert.match(value.diagnostic, /^omp-dev exit code 1\n/);
  assert.ok(Buffer.byteLength(value.diagnostic, 'utf8') <= 4096);
});

test('spawn 失败：command 不存在 → stopReason error，不抛出', async () => {
  const parent = fakeParent();
  const mounted = mount({ config: { command: join(root, 'missing-omp-dev') } });

  const value = await runTool(mounted, parent, { prompt: '任务' });
  assert.equal(value.stopReason, 'error');
  assert.match(value.diagnostic, /could not start the omp-dev child/);
  assert.match(value.diagnostic, /missing-omp-dev/);

  const session = mounted.sessions.prepared[0].session;
  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.equal(turnEnd.data.reason.kind, 'error');
});

test('取消：运行中 abort → 未结算调用补 result、step 关闭、turn/end 是 aborted', async () => {
  const early = ndjson([
    { type: 'turn_start' },
    assistantEnd({
      content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'sleep 30' } }],
      stopReason: 'toolUse',
    }),
  ]);
  const fixturePath = await writeFixture({ stdoutEarly: early, delayMs: 30_000 });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();
  const controller = new AbortController();

  const running = runTool(mounted, parent, { prompt: briefWith('长任务', fixturePath, recorded) }, {
    signal: controller.signal,
  });
  await waitForFile(recorded);
  const session = mounted.sessions.prepared[0].session;
  await waitFor(() => session.events.some((event) => event.type === 'tool/call'));
  controller.abort();
  const value = await running;

  assert.equal(value.stopReason, 'aborted');
  const types = session.events.map((event) => event.type);
  // The advertised call could not finish: a synthetic error result closes it
  // before the step, then the turn ends as aborted.
  assert.deepEqual(types, [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'assistant/message',
    'tool/call',
    'tool/result',
    'step/end',
    'turn/end',
  ]);
  const result = session.events.find((event) => event.type === 'tool/result');
  assert.equal(result.data.message.toolCallId, 'call-1');
  assert.equal(result.data.message.isError, true);
  assert.match(result.data.message.content[0].text, /did not return a result/);
  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd.data, { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } });
});

test('取消升级：忽略 SIGTERM 的子进程在 graceMs 后被 SIGKILL', async () => {
  const fixturePath = await writeFixture({ delayMs: 30_000, ignoreTerm: true });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ config: { graceMs: 100 } });
  const controller = new AbortController();

  const startedAt = Date.now();
  const running = runTool(mounted, parent, { prompt: briefWith('顽固任务', fixturePath, recorded) }, {
    signal: controller.signal,
  });
  await waitForFile(recorded);
  controller.abort();
  const value = await running;
  const elapsed = Date.now() - startedAt;

  assert.equal(value.stopReason, 'aborted');
  assert.ok(elapsed < 5_000, `SIGKILL escalation should end the run quickly, took ${elapsed}ms`);
});

test('降级：sessions.prepare 抛错 → 派活结果照常返回，只 warn 一次', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({
    sessionsOptions: { prepareError: new Error('store is closed') },
  });

  const value = await runTool(mounted, parent, { prompt: briefWith('任务', fixturePath, recorded) });
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessionData.created.length, 1);
  assert.deepEqual(mounted.sessionData.closed, [mounted.sessionData.created[0].id]);
  assert.equal(mounted.log.includes('data:flush'), false, 'prepare failure must not flush or enter');
  assert.equal(mounted.sessions.entered.length, 0);
  assert.equal(mounted.sessions.detached.length, 0);
  assert.ok(mounted.log.indexOf('sessionData:create') < mounted.log.indexOf('sessions:prepare'));
  assert.ok(mounted.log.indexOf('sessions:prepare') < mounted.log.indexOf('data:close'));
  assert.equal(mounted.warned.length, 1);
  assert.match(mounted.warned[0], /session projection failed; the delegation result is unaffected: store is closed/);
  assert.equal(value.output, '改完了：lib/index.js');
});

test('降级：sessionData 缺失 → 结果照常，不建子会话', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ noSessionData: true });

  const value = await runTool(mounted, parent, { prompt: briefWith('任务', fixturePath, recorded) });
  assert.equal(value.output, '改完了：lib/index.js');
  assert.equal(value.childSessionId, '');
  assert.match(mounted.warned[0], /sessionData service is unavailable/);
});

test('降级：运行中 append 被拒 → 只 warn，结构仍收尾，结果照常', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '改完了' }] }),
      { type: 'turn_end' },
      { type: 'agent_settled', aborted: false },
    ]),
  });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({
    sessionsOptions: { appendError: { type: 'assistant/message', error: new Error('surface append rejected') } },
  });

  const value = await runTool(mounted, parent, { prompt: briefWith('任务', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.output, '改完了');
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, session.id);
  assert.match(mounted.warned[0], /surface append rejected/);
  // Content after the rejected append is skipped, but the step and turn still
  // close so the stored log is not left structurally open.
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'step/end',
    'turn/end',
  ]);
  assert.equal(mounted.sessions.detached.length, 0);
  assert.deepEqual(mounted.sessionData.closed, []);
});

test('失败清理：data.flush 抛错 → 关闭数据、不进入也不保留，派活结果照常', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ sessionDataOptions: { flushError: new Error('flush refused') } });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('任务', fixturePath, recorded) });

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessionData.created.length, 1);
  assert.deepEqual(mounted.sessionData.closed, [mounted.sessionData.created[0].id]);
  assert.equal(mounted.sessions.entered.length, 0);
  assert.equal(mounted.sessions.announced.length, 0);
  assert.equal(mounted.sessions.detached.length, 0);
  const position = (entry) => mounted.log.indexOf(entry);
  assert.ok(position('sessionData:create') < position('sessions:prepare'));
  assert.ok(position('sessions:prepare') < position('data:flush'));
  assert.ok(position('data:flush') < position('data:close'));
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.warned.some((line) => /flush refused/.test(line)));
  assert.equal(value.output, '改完了：lib/index.js');
});

test('失败清理：sessions.enter 抛错 → 关闭数据、不公告不保留', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ sessionsOptions: { enterError: new Error('enter refused') } });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('任务', fixturePath, recorded) });

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessionData.created.length, 1);
  assert.deepEqual(mounted.sessionData.closed, [mounted.sessionData.created[0].id]);
  assert.equal(mounted.sessions.entered.length, 0);
  assert.equal(mounted.sessions.announced.length, 0);
  assert.equal(mounted.sessions.detached.length, 0);
  const position = (entry) => mounted.log.indexOf(entry);
  assert.ok(position('data:flush') < position('sessions:enter'));
  assert.ok(position('sessions:enter') < position('data:close'));
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.warned.some((line) => /enter refused/.test(line)));
  assert.equal(value.output, '改完了：lib/index.js');
});

test('失败清理：sessions.announce 抛错 → detach 并关闭数据、不保留', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ sessionsOptions: { announceError: new Error('announce refused') } });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('任务', fixturePath, recorded) });

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  const id = mounted.sessionData.created[0].id;
  assert.equal(mounted.sessions.entered.length, 1);
  assert.equal(mounted.sessions.announced.length, 0);
  assert.deepEqual(mounted.sessions.detached.map((session) => session.id), [id]);
  assert.deepEqual(mounted.sessionData.closed, [id]);
  const position = (entry) => mounted.log.indexOf(entry);
  assert.ok(position('sessions:enter') < position('sessions:announce'));
  assert.ok(position('sessions:announce') < position('sessions:detach'));
  assert.ok(position('sessions:detach') < position('data:close'));
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.warned.some((line) => /announce refused/.test(line)));
  assert.equal(value.output, '改完了：lib/index.js');
});

test('失败清理：appendOpening 中途抛错 → 不追加 catalog、detach 并关闭数据、不保留', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({
    sessionsOptions: { appendError: { type: 'subagent/descriptor', error: new Error('opening rejected') } },
  });

  const value = await runTool(mounted, parent, { prompt: briefWith('任务', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  assert.deepEqual(session.events.map((event) => event.type), ['turn/start']);
  assert.equal(parent.events.some((event) => event.type === 'subagent/catalog'), false);
  assert.equal(mounted.log.includes('append:parent:subagent/catalog'), false);
  assert.deepEqual(mounted.sessions.detached.map((entry) => entry.id), [session.id]);
  assert.deepEqual(mounted.sessionData.closed, [session.id]);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  const position = (entry) => mounted.log.indexOf(entry);
  assert.ok(position('append:child:turn/start') < position('append:child:subagent/descriptor'));
  assert.ok(position('append:child:subagent/descriptor') < position('sessions:detach'));
  assert.ok(position('sessions:detach') < position('data:close'));
  assert.ok(mounted.warned.some((line) => /opening rejected/.test(line)));

  await mounted.disposers[0]();
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1, 'a failed open must not retain an entry');
  assert.equal(value.output, '改完了：lib/index.js');
});

test('保留前取消：data.flush 期间取消 → 关闭数据、不进入不保留', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  let flushStarted;
  const reachedFlush = new Promise((resolve) => { flushStarted = resolve; });
  let releaseFlush;
  const flushGate = new Promise((resolve) => { releaseFlush = resolve; });
  const mounted = mount({
    sessionDataOptions: {
      onFlush: async () => {
        flushStarted();
        await flushGate;
      },
    },
  });
  const controller = new AbortController();
  const running = runTool(mounted, fakeParent(), { prompt: briefWith('取消', fixturePath, recorded) }, {
    signal: controller.signal,
  });

  await reachedFlush;
  controller.abort(new Error('caller cancelled before retention'));
  releaseFlush();
  const value = await running;

  assert.equal(value.stopReason, 'aborted');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessions.entered.length, 0);
  assert.equal(mounted.sessions.detached.length, 0);
  assert.deepEqual(mounted.sessionData.closed, [mounted.sessionData.created[0].id]);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.log.indexOf('data:flush') < mounted.log.indexOf('data:close'));
  assert.ok(mounted.warned.some((line) => /caller cancelled before retention/.test(line)));

  await mounted.disposers[0]();
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1, 'no retained entry to close again');
});

test('保留前卸载：data.flush 期间插件卸载 → 关闭数据、不进入不保留', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  let flushStarted;
  const reachedFlush = new Promise((resolve) => { flushStarted = resolve; });
  let releaseFlush;
  const flushGate = new Promise((resolve) => { releaseFlush = resolve; });
  const mounted = mount({
    sessionDataOptions: {
      onFlush: async () => {
        flushStarted();
        await flushGate;
      },
    },
  });
  const running = runTool(mounted, fakeParent(), { prompt: briefWith('卸载', fixturePath, recorded) });

  await reachedFlush;
  const unloading = mounted.disposers[0]();
  releaseFlush();
  const [value] = await Promise.all([running, unloading]);

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessions.entered.length, 0);
  assert.equal(mounted.sessions.detached.length, 0);
  assert.deepEqual(mounted.sessionData.closed, [mounted.sessionData.created[0].id]);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.warned.some((line) => /the plugin unloaded/.test(line)));
  assert.equal(value.output, '改完了：lib/index.js');
});

test('超长行：超过 maxLineBytes 的单行只 warn 并丢弃，后续记录照常投影', async () => {
  const oversized = `${'x'.repeat(2048)}\n`;
  const fixturePath = await writeFixture({
    stdoutEarly: oversized,
    stdout: ndjson(structuredRecords()),
  });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ config: { maxLineBytes: 1024 } });

  const value = await runTool(mounted, parent, { prompt: briefWith('超长行', fixturePath, recorded) });
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '改完了：lib/index.js');
  assert.ok(mounted.warned.some((line) => /dropping a \d+-character output line \(limit 1024\)/.test(line)));
});

test('3MiB write message_end：arguments/partialArgs 完整投影，assistant 文本与工具调用不丢', async () => {
  const fileContent = 'x'.repeat(1_600_000);
  const callArguments = { path: 'big.txt', content: fileContent };
  const stdout = ndjson([
    { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
    { type: 'turn_start' },
    assistantEnd({
      content: [
        { type: 'text', text: '准备写大文件' },
        {
          type: 'toolCall',
          id: 'call-big',
          name: 'write',
          arguments: callArguments,
          partialArgs: JSON.stringify(callArguments),
        },
      ],
      stopReason: 'toolUse',
    }),
    {
      type: 'tool_execution_end',
      toolCallId: 'call-big',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'written' }] },
      isError: false,
    },
    { type: 'turn_end' },
    { type: 'turn_start' },
    assistantEnd({ content: [{ type: 'text', text: '大文件写完了' }] }),
    { type: 'turn_end' },
  ]);
  assert.ok(Buffer.byteLength(stdout, 'utf8') > 3 * 1024 * 1024, 'fixture line must exceed 3 MiB');
  assert.ok(Buffer.byteLength(stdout, 'utf8') < 32 * 1024 * 1024, 'fixture line must stay below the 32 MiB limit');
  const fixturePath = await writeFixture({ stdout });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('大文件', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;
  const assistants = session.events.filter((event) => event.type === 'assistant/message');

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '大文件写完了');
  assert.deepEqual(assistants[0].data.message.content[0], { type: 'text', text: '准备写大文件' });
  const toolBlock = assistants[0].data.message.content[1];
  assert.equal(toolBlock.type, 'tool-call');
  assert.equal(toolBlock.id, 'call-big');
  assert.equal(toolBlock.name, 'write');
  assert.equal(JSON.parse(toolBlock.arguments).content, fileContent);
  assert.equal(toolBlock.arguments, JSON.stringify(callArguments));
  const call = session.events.find((event) => event.type === 'tool/call');
  assert.equal(call.data.arguments, toolBlock.arguments);
  assert.deepEqual(mounted.warned, []);
});

test('3MiB agent_end：大行被解析忽略，不破坏后续事件', async () => {
  const hugeText = 'y'.repeat(3 * 1024 * 1024);
  const stdout = ndjson([
    { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
    { type: 'turn_start' },
    assistantEnd({ content: [{ type: 'text', text: '前一段' }] }),
    { type: 'turn_end' },
    { type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: hugeText }] }] },
    { type: 'turn_start' },
    assistantEnd({ content: [{ type: 'text', text: '后一段' }] }),
    { type: 'turn_end' },
  ]);
  assert.ok(Buffer.byteLength(stdout, 'utf8') > 3 * 1024 * 1024, 'agent_end line must exceed 3 MiB');
  const fixturePath = await writeFixture({ stdout });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('大 agent_end', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;

  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '后一段');
  assert.equal(session.events.filter((event) => event.type === 'step/start').length, 2);
  assert.deepEqual(mounted.warned, []);
});

test('工具时长：tool_execution_end 缺 durationMs 时用 start 差值补上', async () => {
  const callMessage = assistantMessage({
    content: [{ type: 'toolCall', id: 'call-duration', name: 'bash', arguments: { command: 'sleep 0.04' } }],
    stopReason: 'toolUse',
  });
  const early = ndjson([
    { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
    { type: 'turn_start' },
    { type: 'message_end', message: callMessage },
    { type: 'tool_execution_start', toolCallId: 'call-duration', toolName: 'bash', args: { command: 'sleep 0.04' } },
  ]);
  const rest = ndjson([
    {
      type: 'tool_execution_end',
      toolCallId: 'call-duration',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false,
    },
    { type: 'turn_end' },
    { type: 'turn_start' },
    assistantEnd({ content: [{ type: 'text', text: '完成' }] }),
    { type: 'turn_end' },
  ]);
  const fixturePath = await writeFixture({ stdoutEarly: early, delayMs: 40, stdout: rest });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('时长', fixturePath, recorded) });
  const lines = (await readFile(value.logPath, 'utf8')).trimEnd().split('\n');
  const toolLine = lines.find((line) => line.startsWith('tool bash '));
  assert.ok(toolLine !== undefined, `missing tool line in ${JSON.stringify(lines)}`);
  const duration = Number(/^tool bash (\d+)ms ok$/.exec(toolLine)?.[1]);
  assert.ok(Number.isFinite(duration) && duration > 0, `tool duration should be positive, got ${toolLine}`);
  assert.deepEqual(mounted.warned, []);
});

test('工具时长：没有 tool_execution_start 时保持 0ms', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
      { type: 'turn_start' },
      assistantEnd({
        content: [{ type: 'toolCall', id: 'call-no-start', name: 'bash', arguments: { command: 'true' } }],
        stopReason: 'toolUse',
      }),
      {
        type: 'tool_execution_end',
        toolCallId: 'call-no-start',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false,
      },
      { type: 'turn_end' },
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '完成' }] }),
      { type: 'turn_end' },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('无开始', fixturePath, recorded) });
  const lines = (await readFile(value.logPath, 'utf8')).trimEnd().split('\n');
  assert.ok(lines.includes('tool bash 0ms ok'), `missing zero-duration tool line in ${JSON.stringify(lines)}`);
});

test('并发 run：不同 fixture 的结果与子会话互不串', async () => {
  const fixtureA = await writeFixture({ stdout: ndjson(structuredRecords({ text: 'run-A' })), delayMs: 50 });
  const fixtureB = await writeFixture({ stdout: ndjson(structuredRecords({ text: 'run-B' })), delayMs: 50 });
  const recordA = recordPath();
  const recordB = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  const [valueA, valueB] = await Promise.all([
    runTool(mounted, parent, { prompt: briefWith('A', fixtureA, recordA) }),
    runTool(mounted, parent, { prompt: briefWith('B', fixtureB, recordB) }),
  ]);

  assert.equal(valueA.output, 'run-A');
  assert.equal(valueB.output, 'run-B');
  assert.notEqual(valueA.childSessionId, valueB.childSessionId);
  const sessions = mounted.sessions.prepared.map((entry) => entry.session);
  assert.equal(sessions.length, 2);
  const texts = sessions.map((session) => {
    const assistants = session.events.filter((event) => event.type === 'assistant/message');
    return assistants[assistants.length - 1].data.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
  });
  assert.deepEqual(texts.sort(), ['run-A', 'run-B']);
  assert.equal(parent.events.filter((event) => event.type === 'subagent/catalog').length, 2, 'each run appends its own catalog row');
});

test('默认值：command 是包内 bin/omp-dev，logDir/sessionDir 在 $HOME/.dsh 下', async () => {
  assert.equal(existsSync(DEFAULT_COMMAND), true, 'the bundled wrapper must exist');
  const previousOmpBin = process.env.OMP_BIN;
  process.env.OMP_BIN = join(root, 'missing-omp-cli');
  try {
    const mounted = mount({ config: { command: undefined, projection: false } });
    const value = await runTool(mounted, fakeParent(), { prompt: '默认命令' });
    assert.equal(value.stopReason, 'error');
    assert.match(value.diagnostic, /^omp-dev exit code 2\n/);
    assert.match(value.diagnostic, /omp-dev: OMP CLI not found/);
    assert.equal(value.diagnostic.includes('could not start the omp-dev child'), false);
  } finally {
    if (previousOmpBin === undefined) delete process.env.OMP_BIN;
    else process.env.OMP_BIN = previousOmpBin;
  }

  // Default logDir/sessionDir under the same HOME, with the fake wrapper so the
  // run succeeds without touching a real OMP installation.
  const fixturePath = await writeFixture({ stdout: 'ok' });
  const recorded = recordPath();
  const mounted = mount({ config: { logDir: undefined } });
  const runValue = await runTool(mounted, fakeParent(), { prompt: briefWith('默认日志', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));
  assert.equal(dirname(runValue.logPath), join(homeRoot, '.dsh', 'omp-logs'));
  // Default sessionDir under the same HOME, and the OMP session id always rides along.
  assert.equal(record.argv[record.argv.indexOf('--session-dir') + 1], join(homeRoot, '.dsh', 'omp-sessions'));
  assert.equal(record.argv.includes('--session-id'), true);
  assert.equal(record.argv[record.argv.indexOf('--tools') + 1], DEFAULT_TOOLS);
  assert.equal(record.argv[record.argv.indexOf('--approval-mode') + 1], 'yolo');
  assert.equal(record.argv.includes('--project-instructions'), false, 'project instructions must be off by default');
  assert.equal(record.argv.includes('--share-agent'), false);
});

test('projectInstructions：默认 false 不传 flag，设为 true 时传 --project-instructions', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });

  const defaultRecord = recordPath();
  const defaultMounted = mount();
  await runTool(defaultMounted, fakeParent(), {
    prompt: briefWith('默认不注入项目说明', fixturePath, defaultRecord),
  });
  const defaultArgv = JSON.parse(await readFile(defaultRecord, 'utf8')).argv;
  assert.equal(defaultArgv.includes('--project-instructions'), false);

  const enabledRecord = recordPath();
  const enabledMounted = mount({ config: { projectInstructions: true } });
  await runTool(enabledMounted, fakeParent(), {
    prompt: briefWith('显式注入项目说明', fixturePath, enabledRecord),
  });
  const enabledArgv = JSON.parse(await readFile(enabledRecord, 'utf8')).argv;
  assert.equal(enabledArgv.includes('--project-instructions'), true);
});

test('配置校验：数值项必须正有限、command 非空、projection/labelPrefix 必须合法', () => {
  const logDir = join(root, 'logs');
  assert.throws(() => mount({ config: { logDir, graceMs: 0 } }), /graceMs must be a positive finite number/);
  assert.throws(
    () => mount({ config: { logDir, maxOutputBytes: Number.POSITIVE_INFINITY } }),
    /maxOutputBytes must be a positive finite number/,
  );
  assert.throws(() => mount({ config: { logDir, command: '' } }), /command must be a non-empty string/);
  assert.throws(() => mount({ config: { logDir, projection: 'yes' } }), /projection must be a boolean/);
  assert.throws(() => mount({ config: { logDir, args: [1] } }), /args\[0\] must be a string/);
  assert.throws(() => mount({ config: { logDir, isolate: 'yes' } }), /isolate must be a boolean/);
  assert.throws(() => mount({ config: { logDir, projectInstructions: 'yes' } }), /projectInstructions must be a boolean/);
  assert.throws(() => mount({ config: { logDir, approvalMode: 'ask' } }), /approvalMode must be one of/);
  assert.throws(() => mount({ config: { logDir, approvalMode: 1 } }), /approvalMode must be one of/);
  assert.throws(() => mount({ config: { logDir, model: '-bad' } }), /model must not start with "-"/);
  assert.throws(() => mount({ config: { logDir, thinking: '-bad' } }), /thinking must not start with "-"/);
  assert.throws(() => mount({ config: { logDir, maxTime: '-5m' } }), /maxTime must not start with "-"/);
  assert.throws(() => mount({ config: { logDir, maxTime: '5m\n' } }), /maxTime must not contain control characters/);
  assert.throws(() => mount({ config: { logDir, maxTime: 5 } }), /maxTime must be a string/);
  assert.throws(() => mount({ config: { logDir, model: 1 } }), /model must be a string/);
  assert.throws(() => mount({ config: { logDir, thinking: 'high\n' } }), /thinking must not contain control characters/);
  assert.throws(() => mount({ config: { logDir, maxLineBytes: 0 } }), /maxLineBytes must be a positive finite number/);
  assert.throws(() => mount({ config: { logDir, maxLineBytes: -1 } }), /maxLineBytes must be a positive finite number/);
  assert.throws(() => mount({ config: { logDir, tools: '' } }), /tools must be a non-empty string/);
  assert.throws(() => mount({ config: { logDir, tools: 'read\nbash' } }), /tools must not contain newlines or NUL/);
  assert.throws(() => mount({ config: { logDir, tools: 'read\0bash' } }), /tools must not contain newlines or NUL/);
  assert.throws(() => mount({ config: { logDir, logMode: 'verbose' } }), /logMode must be "summary" or "full"/);
  assert.throws(() => mount({ config: { logDir: '' } }), /logDir must be a non-empty string/);
  assert.throws(() => mount({ config: { logDir, sessionDir: '' } }), /sessionDir must be a non-empty string/);
  assert.throws(() => mount({ config: { logDir, labelPrefix: 1 } }), /labelPrefix must be a string/);
  assert.throws(
    () => mount({ config: { logDir, labelPrefix: 'omp\n· ' } }),
    /labelPrefix must not contain control characters/,
  );
  assert.throws(
    () => mount({ config: { logDir, labelPrefix: 'omp\u0007· ' } }),
    /labelPrefix must not contain control characters/,
  );
});

test('maxTime：配置后按固定顺序传 --max-time，省略时不传', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ config: { model: 'test-model', thinking: 'high', maxTime: '5m' } });

  await runTool(mounted, fakeParent(), { prompt: briefWith('限时', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));
  const { argv } = record;
  assert.deepEqual(
    argv.slice(argv.indexOf('--model'), argv.indexOf('--tools')),
    ['--model', 'test-model', '--thinking', 'high', '--max-time', '5m'],
  );

  const plainRecorded = recordPath();
  const plainMounted = mount();
  await runTool(plainMounted, fakeParent(), { prompt: briefWith('不限时', fixturePath, plainRecorded) });
  const plainRecord = JSON.parse(await readFile(plainRecorded, 'utf8'));
  assert.equal(plainRecord.argv.includes('--max-time'), false, 'maxTime is omitted by default');
});

test('labelPrefix 默认：descriptor 与父 catalog 的 label 都带 "omp · " 前缀', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  await runTool(mounted, parent, { prompt: briefWith('修一个 bug', fixturePath, recorded) });

  const descriptor = mounted.sessions.prepared[0].session.events
    .find((event) => event.type === 'subagent/descriptor');
  assert.equal(descriptor.data.label, 'omp · 修一个 bug');
  const catalog = parent.events.find((event) => event.type === 'subagent/catalog');
  assert.equal(catalog.data.label, 'omp · 修一个 bug');
});

test('labelPrefix 自定义：用配置的前缀替换默认值', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ config: { labelPrefix: '[OMP] ' } });

  await runTool(mounted, parent, { prompt: briefWith('自定义前缀', fixturePath, recorded) });

  const catalog = parent.events.find((event) => event.type === 'subagent/catalog');
  assert.equal(catalog.data.label, '[OMP] 自定义前缀');
});

test('labelPrefix 空字符串：label 保持解析结果，不加前缀', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount({ config: { labelPrefix: '' } });

  await runTool(mounted, parent, { prompt: briefWith('无前缀', fixturePath, recorded) });

  const catalog = parent.events.find((event) => event.type === 'subagent/catalog');
  assert.equal(catalog.data.label, '无前缀');
});

test('labelPrefix 作用于显式 label：显式 label 也加前缀', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  await runTool(mounted, parent, {
    prompt: briefWith('任务首行', fixturePath, recorded),
    label: '显式标签',
  });

  const catalog = parent.events.find((event) => event.type === 'subagent/catalog');
  assert.equal(catalog.data.label, 'omp · 显式标签');
});

test('labelPrefix 计入 60 字上限：prompt 首行加前缀后不超 60 字', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  await runTool(mounted, parent, { prompt: briefWith('首'.repeat(100), fixturePath, recorded) });

  const catalog = parent.events.find((event) => event.type === 'subagent/catalog');
  assert.equal(catalog.data.label.length, 60);
  assert.equal(catalog.data.label, `omp · ${'首'.repeat(60 - 'omp · '.length)}`);
});

test('临时目录清理：brief 目录在 run 结束后不存在', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const parent = fakeParent();
  const mounted = mount();

  await runTool(mounted, parent, { prompt: briefWith('清理', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));
  const briefPath = record.argv[record.argv.indexOf('--brief') + 1];
  assert.equal(record.env.TMPDIR, dirname(briefPath), 'TMPDIR must point at this run\'s scratch');
  assert.notEqual(record.env.TMPDIR, tmpdir(), 'scratch lives below, not at, the shared temp root');
  assert.match(basename(record.env.TMPDIR), /^subagent-omp-/);
  assert.equal(existsSync(dirname(briefPath)), false, 'brief 写在独立临时目录里，run 结束后删除');
});

test('日志 summary：不传 --log，精简日志含首行、回答、工具行、usage 与 stopReason', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('修一个 bug', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));

  assert.equal(record.argv.includes('--log'), false, 'summary mode must not tee the JSON event stream');
  const lines = (await readFile(value.logPath, 'utf8')).trimEnd().split('\n');
  assert.equal(lines[0], '修一个 bug');
  assert.equal(lines[1], '改完了：lib/index.js');
  assert.ok(lines.includes('tool bash 12ms ok'), `missing tool line in ${JSON.stringify(lines)}`);
  assert.ok(
    lines.some((line) => /^usage input=30 output=7 cacheRead=3 cacheWrite=4 reasoning=1 stopReason=completed session=[0-9a-f-]{36}$/.test(line)),
    `missing usage line in ${JSON.stringify(lines)}`,
  );
  assert.deepEqual(mounted.warned, []);
  assert.equal((await stat(value.logPath)).mode & 0o777, 0o600, 'summary log must be 600');
  assert.equal((await stat(dirname(value.logPath))).mode & 0o777, 0o700, 'log directory should be 700');
});

test('日志 full：argv 带 --log，logPath 就是交给封装的那个文件', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ config: { logMode: 'full' } });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('全量日志', fixturePath, recorded) });
  const record = JSON.parse(await readFile(recorded, 'utf8'));

  const index = record.argv.indexOf('--log');
  assert.ok(index > -1);
  assert.equal(record.argv[index + 1], value.logPath);
  assert.equal(dirname(value.logPath), join(root, 'logs'));
});

test('复用：传 session → 同一个子会话追加 turn 2，--resume 同一个 OMP session id', async () => {
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });
  const firstRecord = recordPath();
  const secondRecord = recordPath();
  const mounted = mount();
  const parent = fakeParent(undefined, mounted.log);

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  assert.equal(typeof first.session, 'string');
  assert.notEqual(first.session, '');
  const second = await runTool(mounted, parent, {
    prompt: briefWith('第二轮', secondFixture, secondRecord),
    session: first.session,
  });

  assert.equal(second.childSessionId, first.childSessionId);
  assert.equal(second.session, first.session);
  assert.equal(mounted.sessions.prepared.length, 1, 'a continuation must not prepare another child session');
  assert.equal(mounted.sessionData.created.length, 1, 'a continuation must not create another log');
  assert.equal(mounted.log.filter((entry) => entry === 'data:flush').length, 1, 'a continuation must not flush writable data again');

  const session = mounted.sessions.prepared[0].session;
  const types = session.events.map((event) => event.type);
  assert.equal(types.filter((type) => type === 'subagent/descriptor').length, 1);
  assert.equal(types.filter((type) => type === 'user/message').length, 2, 'each turn carries its own task text');
  assert.deepEqual(
    session.events.filter((event) => event.type === 'turn/start').map((event) => event.data),
    [{ turn: 1 }, { turn: 2 }],
  );
  assert.deepEqual(
    session.events.filter((event) => event.type === 'turn/end').map((event) => event.data),
    [{ turn: 1, reason: { kind: 'completed' } }, { turn: 2, reason: { kind: 'completed' } }],
  );
  // Steps restart at 1 inside the new turn.
  assert.deepEqual(
    session.events.filter((event) => event.type === 'step/start').map((event) => event.data),
    [
      { turn: 1, step: 1 },
      { turn: 1, step: 2 },
      { turn: 2, step: 1 },
      { turn: 2, step: 2 },
    ],
  );
  assert.equal(
    parent.events.filter((event) => event.type === 'subagent/catalog').length,
    1,
    'the catalog row belongs to the delegation, not to each turn',
  );

  const firstArgv = JSON.parse(await readFile(firstRecord, 'utf8')).argv;
  const secondArgv = JSON.parse(await readFile(secondRecord, 'utf8')).argv;
  const firstOmpSessionId = firstArgv[firstArgv.indexOf('--session-id') + 1];
  const secondOmpSessionId = secondArgv[secondArgv.indexOf('--resume') + 1];
  assert.equal(firstOmpSessionId, secondOmpSessionId, 'OMP continues the same stored session');
  assert.notEqual(firstOmpSessionId, first.session, 'the OMP id is internal; the tool returns the DSH child id');
  assert.equal(firstArgv.includes('--resume'), false, 'a fresh delegation must use --session-id');
  assert.equal(secondArgv.includes('--session-id'), false, 'a continuation must not use --session-id');
  assert.equal(firstArgv[firstArgv.indexOf('--session-dir') + 1], join(homeRoot, '.dsh', 'omp-sessions'));
  assert.equal(secondArgv[secondArgv.indexOf('--session-dir') + 1], join(homeRoot, '.dsh', 'omp-sessions'));
  assert.equal(firstArgv[firstArgv.indexOf('--cwd') + 1], root);
  assert.equal(secondArgv[secondArgv.indexOf('--cwd') + 1], root);
  assert.equal(firstArgv.includes('--no-session'), false);
  assert.equal(secondArgv.includes('--no-session'), false);

  // Both runs flushed child and parent, and neither released the child.
  assert.equal(mounted.sessions.flushes.length, 4);
  assert.deepEqual(mounted.sessionData.closed, []);
  assert.equal(mounted.sessions.detached.length, 0);

  const secondLog = await readFile(second.logPath, 'utf8');
  assert.match(secondLog, /^第二轮/);
  assert.match(secondLog, new RegExp(`session=${second.childSessionId}`));
});

test('session 事件校验：id 不匹配 → error，诊断写清期望与实际', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson(structuredRecords({ sessionId: 'omp-wrong-session' })),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('错 id', fixturePath, recorded) });
  assert.equal(value.stopReason, 'error');
  assert.equal(value.output, '');
  assert.match(value.diagnostic, /OMP session event id mismatch: expected "[0-9a-f-]+", got "omp-wrong-session"/);
  const turnEnd = mounted.sessions.prepared[0].session.events.find((event) => event.type === 'turn/end');
  assert.equal(turnEnd.data.reason.kind, 'error');
});

test('session 事件校验：cwd 不匹配 → error，诊断写清期望与实际', async () => {
  const wrongCwd = join(root, 'session-wrong-cwd');
  await mkdir(wrongCwd, { recursive: true });
  const fixturePath = await writeFixture({
    stdout: ndjson(structuredRecords({ sessionCwd: wrongCwd })),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('错 cwd', fixturePath, recorded) });
  assert.equal(value.stopReason, 'error');
  assert.match(value.diagnostic, /OMP session event cwd mismatch: expected/);
  assert.ok(value.diagnostic.includes(wrongCwd), 'diagnostic must name the actual cwd');
  const turnEnd = mounted.sessions.prepared[0].session.events.find((event) => event.type === 'turn/end');
  assert.equal(turnEnd.data.reason.kind, 'error');
});

test('续跑不能换 cwd：显式不同目录在起进程前拒绝', async () => {
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const otherCwd = join(root, 'resume-other-cwd');
  await mkdir(otherCwd, { recursive: true });
  const mounted = mount();
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, recordPath()) });
  assert.equal(first.stopReason, 'completed');
  const secondRecord = recordPath();
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });

  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, secondRecord),
      session: first.session,
      cwd: otherCwd,
    }),
    /cannot continue session .* with a different cwd/,
  );
  assert.equal(existsSync(secondRecord), false, 'different cwd must fail before spawning');
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessionData.created.length, 1);
});

test('续跑 cwd realpath：同一目录的软链写法可以续跑', async () => {
  const realCwd = join(root, 'resume-real-cwd');
  const linkCwd = join(root, 'resume-link-cwd');
  await mkdir(realCwd, { recursive: true });
  await symlink(realCwd, linkCwd, 'dir');
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });
  const secondRecord = recordPath();
  const mounted = mount();
  const parent = fakeParent();

  const first = await runTool(mounted, parent, {
    prompt: briefWith('第一轮', firstFixture, recordPath()),
    cwd: realCwd,
  });
  const second = await runTool(mounted, parent, {
    prompt: briefWith('第二轮', secondFixture, secondRecord),
    session: first.session,
    cwd: linkCwd,
  });
  const secondArgv = JSON.parse(await readFile(secondRecord, 'utf8')).argv;

  assert.equal(second.stopReason, 'completed');
  assert.equal(second.output, '第二轮');
  assert.equal(secondArgv[secondArgv.indexOf('--cwd') + 1], realCwd, 'continuation keeps the stored cwd');
});

test('续跑会话文件：没有匹配的 OMP session 文件时拒绝', async () => {
  const sessionDir = join(root, 'resume-no-file-sessions');
  const firstFixture = await writeFixture({
    createSessionFile: false,
    stdout: ndjson(structuredRecords({ text: '第一轮' })),
  });
  const firstRecord = recordPath();
  const mounted = mount({ config: { sessionDir } });
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const { ompSessionId } = await ompRunIdentity(firstRecord);
  const suffix = `_${ompSessionId}.jsonl`;
  const files = (await readdir(sessionDir)).filter((name) => name.endsWith(suffix));
  assert.deepEqual(files, [], 'fixture intentionally created no session file');
  const secondRecord = recordPath();
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });

  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, secondRecord),
      session: first.session,
    }),
    /no stored OMP session file matching/,
  );
  assert.equal(existsSync(secondRecord), false);
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.deepEqual(await lockFiles(sessionDir), [], 'a refused continuation must release its lock');
});

test('续跑会话文件：多个匹配文件时拒绝并列出文件名', async () => {
  const sessionDir = join(root, 'resume-duplicate-sessions');
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const firstRecord = recordPath();
  const mounted = mount({ config: { sessionDir } });
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const { ompSessionId } = await ompRunIdentity(firstRecord);
  const suffix = `_${ompSessionId}.jsonl`;
  const existing = (await readdir(sessionDir)).filter((name) => name.endsWith(suffix));
  assert.equal(existing.length, 1);
  const duplicate = `20260102T000000_${ompSessionId}.jsonl`;
  await writeFile(join(sessionDir, duplicate), '{}\n', 'utf8');
  const secondRecord = recordPath();
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });

  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, secondRecord),
      session: first.session,
    }),
    (error) => {
      assert.match(error.message, /multiple stored OMP session files match OMP session/);
      assert.ok(error.message.includes(existing[0]), 'error must list the first matching filename');
      assert.ok(error.message.includes(duplicate), 'error must list the duplicate filename');
      return true;
    },
  );
  assert.equal(existsSync(secondRecord), false);
  assert.deepEqual(await lockFiles(sessionDir), [], 'a refused continuation must release its lock');
});

test('跨进程锁：活 PID 锁存在时续跑拒绝，不建会话不起进程', async () => {
  const sessionDir = join(root, 'live-lock-sessions');
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const firstRecord = recordPath();
  const mounted = mount({ config: { sessionDir } });
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const { ompSessionId } = await ompRunIdentity(firstRecord);
  const lockPath = join(sessionDir, '.locks', `${ompSessionId}.lock`);
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
  const secondRecord = recordPath();
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });

  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, secondRecord),
      session: first.session,
    }),
    new RegExp(`OMP session ${ompSessionId} is already running in another process \\(pid ${process.pid}\\)`),
  );
  assert.equal(existsSync(secondRecord), false, 'a live cross-process lock must fail before spawning');
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessionData.created.length, 1);
  await rm(lockPath, { force: true });
});

test('跨进程锁：陈旧 PID 锁拒绝且保留，手工删除后可继续续跑', async () => {
  const sessionDir = join(root, 'stale-lock-sessions');
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const firstRecord = recordPath();
  const mounted = mount({ config: { sessionDir } });
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const { ompSessionId } = await ompRunIdentity(firstRecord);
  const deadPid = exitedPid();
  assert.throws(() => process.kill(deadPid, 0), (error) => error?.code === 'ESRCH');
  const lockPath = join(sessionDir, '.locks', `${ompSessionId}.lock`);
  const stalePayload = JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() });
  await writeFile(lockPath, stalePayload, { mode: 0o600 });
  const secondRecord = recordPath();
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });

  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, secondRecord),
      session: first.session,
    }),
    (error) => {
      assert.match(error.message, /stale OMP session lock at/);
      assert.ok(error.message.includes(lockPath));
      assert.ok(error.message.includes(`pid ${deadPid} is not running`));
      assert.match(error.message, /confirm no OMP run is active, remove the lock file manually, then retry/);
      return true;
    },
  );
  assert.equal(await readFile(lockPath, 'utf8'), stalePayload, 'a stale lock must be left in place');
  assert.equal(existsSync(secondRecord), false, 'a stale lock must fail before spawning');
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessionData.created.length, 1);
  assert.deepEqual(await lockFiles(sessionDir), [`${ompSessionId}.lock`]);

  await rm(lockPath);
  const resumedRecord = recordPath();
  const second = await runTool(mounted, parent, {
    prompt: briefWith('第二轮', secondFixture, resumedRecord),
    session: first.session,
  });
  assert.equal(second.stopReason, 'completed');
  assert.equal(second.output, '第二轮');
  assert.equal(existsSync(resumedRecord), true);
  assert.deepEqual(await lockFiles(sessionDir), [], 'a successful manual resume must release its lock');
});

test('跨进程锁并发回归：同一陈旧锁的并发尝试全部拒绝，锁保留且不双写', async () => {
  const sessionDir = join(root, 'stale-lock-concurrent');
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const firstRecord = recordPath();
  const mounted = mount({ config: { sessionDir } });
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const { ompSessionId } = await ompRunIdentity(firstRecord);
  const deadPid = exitedPid();
  const lockPath = join(sessionDir, '.locks', `${ompSessionId}.lock`);
  const stalePayload = JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() });
  await writeFile(lockPath, stalePayload, { mode: 0o600 });

  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords({ text: '不该写入' })) });
  const attemptRecordA = recordPath();
  const attemptRecordB = recordPath();
  const attempts = await Promise.allSettled([
    runTool(mounted, parent, {
      prompt: briefWith('并发尝试 A', fixturePath, attemptRecordA),
      session: first.session,
    }),
    runTool(mounted, parent, {
      prompt: briefWith('并发尝试 B', fixturePath, attemptRecordB),
      session: first.session,
    }),
  ]);

  for (const attempt of attempts) {
    assert.equal(attempt.status, 'rejected');
    assert.match(attempt.reason.message, /stale OMP session lock at|is already running/);
  }
  assert.ok(
    attempts.some((attempt) => /stale OMP session lock at/.test(attempt.reason.message)),
    'at least one attempt must reach the stale lock and fail closed',
  );
  assert.equal(existsSync(attemptRecordA), false, 'no concurrent attempt may spawn the wrapper');
  assert.equal(existsSync(attemptRecordB), false, 'no concurrent attempt may spawn the wrapper');
  assert.equal(await readFile(lockPath, 'utf8'), stalePayload, 'the stale lock must remain unchanged');
  assert.deepEqual(await lockFiles(sessionDir), [`${ompSessionId}.lock`], 'no new lock may replace the stale lock');
  assert.equal(mounted.sessions.prepared.length, 1, 'no new DSH child session may be created');
  assert.equal(mounted.sessionData.created.length, 1, 'no new child session data may be created');
});

test('锁生命周期：session/.locks 700、锁 600，成功/失败/取消后都释放', async () => {
  const successDir = join(root, 'lock-lifecycle-success');
  const successRecord = recordPath();
  const successFixture = await writeFixture({
    delayMs: 120,
    stdout: ndjson(structuredRecords({ text: '成功' })),
  });
  const successMount = mount({ config: { sessionDir: successDir } });
  const successRunning = runTool(successMount, fakeParent(), {
    prompt: briefWith('成功', successFixture, successRecord),
  });
  await waitForFile(successRecord);
  const { ompSessionId } = await ompRunIdentity(successRecord);
  const lockPath = join(successDir, '.locks', `${ompSessionId}.lock`);
  await waitFor(() => existsSync(lockPath), 2_000);
  assert.equal((await stat(successDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(successDir, '.locks'))).mode & 0o777, 0o700);
  assert.equal((await stat(lockPath)).mode & 0o777, 0o600);
  const owner = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.startedAt, 'string');
  const success = await successRunning;
  assert.equal(success.stopReason, 'completed');
  assert.deepEqual(await lockFiles(successDir), [], 'successful run must release its lock');

  const failureDir = join(root, 'lock-lifecycle-failure');
  const failureRecord = recordPath();
  const failureFixture = await writeFixture({ delayMs: 80, exitCode: 2, stderr: 'boom\n' });
  const failureMount = mount({ config: { sessionDir: failureDir } });
  const failure = await runTool(failureMount, fakeParent(), {
    prompt: briefWith('失败', failureFixture, failureRecord),
  });
  assert.equal(failure.stopReason, 'error');
  assert.deepEqual(await lockFiles(failureDir), [], 'failed run must release its lock');

  const cancelDir = join(root, 'lock-lifecycle-cancel');
  const cancelRecord = recordPath();
  const cancelFixture = await writeFixture({ delayMs: 30_000 });
  const cancelMount = mount({ config: { sessionDir: cancelDir } });
  const controller = new AbortController();
  const cancelRunning = runTool(cancelMount, fakeParent(), {
    prompt: briefWith('取消', cancelFixture, cancelRecord),
  }, { signal: controller.signal });
  await waitForFile(cancelRecord);
  const cancelIdentity = await ompRunIdentity(cancelRecord);
  await waitFor(() => existsSync(join(cancelDir, '.locks', `${cancelIdentity.ompSessionId}.lock`)), 2_000);
  controller.abort();
  const aborted = await cancelRunning;
  assert.equal(aborted.stopReason, 'aborted');
  assert.deepEqual(await lockFiles(cancelDir), [], 'cancelled run must release its lock');
});

test('复用未知 session：抛清楚错误，不建新会话也不起进程', async () => {
  const recorded = recordPath();
  const mounted = mount();
  const parent = fakeParent();

  await assert.rejects(
    () => runTool(mounted, parent, { prompt: briefWith('未知', join(root, 'no-fixture.json'), recorded), session: 'session-not-here' }),
    /session session-not-here is not continuable in this host process; omit session to start a new one/,
  );
  assert.deepEqual(mounted.sessions.prepared, []);
  assert.equal(existsSync(recorded), false);
});

test('复用并发：同一 session 正在跑时再次调用直接报错', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()), delayMs: 30_000 });
  const recorded = recordPath();
  const mounted = mount();
  const parent = fakeParent();
  const controller = new AbortController();

  const running = runTool(mounted, parent, { prompt: briefWith('长任务', fixturePath, recorded) }, {
    signal: controller.signal,
  });
  await waitForFile(recorded);
  await waitFor(() => mounted.sessions.prepared.length === 1);
  const id = mounted.sessions.prepared[0].session.id;

  await assert.rejects(
    () => runTool(mounted, parent, { prompt: '接着干', session: id }),
    new RegExp(`session ${id} is already running`),
  );
  controller.abort();
  const value = await running;
  assert.equal(value.stopReason, 'aborted');
});

test('卸载：ctx.effect 释放保留的 sessionData，之后该 session 不再可续', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount();
  const parent = fakeParent();

  const value = await runTool(mounted, parent, { prompt: briefWith('卸载', fixturePath, recorded) });
  const session = mounted.sessions.prepared[0].session;
  assert.equal(mounted.disposers.length, 1, 'apply must register one unload effect');
  assert.equal(mounted.sessions.detached.length, 0);

  await mounted.disposers[0]();

  assert.deepEqual(mounted.sessions.detached.map((entry) => entry.id), [session.id]);
  assert.deepEqual(mounted.sessionData.closed, [session.id]);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.log.indexOf(`sessions:flush:${session.id}`) < mounted.log.indexOf('sessions:detach'));
  assert.ok(mounted.log.indexOf('sessions:detach') < mounted.log.indexOf('data:close'));

  await assert.rejects(
    () => runTool(mounted, parent, { prompt: '再来', session: value.session }),
    /is not continuable in this host process/,
  );
});

test('续跑后卸载：保留会话继续一次期间不关闭，卸载时只关闭一次', async () => {
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });
  const firstRecord = recordPath();
  const secondRecord = recordPath();
  const mounted = mount();
  const parent = fakeParent();

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', firstFixture, firstRecord) });
  const second = await runTool(mounted, parent, {
    prompt: briefWith('第二轮', secondFixture, secondRecord),
    session: first.session,
  });

  assert.equal(second.childSessionId, first.childSessionId);
  assert.equal(mounted.sessionData.created.length, 1, 'continuation reuses the retained data');
  assert.equal(mounted.log.filter((entry) => entry === 'data:flush').length, 1, 'entering is the only data.flush');
  assert.deepEqual(mounted.sessionData.closed, []);
  assert.equal(mounted.sessions.detached.length, 0);

  await mounted.disposers[0]();

  const session = mounted.sessions.prepared[0].session;
  assert.deepEqual(mounted.sessions.detached.map((entry) => entry.id), [session.id]);
  assert.deepEqual(mounted.sessionData.closed, [session.id]);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  const flushAt = mounted.log.lastIndexOf(`sessions:flush:${session.id}`);
  const detachAt = mounted.log.indexOf('sessions:detach');
  const closeAt = mounted.log.indexOf('data:close');
  assert.ok(flushAt < detachAt);
  assert.ok(detachAt < closeAt);
});

test('关闭失败：卸载时 data.close 抛错 → 只 warn，卸载不抛出', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ sessionDataOptions: { closeError: new Error('close refused') } });
  const parent = fakeParent();

  await runTool(mounted, parent, { prompt: briefWith('关闭失败', fixturePath, recorded) });
  await assert.doesNotReject(() => mounted.disposers[0]());

  assert.equal(mounted.sessions.detached.length, 1);
  assert.equal(mounted.log.filter((entry) => entry === 'data:close').length, 1);
  assert.ok(mounted.warned.some((line) => /could not close the child session data: close refused/.test(line)));
});

test('降级：sessions 缺失 → 结果照常返回，不建子会话', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ noSessions: true });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('任务', fixturePath, recorded) });
  assert.equal(value.output, '改完了：lib/index.js');
  assert.equal(value.childSessionId, '');
  assert.match(mounted.warned[0], /sessions service is unavailable/);
});

test('降级：sessionData.create 抛错 → 结果照常返回，只 warn', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const recorded = recordPath();
  const mounted = mount({ sessionDataOptions: { createError: new Error('create refused') } });

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('任务', fixturePath, recorded) });
  assert.equal(value.output, '改完了：lib/index.js');
  assert.equal(value.childSessionId, '');
  assert.equal(mounted.sessions.prepared.length, 0);
  assert.equal(mounted.sessionData.created.length, 0);
  assert.ok(mounted.warned.some((line) => /create refused/.test(line)));
});

test('usage：reasoningTokens 与 reasoning 都映射到 DSH reasoningTokens', async () => {
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '一' }], usage: { input: 1, output: 2, reasoningTokens: 3 } }),
      { type: 'turn_end' },
      { type: 'turn_start' },
      assistantEnd({ content: [{ type: 'text', text: '二' }], usage: { input: 4, output: 5, reasoning: 6 } }),
      { type: 'turn_end' },
      { type: 'agent_settled', aborted: false },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('usage', fixturePath, recorded) });
  const assistants = mounted.sessions.prepared[0].session.events
    .filter((event) => event.type === 'assistant/message');
  assert.deepEqual(assistants[0].data.usage, { inputTokens: 1, outputTokens: 2, reasoningTokens: 3 });
  assert.deepEqual(assistants[1].data.usage, { inputTokens: 4, outputTokens: 5, reasoningTokens: 6 });
  assert.equal(value.output, '二');
});

test('OMP 自报取消：message_end/turn_end aborted 且没有 agent_end → aborted，保留部分文本', async () => {
  const aborted = assistantMessage({
    content: [{ type: 'text', text: '半截' }],
    stopReason: 'aborted',
    errorMessage: 'Previous OMP process exited before completing the turn.',
  });
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
      { type: 'turn_start' },
      { type: 'message_end', message: aborted },
      { type: 'turn_end', message: aborted, toolResults: [] },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('自报取消', fixturePath, recorded) });
  assert.equal(value.stopReason, 'aborted');
  assert.equal(value.output, '半截');
  assert.equal(value.diagnostic, undefined);
  const session = mounted.sessions.prepared[0].session;
  const assistant = session.events.find((event) => event.type === 'assistant/message');
  assert.deepEqual(assistant.data.message.content, [{ type: 'text', text: '半截' }]);
  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd.data, { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } });
});

test('OMP 自报错误：进程退出 0 但 message_end/turn_end 是 error → stopReason error 与诊断', async () => {
  const errorText = '500 probe server error (type=server_error)';
  const failed = assistantMessage({ content: [], stopReason: 'error', errorMessage: errorText });
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
      { type: 'turn_start' },
      { type: 'message_end', message: failed },
      { type: 'turn_end', message: failed, toolResults: [] },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('服务端错误', fixturePath, recorded) });
  assert.equal(value.stopReason, 'error');
  assert.equal(value.output, '');
  assert.match(value.diagnostic, /^OMP error: 500 probe server error \(type=server_error\)/);
  const session = mounted.sessions.prepared[0].session;
  const assistant = session.events.find((event) => event.type === 'assistant/message');
  assert.deepEqual(assistant.data.message.content, [{ type: 'text', text: `OMP error: ${errorText}` }]);
  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd.data, {
    turn: 1,
    reason: { kind: 'error', error: { message: `OMP error: ${errorText}`, code: 'UNKNOWN' } },
  });
  const rendered = mounted.definition.output.render({}, value)[0].text;
  assert.match(rendered, /OMP error: 500 probe server error/);
  assert.match(rendered, /omp run status: error/);
});

test('重试：error 尝试 → auto_retry_start → 成功 → completed', async () => {
  const transient = assistantMessage({ content: [], stopReason: 'error', errorMessage: 'temporary 500' });
  const success = assistantMessage({ content: [{ type: 'text', text: '重试成功' }], stopReason: 'stop' });
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
      { type: 'turn_start' },
      { type: 'message_end', message: transient },
      { type: 'turn_end', message: transient, toolResults: [] },
      {
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 10,
        delayMs: 10,
        errorMessage: 'temporary 500',
        errorId: 'err-1',
      },
      { type: 'agent_end', messages: [], isTerminal: false, yielded: false },
      { type: 'turn_start' },
      { type: 'message_end', message: success },
      { type: 'turn_end', message: success, toolResults: [] },
      { type: 'agent_end', messages: [], isTerminal: true, yielded: true },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('重试', fixturePath, recorded) });
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.output, '重试成功');
  assert.equal(value.diagnostic, undefined);
  const session = mounted.sessions.prepared[0].session;
  const assistants = session.events.filter((event) => event.type === 'assistant/message');
  assert.deepEqual(assistants.map((event) => event.data.message.content), [
    [{ type: 'text', text: 'OMP error: temporary 500' }],
    [{ type: 'text', text: '重试成功' }],
  ]);
  const turnEnds = session.events.filter((event) => event.type === 'turn/end');
  assert.equal(turnEnds.length, 1);
  assert.deepEqual(turnEnds[0].data, { turn: 1, reason: { kind: 'completed' } });
});

test('turn_end.message 也更新最终状态，且部分文本不被 errorMessage 覆盖', async () => {
  const ok = assistantMessage({ content: [{ type: 'text', text: '部分文本' }], stopReason: 'stop' });
  const failed = assistantMessage({
    content: [{ type: 'text', text: '部分文本' }],
    stopReason: 'error',
    errorMessage: 'final error via turn_end',
  });
  const fixturePath = await writeFixture({
    stdout: ndjson([
      { type: 'session', version: 3, id: '__OMP_SESSION_ID__', cwd: '__OMP_CWD__' },
      { type: 'turn_start' },
      { type: 'message_end', message: ok },
      { type: 'turn_end', message: failed, toolResults: [] },
    ]),
  });
  const recorded = recordPath();
  const mounted = mount();

  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('turn_end 状态', fixturePath, recorded) });
  assert.equal(value.stopReason, 'error');
  assert.equal(value.output, '部分文本');
  assert.match(value.diagnostic, /final error via turn_end/);
  const session = mounted.sessions.prepared[0].session;
  const assistant = session.events.find((event) => event.type === 'assistant/message');
  assert.deepEqual(assistant.data.message.content, [{ type: 'text', text: '部分文本' }]);
});

test('宿主权限闸门：仅 danger-full-access 放行；其他模式拒绝且不建会话不起进程', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  for (const mode of ['workspace-write', 'read-only']) {
    const recorded = recordPath();
    const parent = fakeParent();
    const mounted = mount({ sandboxMode: mode, config: { allowHostAccess: true } });

    await assert.rejects(
      () => runTool(mounted, parent, { prompt: briefWith(mode, fixturePath, recorded) }),
      (error) => {
        assert.match(error.message, /refusing to start OMP/);
        assert.match(error.message, /danger-full-access/);
        assert.match(error.message, /cwd is not a write boundary/);
        return true;
      },
    );
    assert.equal(mounted.sandboxCalls.length, 1);
    assert.equal(mounted.sandboxCalls[0].session, parent);
    assert.deepEqual(mounted.sessions.prepared, []);
    assert.equal(mounted.sessionData.created.length, 0);
    assert.equal(existsSync(recorded), false, `${mode} must fail before spawning`);
  }

  const recorded = recordPath();
  const mounted = mount({ sandboxMode: 'danger-full-access' });
  const value = await runTool(mounted, fakeParent(), { prompt: briefWith('allowed', fixturePath, recorded) });
  assert.equal(value.stopReason, 'completed');
  assert.equal(existsSync(recorded), true);
});

test('宿主权限闸门：sandboxPolicy 缺失、抛错或模式非法时一律拒绝', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const cases = [
    { name: 'missing', options: { noSandboxPolicy: true }, pattern: /sandboxPolicy service is unavailable/ },
    { name: 'throws', options: { sandboxResolveError: new Error('policy broke') }, pattern: /could not verify.*policy broke/ },
    { name: 'invalid', options: { sandboxMode: 'custom' }, pattern: /invalid mode \(custom\)/ },
  ];

  for (const item of cases) {
    const recorded = recordPath();
    const mounted = mount(item.options);
    await assert.rejects(
      () => runTool(mounted, fakeParent(), { prompt: briefWith(item.name, fixturePath, recorded) }),
      item.pattern,
    );
    assert.deepEqual(mounted.sessions.prepared, [], `${item.name} must fail before opening a child session`);
    assert.equal(mounted.sessionData.created.length, 0);
    assert.equal(existsSync(recorded), false, `${item.name} must fail before spawning`);
  }
});

test('宿主权限闸门：每次续跑都重新检查，父会话收紧后拒绝，恢复后可续', async () => {
  const firstFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第一轮' })) });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '第二轮' })) });
  const mounted = mount();
  const parent = fakeParent();

  const first = await runTool(mounted, parent, {
    prompt: briefWith('第一轮', firstFixture, recordPath()),
  });
  assert.equal(first.stopReason, 'completed');

  mounted.sandboxState.mode = 'workspace-write';
  const deniedRecord = recordPath();
  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('第二轮', secondFixture, deniedRecord),
      session: first.session,
    }),
    /workspace-write.*refusing to start OMP/,
  );
  assert.equal(existsSync(deniedRecord), false);
  assert.equal(mounted.sessions.prepared.length, 1);
  assert.equal(mounted.sessionData.created.length, 1);

  mounted.sandboxState.mode = 'danger-full-access';
  const resumedRecord = recordPath();
  const second = await runTool(mounted, parent, {
    prompt: briefWith('第二轮', secondFixture, resumedRecord),
    session: first.session,
  });
  assert.equal(second.stopReason, 'completed');
  assert.equal(second.session, first.session);
  assert.equal(existsSync(resumedRecord), true);
  assert.equal(mounted.sandboxCalls.length, 3);
});

test('续跑归属：别的父会话不能续跑这个 child session', async () => {
  const fixturePath = await writeFixture({ stdout: ndjson(structuredRecords()) });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '不该运行' })) });
  const mounted = mount();
  const parent = fakeParent();
  const otherParent = fakeSession('parent-2', { cwd: root, delegationDepth: 1 }, mounted.log, 'parent');

  const first = await runTool(mounted, parent, { prompt: briefWith('第一轮', fixturePath, recordPath()) });
  const otherRecord = recordPath();
  await assert.rejects(
    () => runTool(mounted, otherParent, {
      prompt: briefWith('越权续跑', secondFixture, otherRecord),
      session: first.session,
    }),
    /belongs to another parent session \(parent-1\)/,
  );
  assert.equal(existsSync(otherRecord), false);
  assert.equal(mounted.sessions.prepared.length, 1);
});

test('取消整组：忽略 SIGTERM 的孙进程宽限期后被 SIGKILL，续跑等旧进程组退出', async () => {
  const grandchildPidFile = artifactPath('grandchild.pid');
  const grandchildReadyFile = artifactPath('grandchild.ready');
  const firstFixture = await writeFixture({
    ignoreTerm: true,
    spawnGrandchild: true,
    grandchildIgnoreTerm: true,
    grandchildReadyFile,
    grandchildPidFile,
    delayMs: 30_000,
  });
  const secondFixture = await writeFixture({ stdout: ndjson(structuredRecords({ text: '恢复了' })) });
  const firstRecord = recordPath();
  const mounted = mount({ config: { graceMs: 80 } });
  const parent = fakeParent();
  const controller = new AbortController();

  const running = runTool(mounted, parent, {
    prompt: briefWith('长任务', firstFixture, firstRecord),
  }, { signal: controller.signal });
  await waitForFile(firstRecord);
  await waitForFile(grandchildReadyFile);
  const childId = mounted.sessions.prepared[0].session.id;
  const grandchildPid = Number((await readFile(grandchildPidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  assert.doesNotThrow(() => process.kill(grandchildPid, 0), 'grandchild should be alive before abort');

  const abortedAt = Date.now();
  controller.abort();
  const overlappingRecord = recordPath();
  await assert.rejects(
    () => runTool(mounted, parent, {
      prompt: briefWith('抢跑续跑', secondFixture, overlappingRecord),
      session: childId,
    }),
    new RegExp(`session ${childId} is already running`),
  );
  assert.equal(existsSync(overlappingRecord), false, 'a continuation must not start during group teardown');

  const aborted = await running;
  assert.equal(aborted.stopReason, 'aborted');
  assert.ok(Date.now() - abortedAt >= 60, 'the SIGTERM grace window must elapse before SIGKILL');
  assert.throws(
    () => process.kill(grandchildPid, 0),
    (error) => error?.code === 'ESRCH',
    'the ignored-SIGTERM grandchild must be gone after the grace window',
  );

  const resumedRecord = recordPath();
  const resumed = await runTool(mounted, parent, {
    prompt: briefWith('恢复', secondFixture, resumedRecord),
    session: childId,
  });
  assert.equal(resumed.stopReason, 'completed');
  assert.equal(resumed.output, '恢复了');
  assert.equal(resumed.session, childId);
  assert.equal(existsSync(resumedRecord), true);
  const session = mounted.sessions.prepared[0].session;
  assert.deepEqual(
    session.events.filter((event) => event.type === 'turn/start').map((event) => event.data),
    [{ turn: 1 }, { turn: 2 }],
  );
});

test('SIGKILL 兜底：包装脚本忽略 SIGTERM 并留下凭据标记，插件在整组退出后删除 scratch', async () => {
  const markerRecord = artifactPath('scratch-marker.json');
  const recorded = recordPath();
  const fixturePath = await writeFixture({
    ignoreTerm: true,
    delayMs: 30_000,
    scratchMarkerRecord: markerRecord,
  });
  const mounted = mount({ config: { graceMs: 60 } });
  const controller = new AbortController();

  const running = runTool(mounted, fakeParent(), {
    prompt: briefWith('留下标记', fixturePath, recorded),
  }, { signal: controller.signal });
  await waitForFile(recorded);
  await waitForFile(markerRecord);

  const record = JSON.parse(await readFile(recorded, 'utf8'));
  const marker = JSON.parse(await readFile(markerRecord, 'utf8'));
  assert.equal(record.env.TMPDIR, marker.tempRoot);
  assert.ok(marker.marker.startsWith(`${marker.tempRoot}/`), 'the marker must live inside the plugin scratch');
  assert.match(basename(marker.tempRoot), /^subagent-omp-/);
  assert.notEqual(marker.tempRoot, tmpdir());
  assert.equal(existsSync(marker.marker), true);

  controller.abort();
  const value = await running;
  assert.equal(value.stopReason, 'aborted');
  assert.throws(
    () => process.kill(record.pid, 0),
    (error) => error?.code === 'ESRCH',
    'the SIGTERM-ignoring wrapper must be killed by the group SIGKILL',
  );
  assert.equal(existsSync(marker.marker), false, 'the credential/agent marker inside scratch must be gone');
  assert.equal(existsSync(marker.tempRoot), false, 'the plugin scratch tree must be removed after the group exits');
});
