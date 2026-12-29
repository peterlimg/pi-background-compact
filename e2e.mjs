import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@earendil-works/pi-coding-agent');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(`${root}/dist/index.js`);
const { createAssistantMessageEventStream } = await import(`${root}/node_modules/@earendil-works/pi-ai/dist/index.js`);
const extension = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'pi-compact-'));
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
let tokens = 80000;
let summaries = 0;
const summaryInputs = [];
let stall = false;
let finishSummary;
let aborted = false;
let ignoreAbort = false;
let overflow = false;
let summaryModel = { responseModel: 'test-2026-12-29' };

function streamSimple(model, context, options) {
  const stream = createAssistantMessageEventStream();
  const summary = options.cacheRetention === 'none';
  if (summary) summaryInputs.push(JSON.stringify(context.messages));
  const text = summary ? `checkpoint ${++summaries}` : 'response';
  const message = { role: 'assistant', model: model.id, provider: model.provider, api: model.api,
    content: [{ type: 'text', text }], timestamp: Date.now(), stopReason: 'stop',
    usage: { ...cost, totalTokens: tokens, input: tokens - 1, output: 1, cost } };
  if (summary) Object.assign(message, summaryModel);
  if (!summary && overflow) {
    overflow = false;
    stream.push({ type: 'error', reason: 'error', error: { ...message, stopReason: 'error', errorMessage: 'context window exceeded' } });
  } else if (summary && stall) {
    stall = false;
    finishSummary = (reason = 'stop') => stream.push({ type: 'done', reason, message: { ...message, stopReason: reason } });
    options.signal.addEventListener('abort', () => {
      aborted = true;
      if (ignoreAbort) return;
      setImmediate(() => stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } }));
    });
  } else {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
  }
  return stream;
}

const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
let session;
try {
  const provider = { api: 'offline-test', baseUrl: 'https://example.invalid', apiKey: 'offline', streamSimple,
    models: ['test', 'other'].map(id => ({ id, name: id, input: ['text'], reasoning: false, contextWindow: 100000, maxTokens: 4096, cost,
      compat: { allowedFallbackModels: [{ provider: 'fixture', model: 'fallback', cost }] } })) };
  mkdirSync(join(dir, 'extensions'));
  symlinkSync(extension, join(dir, 'extensions/background-compact'));
  runtime.registerProvider('fixture', provider);
  let manager = SessionManager.create(dir, dir);
  const errors = [];
  const open = async ({ keepRecentTokens = 100, model = 'test' } = {}) => {
    if (session) {
      session.dispose();
      manager = SessionManager.open(manager.getSessionFile(), dir);
    }
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir,
      extensionFactories: [pi => { pi.registerProvider('fixture', provider); }] });
    await resourceLoader.reload();
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens, reserveTokens: 10000 } });
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime: runtime, model: runtime.getModel('fixture', model),
      sessionManager: manager, settingsManager, resourceLoader, noTools: true }));
    await session.bindExtensions({ onError: e => errors.push(e.error) });
  };
  await open();
  const turn = async (prompt, size) => {
    tokens = size;
    // Pi treats responses in the same millisecond as the last checkpoint as stale.
    while (Date.parse(latest()?.timestamp) >= Date.now()) await new Promise(resolve => setTimeout(resolve, 1));
    await session.prompt(prompt);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
  };
  const latest = () => manager.getBranch().findLast(e => e.type === 'compaction');
  const saved = () => manager.getBranch().findLast(e => e.type === 'custom' && e.customType === 'background-compact:prepared:v1');
  const tail = 'recent '.repeat(100);
  manager.appendMessage({ role: 'user', content: 'read a file', timestamp: Date.now() });
  manager.appendMessage({ role: 'assistant', provider: 'fixture', model: 'test', api: 'offline-test',
    timestamp: Date.now(), stopReason: 'toolUse', usage: { ...cost, totalTokens: 1, cost },
    content: [{ type: 'toolCall', id: 'boundary', name: 'read', arguments: { path: 'first.txt' } },
      { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'first.txt' } }] });
  const exact = 'b'.repeat(1000) + 'c'.repeat(1000);
  manager.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'boundary', isError: false,
    content: [{ type: 'text', text: exact.slice(0, 1000) }, { type: 'text', text: exact.slice(1000) }], timestamp: Date.now() });
  const longResult = 'read started ' + 'a'.repeat(1250) + 'hidden middle' + 'b'.repeat(1250) + 'read finished';
  manager.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'call', isError: false,
    content: [{ type: 'text', text: longResult }], timestamp: Date.now() });
  await turn('first request', 59999);
  assert.equal(summaries, 0);
  await turn('original tail ' + tail, 60000);
  assert.equal(summaries, 1, 'background compaction should start at 60%');
  await open();
  assert(!JSON.stringify(manager.buildSessionProjection().messages).includes('checkpoint 1'));
  manager.appendMessage({ role: 'assistant', provider: 'fixture', model: 'test', api: 'offline-test',
    timestamp: Date.now(), stopReason: 'toolUse', usage: { ...cost, totalTokens: 61000, cost },
    content: [{ type: 'toolCall', id: 'update', name: 'edit', arguments: { path: 'later.txt' } }] });
  manager.appendMessage({ role: 'toolResult', toolName: 'edit', toolCallId: 'update', isError: false,
    content: [{ type: 'text', text: 'edit started ' + 'x'.repeat(2054) }, { type: 'text', text: 'result: incomplete' }], timestamp: Date.now() });
  await turn('intermediate change', 74000);
  assert.equal(summaries, 1, 'reopening the saved session must not repeat the first pass');
  await session.reload();
  const recent = 'new requirement ' + tail;
  await turn(recent, 92000);
  assert.equal(summaries, 2);
  assert(summaryInputs[0].includes(exact), 'preserve all 2,000 characters across text blocks');
  assert(summaryInputs[0].includes('read finished'), 'background prompt lost the tool result ending');
  assert.match(summaryInputs[0], /read started.*middle omitted.*read finished/);
  assert.doesNotMatch(summaryInputs[0], /hidden middle/);
  assert.equal(manager.getBranch().find(e => e.message?.toolCallId === 'call').message.content[0].text, longResult);
  assert.match(summaryInputs[0], /first request/);
  assert.doesNotMatch(summaryInputs[0], /original tail/);
  assert.match(summaryInputs[1], /original tail/);
  assert.match(summaryInputs[1], /intermediate change/);
  assert.match(summaryInputs[1], /edit started.*middle omitted.*result: incomplete/);
  assert.match(summaryInputs[1], /Additional focus: .*superseded.*completed.*current priorities/i);
  assert.deepEqual(latest().details.modifiedFiles, ['later.txt']);
  assert.doesNotMatch(summaryInputs[1], /new requirement|first request|checkpoint 1/);
  assert.equal(latest().fromHook, true);
  assert.equal(latest().tokensBefore, 92000);
  assert.match(latest().summary, /checkpoint 1[\s\S]*Later updates[\s\S]*take precedence[\s\S]*checkpoint 2/);
  assert.deepEqual(latest().details.readFiles, ['first.txt']);
  const usage = () => manager.getBranch().filter(e => e.kind === 'background_compact');
  assert.deepEqual(usage().map(e => e.model), ['test-2026-12-29', 'test-2026-12-29']);
  summaryModel = {};
  const retained = manager.buildSessionProjection().messages.filter(m => m.role === 'user');
  assert.equal(retained.length, 1);
  assert(JSON.stringify(retained[0].content).includes(recent));
  await open();
  await turn(tail, 80000);
  assert(summaries > 2, 'a consumed summary must not be reused');
  await session.compact('manual focus');
  assert.equal(latest().fromHook, false);
  assert.deepEqual(latest().details.readFiles, ['first.txt']);
  await session.prompt('/bg-compact off');
  const disabled = summaries;
  await turn(tail, 80000);
  assert.equal(summaries, disabled);
  await session.prompt('/bg-compact shadow');
  const shadow = summaries;
  const priorSave = saved();
  await turn(tail, 80000);
  assert(summaries > shadow);
  assert.equal(saved(), priorSave, 'shadow requests must not persist');
  const prepared = summaries;
  await turn('more work', 92000);
  assert(summaries > prepared);
  assert.equal(latest().fromHook, false);
  await session.prompt('/bg-compact on');
  const priorUsage = usage().length;
  stall = true;
  await turn(tail, 80000);
  const started = summaries;
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'compaction_start') setImmediate(finishSummary);
  });
  await turn('finish the existing summary', 92000);
  unsubscribe();
  assert.equal(aborted, false, 'threshold must not cancel a pending summary');
  assert.equal(summaries, started, 'threshold must not request a second summary');
  assert.equal(usage().length, priorUsage + 1);
  assert.equal(usage().at(-1).usage.totalTokens, 80000);
  assert.equal(latest().fromHook, true);
  assert(manager.buildSessionProjection().messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('finish the existing summary')));
  const target = manager.appendMessage({ role: 'user', content: 'obsolete detail', timestamp: Date.now() });
  const before = summaries;
  await turn(tail, 80000);
  assert(summaries > before);
  manager.appendContextEdit(target, { content: 'corrected detail' });
  const stale = latest();
  await open();
  await turn('keep correction', 92000);
  assert.notEqual(latest().id, stale.id);
  assert.equal(latest().fromHook, false);
  manager.appendMessage({ role: 'user', content: tail, timestamp: Date.now() });
  await session.compact();
  const prior = latest();
  const count = summaries;
  await turn(tail, 80000);
  assert(summaries > count);
  overflow = true;
  await turn('overflow', 40000);
  assert.notEqual(latest().id, prior.id);
  assert.equal(latest().fromHook, false);
  manager.appendMessage({ role: 'user', content: tail, timestamp: Date.now() });
  await session.compact();
  const beforeReload = usage().length;
  aborted = false;
  stall = true;
  await turn(tail, 81000);
  await session.reload();
  assert(aborted);
  assert.equal(usage().length, beforeReload + 1, 'reload must record delayed cancellation usage once');
  assert.equal(usage().at(-1).usage.totalTokens, 81000);
  const afterReload = summaries;
  await turn(tail, 80000);
  assert(summaries > afterReload, 'reloading should re-enable background compaction');
  await turn('use the prepared summary', 92000);
  assert.equal(latest().fromHook, true);
  const beforeFailure = usage().length;
  stall = true;
  await turn(tail, 60000);
  const truncate = session.subscribe(event => {
    if (event.type === 'compaction_start') setImmediate(finishSummary, 'length');
  });
  await turn('keep this after fallback', 92000);
  truncate();
  assert.equal(latest().fromHook, false);
  assert.equal(usage().length, beforeFailure + 1);
  assert(manager.buildSessionProjection().messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('keep this after fallback')));
  await turn(tail, 60000);
  const beforeUpdateFailure = usage().length;
  const beforeUpdate = latest().id;
  stall = true;
  const stopUpdate = session.subscribe(event => {
    if (event.type === 'compaction_start') setImmediate(() => finishSummary('length'));
  });
  await turn('retain after incomplete update ' + tail, 92000);
  stopUpdate();
  assert.notEqual(latest().id, beforeUpdate);
  assert.equal(latest().fromHook, false);
  assert.equal(usage().length, beforeUpdateFailure + 1);
  assert(manager.buildSessionProjection().messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('retain after incomplete update')));
  for (const secondPass of [true, false]) {
    if (!secondPass) await session.compact();
    const previous = latest();
    aborted = false;
    stall = !secondPass;
    await turn(tail, 60000);
    const usageBeforeCancel = usage().length;
    stall = secondPass;
    const cancel = session.subscribe(event => {
      if (event.type === 'compaction_start') setImmediate(() => session.abortCompaction());
    });
    await turn('cancel the wait ' + tail, 92000);
    cancel();
    await new Promise(resolve => setImmediate(resolve));
    assert(aborted);
    assert.equal(latest().id, previous.id);
    assert.equal(usage().length, usageBeforeCancel + 1);
  }
  const expectFallback = async (prompt, change, options) => {
    await turn(tail, 80000);
    const entry = saved();
    assert(entry.data.summary.endsWith('checkpoint ' + summaries));
    const previous = latest().id;
    await change?.(entry);
    await open(options);
    await turn(prompt, 92000);
    assert.notEqual(latest().id, previous, prompt);
    assert.equal(latest().fromHook, false, prompt);
  };
  await expectFallback('corrupt summary', e => manager.appendCustomEntry(e.customType, { ...e.data, summary: 'corrupt' }));
  await expectFallback('malformed summary', e => manager.appendCustomEntry(e.customType, { ...e.data, summary: 42 }));
  await expectFallback('changed prefix with same ids', () => {
    const file = manager.getSessionFile();
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    rows.findLast(e => e.type === 'compaction').summary = 'corrected earlier summary';
    writeFileSync(file, rows.map(e => JSON.stringify(e)).join('\n') + '\n');
  });
  await expectFallback('other branch', e => {
    manager.branch(e.parentId);
    manager.appendCustomEntry('fixture-branch', {});
  });
  await expectFallback('discarded before restart', () => session.prompt('/bg-compact off'));
  await expectFallback('different retention settings', undefined, { keepRecentTokens: 110 });
  await expectFallback('different model', undefined, { keepRecentTokens: 110, model: 'other' });
  for (const mismatch of [
    { model: 'test', responseModel: 'other' }, { provider: 'different' },
    { responseModel: 'fallback' }, { responseModel: 'fallback-2026-12-29' }, { responseModel: 'fallback-20261229' },
  ]) {
    summaryModel = mismatch;
    const previous = latest();
    const before = usage().length;
    await turn(tail, 80000);
    assert.equal(usage().length, before + 1);
    await turn('reject wrong model', 92000);
    assert.notEqual(latest().id, previous.id);
    assert.equal(latest().fromHook, false, JSON.stringify(mismatch));
  }
  summaryModel = {};
  const beforeTimeout = usage().length;
  const priorEntry = saved();
  stall = ignoreAbort = true;
  aborted = false;
  await turn(tail, 80000);
  const oldRunner = session.extensionRunner;
  const timeout = setTimeout(() => assert.fail('reload hung on an unresponsive provider'), 3000);
  try {
    await session.reload();
  } finally {
    clearTimeout(timeout);
  }
  assert(aborted);
  ignoreAbort = false;
  const staleAccess = mock.method(oldRunner, 'assertActive');
  finishSummary();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(staleAccess.mock.callCount(), 0, 'late responses must not access the old session');
  staleAccess.mock.restore();
  assert.equal(usage().length, beforeTimeout, 'late usage must not reach a reloaded session');
  assert.equal(saved(), priorEntry, 'late response must not save a summary');
  await turn(tail, 80000);
  assert(usage().length > beforeTimeout, 'reloaded session should prepare normally');
  assert.deepEqual(errors, []);
  console.log('Persistent and incremental compaction, in-flight reuse, cancellation, opt-out, retained messages, files, fallback and reload accounting passed');
} finally {
  session?.dispose();
  runtime.dispose();
  rmSync(dir, { recursive: true, force: true });
}
