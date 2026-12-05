import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { CDP_REPLY_CHUNK_CHARS, pricedSession, sendHostReply, startNativeIntegration } from '../lib/native-host.mjs';

import { DEFAULT_SETTINGS } from '../lib/settings.mjs';

const origin = 'https://127.0.0.1:54999';
const fileMethods = ['open', 'openWithList', 'openWith', 'reveal', 'copy', 'path', 'attach'];
const pasteBinding = '__agyPowertoolsPasteHost';
const pasteMethod = 'file.savePastedText';

async function startHost(t, { evaluateProbe, evaluate, platform = process.platform, env = {}, settings = {}, translator, options = {} }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-security-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const localFile = join(dataDir, 'Downloads sample.png');
  writeFileSync(portFile, '54999');
  writeFileSync(localFile, 'sample');
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const calls = [];
  const replies = new Map();
  let receive;
  let closed = false;
  let requestId = 0;
  let contextId = 1;
  const createContext = () => receive({ method: 'Runtime.executionContextCreated', params: { context: {
    id: contextId, origin, auxData: { isDefault: true, frameId: 'frame' }
  } } });
  const sendBinding = async (name, method, payload) => {
    const id = ++requestId;
    await receive({ method: 'Runtime.bindingCalled', params: {
      name, executionContextId: contextId, payload: JSON.stringify({ ...payload, id, method })
    } });
    return replies.get(id);
  };
  const rpc = (method, uri = pathToFileURL(localFile).href, params = {}) => sendBinding('__agyPowertoolsHost', method, { uri, ...params });
  const host = startNativeIntegration({
    dataDir, portFile, platform, env, wsl: false,
    settings: { get: () => ({ enabled: true, fileContextMenu: true, ...settings }) },
    translator,
    parseSessionData: () => ({}),
    ...options,
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() { closed = true; } },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        calls.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await createContext();
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return evaluateProbe(params, rpc);
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        if (method === 'Runtime.evaluate' && evaluate) return { result: { value: evaluate(params) } };
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    await host();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await host.ready;
  return {
    host, calls, dataDir, localFile, rpc, sendBinding, isClosed: () => closed,
    async navigate() {
      await receive({ method: 'Runtime.executionContextsCleared' });
      contextId += 1;
      await createContext();
    }
  };
}

test('Thinking RPC forwards the cache opt-out and native shutdown flushes the translator', async t => {
  const options = [];
  let flushes = 0;
  const { rpc, host } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    settings: { betaThinkingTranslate: true },
    translator: {
      translate(opts) {
        options.push(opts);
        return { ok: true, text: 'Translated text', engine: 'free' };
      },
      flushCache() { flushes += 1; }
    }
  });
  assert.equal((await rpc('beta.translateThinking', undefined, { text: 'Streaming tail', useCache: false })).ok, true);
  assert.equal((await rpc('beta.translateThinking', undefined, { text: 'Complete paragraph' })).ok, true);
  assert.deepEqual(options.map(opts => opts.useCache), [false, true]);
  assert.equal(flushes, 0);
  await host();
  assert.equal(flushes, 1);
});

test('local state revises cached pricing at UTC midnight and sends settings changes without reparsing', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-state-'));
  const previous = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previous;
    rmSync(appDataDir, { recursive: true, force: true });
  });
  const conversationId = 'conv-state';
  const logs = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), '{}\n');

  const promoTime = Date.parse('2026-11-30T23:59:59Z');
  t.mock.timers.enable({ apis: ['Date'], now: promoTime });
  let settings = { enabled: true, pricingMode: 'promo', language: 'en' };
  const request = { model: 'Gemini 4 Argon (High)', inputTokens: 1_000_000 };
  let parses = 0;
  const { rpc, dataDir } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    options: {
      settings: { get: () => ({ ...settings }) },
      parseSessionData(id) {
        parses++;
        return { conversationId: id, requests: [request, { ...request, timestampMs: promoTime }] };
      }
    }
  });
  const state = knownRev => rpc('state', undefined, { conversationId, knownRev });
  const first = await state();
  assert.equal(first.costUsd, 4);
  assert.equal(parses, 1);
  assert.equal((await state(first.stateRev)).unchanged, true);

  settings = { ...settings, language: 'zh-CN' };
  const updated = await state(first.stateRev);
  assert.equal(updated.settings.language, 'zh-CN');
  assert.equal(updated.costUsd, 4);
  assert.notEqual(updated.stateRev, first.stateRev);
  assert.equal(parses, 1);
  assert.equal((await state(updated.stateRev)).unchanged, true);

  t.mock.timers.tick(1000);
  const nextDay = await state(updated.stateRev);
  assert.equal(nextDay.costUsd, 6);
  assert.notEqual(nextDay.stateRev, updated.stateRev);
  assert.equal(parses, 2);

  writeFileSync(join(dataDir, 'pricing.json'), JSON.stringify({
    rates: [{ model: 'gemini-4-argon', input: 7, cache: 0, output: 0 }]
  }));
  const newPricing = await state(nextDay.stateRev);
  assert.equal(newPricing.costUsd, 14);
  assert.notEqual(newPricing.stateRev, nextDay.stateRev);
  assert.equal((await state(newPricing.stateRev)).unchanged, true);
});

test('CDP retries the hub probe before installing its binding and preserves local attachment after navigation', async t => {
  let probes = 0;
  let initialized = true;
  let earlyReply;
  let initialContext;
  const state = await startHost(t, {
    async evaluateProbe(params, rpc) {
      probes += 1;
      if (probes === 1) {
        initialContext = params.contextId;
        earlyReply = await rpc('file.attach');
        throw new Error('Execution context initializing');
      }
      const value = await runInNewContext(params.expression, {
        location: { origin },
        navigator: { userAgent: initialized && probes !== 2 ? 'Antigravity/2.36.0' : '' },
        document: { title: 'Antigravity' }
      });
      return { result: { value } };
    }
  });
  assert.equal(initialContext, 1);
  assert.equal(earlyReply, undefined);
  assert.equal(probes, 3);
  assert.deepEqual(state.calls.slice(0, 6).map(call => call.method), [
    'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.addBinding'
  ]);
  assert.equal(state.calls[5].params.name, '__agyPowertoolsHost');
  assert.equal(state.calls[6].method, 'Runtime.addBinding');
  assert.equal(state.calls[6].params.name, pasteBinding);
  assert.equal(state.isClosed(), false);
  assert.equal((await state.rpc('file.attach')).base64, Buffer.from('sample').toString('base64'));

  initialized = false;
  await state.navigate();
  for (const method of fileMethods) {
    assert.match((await state.rpc(`file.${method}`)).error, /正在识别文件所在的窗口/);
  }
  initialized = true;
  assert.equal((await state.rpc('file.path')).path, state.localFile);
  assert.equal((await state.rpc('file.attach')).mode, 'media');
});

test('CDP closes rejected or unavailable hub probes without binding or injection', async t => {
  for (const verdict of [false, undefined, 'true', new Error('Probe failed')]) {
    await t.test(String(verdict), async sub => {
      const state = await startHost(sub, {
        evaluateProbe() {
          if (verdict instanceof Error) throw verdict;
          return { result: { value: { isHub: verdict } } };
        }
      });
      assert.equal(state.isClosed(), true);
      assert.equal((await state.host.health()).connected, false);
      assert.deepEqual(state.calls.map(call => call.method), [
        'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate'
      ]);
      assert.equal(await state.rpc('file.attach'), undefined);
    });
  }
});

test('SSH renderer or SSH host configuration blocks every local file RPC', async t => {
  for (const windowSsh of [true, false]) {
    await t.test(windowSsh ? 'renderer SSH' : 'host SSH', async sub => {
      const { rpc, sendBinding } = await startHost(sub, {
        platform: 'linux',
        env: windowSsh ? {} : { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' },
        settings: { pasteCollapse: true },
        evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: windowSsh ? 'ssh' : '' } } })
      });
      for (const method of ['open', 'openWith', 'reveal', 'copy']) {
        assert.match((await rpc(`file.${method}`)).error, /SSH/);
      }
      assert.deepEqual(await rpc('file.openWithList'), { ok: true, sshUnsupported: true, apps: [] });
      assert.equal((await rpc('file.path', 'file:///remote/sample.png')).path, '/remote/sample.png');
      const attachment = await rpc('file.attach', 'file:///remote/sample.png');
      assert.equal(attachment.mode, 'mention');
      assert.equal(attachment.path, '/remote/sample.png');
      assert.equal(attachment.base64, undefined);
      assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /SSH/);
    });
  }
});

test('Issue #271: beta.translateBatch and translation cache/abort lifecycle stay decoupled from betaThinkingTranslate and manual trigger', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-issue271-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998');
  const hostOrigin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: hostOrigin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receive;
  let requestId = 0;
  const replies = new Map();
  let purgeCalls = 0;
  let pendingThinking = null;
  let pendingBatch = null;

  const mockTranslator = {
    purgeCache() { purgeCalls += 1; },
    async translate(opts) {
      if (opts.text === 'HOLD_THINK') {
        return await new Promise((resolve, reject) => {
          pendingThinking = { resolve, reject, signal: opts.signal };
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return { ok: true, text: `[${opts.targetLang}] ${opts.text}`, cached: false, engine: opts.engine };
    },
    async translateBatch(opts) {
      if (opts.items?.[0] === 'HOLD_BATCH') {
        return await new Promise((resolve, reject) => {
          pendingBatch = { resolve, reject, signal: opts.signal };
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return {
        ok: true,
        engine: opts.engine,
        items: (opts.items || []).map(item => ({ text: `[${opts.targetLang}] ${item}`, cached: false, skipped: false }))
      };
    }
  };

  const rpc = async (method, payload = {}) => {
    const id = ++requestId;
    await receive({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 1,
        payload: JSON.stringify({ id, method, ...payload })
      }
    });
    return replies.get(id);
  };

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    translator: mockTranslator,
    titleRenamer: { sync() {}, stop() {}, async pollOnce() { return { ok: true, renamed: 0 }; } },
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin: hostOrigin, auxData: { isDefault: true, frameId: 'frame' } } }
          });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, sshKind: '' } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });

  t.after(async () => {
    await host();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await host.ready;

  // 1. beta.translateBatch works when betaThinkingTranslate is false AND betaThinkingTrigger is manual
  await rpc('settings.set', {
    settings: {
      enabled: true,
      language: 'zh-CN',
      betaThinkingTranslate: false,
      betaThinkingTrigger: 'manual',
      betaActivityTranslate: true
    }
  });
  const decoupledRes = await rpc('beta.translateBatch', { reqId: 'trb-decoupled', texts: ['Run tests'] });
  assert.equal(decoupledRes.ok, true);
  assert.equal(decoupledRes.results[0].text, '[zh-CN] Run tests');

  // 2. Switching betaThinkingTrigger to manual does NOT abort an in-flight activity batch
  await rpc('settings.set', { settings: { betaThinkingTranslate: true, betaThinkingTrigger: 'auto', betaActivityTranslate: true } });
  pendingThinking = null;
  pendingBatch = null;
  const thinkPromise = rpc('beta.translateThinking', { reqId: 'tr-hold-1', text: 'HOLD_THINK' });
  const batchPromise = rpc('beta.translateBatch', { reqId: 'trb-hold-1', texts: ['HOLD_BATCH'] });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(pendingThinking && pendingBatch);

  await rpc('settings.set', { settings: { betaThinkingTrigger: 'manual' } });
  assert.equal(pendingBatch.signal.aborted, false, 'switching trigger to manual must not abort activity batches');

  // 3. Turning off betaThinkingTranslate while betaActivityTranslate is ON aborts ONLY thinking, NOT activity batch, and keeps shared cache
  purgeCalls = 0;
  await rpc('settings.set', { settings: { betaThinkingTranslate: false } });
  const thinkReply = await thinkPromise;
  assert.equal(thinkReply.ok, false);
  assert.equal(thinkReply.aborted, true);
  assert.equal(pendingBatch.signal.aborted, false, 'turning off betaThinkingTranslate must not abort in-flight activity batch');
  assert.equal(purgeCalls, 0, 'turning off betaThinkingTranslate must not purge shared cache while betaActivityTranslate is on');

  pendingBatch.resolve({ ok: true, engine: 'free', items: [{ text: 'BATCH_DONE', cached: false, skipped: false }] });
  const batchDone = await batchPromise;
  assert.equal(batchDone.ok, true);
  assert.equal(batchDone.results[0].text, 'BATCH_DONE');

  // 4. Changing betaTranslateTargetLang while only betaActivityTranslate is ON aborts in-flight activity batch without purging cache
  pendingBatch = null;
  const langBatchPromise = rpc('beta.translateBatch', { reqId: 'trb-hold-lang', texts: ['HOLD_BATCH'] });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(pendingBatch);
  purgeCalls = 0;
  await rpc('settings.set', { settings: { betaTranslateTargetLang: 'ja' } });
  const langBatchReply = await langBatchPromise;
  assert.equal(langBatchReply.ok, false);
  assert.equal(langBatchReply.aborted, true);
  assert.equal(purgeCalls, 0);

  // 5. Turning off betaActivityTranslate while all other translation consumers are off aborts in-flight batch AND purges cache
  pendingBatch = null;
  const finalBatchPromise = rpc('beta.translateBatch', { reqId: 'trb-hold-off', texts: ['HOLD_BATCH'] });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(pendingBatch);
  purgeCalls = 0;
  await rpc('settings.set', { settings: { betaActivityTranslate: false } });
  const finalBatchReply = await finalBatchPromise;
  assert.equal(finalBatchReply.ok, false);
  assert.equal(finalBatchReply.aborted, true);
  assert.equal(purgeCalls, 1, 'turning off the last translation consumer must purge shared cache');

  // 6. Turning off betaThinkingTranslate while betaSidebarTitleTranslate is ON does NOT purge shared cache
  await rpc('settings.set', { settings: { betaThinkingTranslate: true, betaSidebarTitleTranslate: true } });
  purgeCalls = 0;
  await rpc('settings.set', { settings: { betaThinkingTranslate: false } });
  assert.equal(purgeCalls, 0);

  // 7. beta.translateBatch rejects with code='disabled' when betaActivityTranslate is false or enabled is false
  const offRes = await rpc('beta.translateBatch', { texts: ['blocked'] });
  assert.equal(offRes.ok, false);
  assert.equal(offRes.code, 'disabled');
});

test('The long-paste binding saves lossless files inside PowerTools data with the file menu disabled', async t => {
  const settings = { fileContextMenu: false, pasteCollapse: true };
  const { dataDir, localFile, sendBinding } = await startHost(t, {
    settings,
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const bytes = Buffer.from('INFO 日志\r\n'.repeat(200_000));
  const base64 = bytes.toString('base64');
  assert.equal(await sendBinding('__agyPowertoolsHost', pasteMethod, { base64: 'dGVzdA==' }), undefined);
  assert.equal(await sendBinding(pasteBinding, 'file.path', { uri: pathToFileURL(localFile).href }), undefined);
  for (const invalid of ['', 'invalid!', 'YQ', 'YQ=\n', 'YR==', 'YWJ=']) {
    assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: invalid })).error, /无效/);
  }
  const dir = join(dataDir, 'pasted-text');
  const file = await sendBinding(pasteBinding, pasteMethod, { base64, path: localFile });
  assert.equal(file.path, join(dir, file.name));
  assert.equal(file.uri, pathToFileURL(file.path).href);
  assert.equal(file.mode, 'mention');
  assert.deepEqual(readdirSync(dir), [file.name]);
  assert.deepEqual(readFileSync(file.path), bytes);
  assert.equal(readFileSync(localFile, 'utf8'), 'sample');

  settings.pasteCollapse = false;
  assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /长文本粘贴已关闭/);
});

test('Saving pasted text prunes stale files and removes the oldest fresh files first when over budget', async t => {
  const { dataDir, sendBinding } = await startHost(t, {
    settings: { pasteCollapse: true },
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const dir = join(dataDir, 'pasted-text');
  mkdirSync(dir);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const fixtures = [
    ['pasted-stale.txt', 15, 1],
    ['pasted-older.txt', 2, 129 * 1024 * 1024],
    ['pasted-recent.txt', 1, 128 * 1024 * 1024],
    ['unrelated.txt', 15, 1]
  ];
  for (const [name, daysAgo, size] of fixtures) {
    const path = join(dir, name);
    writeFileSync(path, 'x');
    truncateSync(path, size);
    const timestamp = new Date(now - daysAgo * day);
    utimesSync(path, timestamp, timestamp);
  }
  const linkedDir = join(dir, 'pasted-link.txt');
  symlinkSync(dataDir, linkedDir, 'junction');

  const file = await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' });
  assert.deepEqual(readdirSync(dir).sort(), [file.name, 'pasted-link.txt', 'pasted-recent.txt', 'unrelated.txt'].sort());
  assert.equal(readFileSync(file.path, 'utf8'), 'test');
  assert.equal(readFileSync(join(linkedDir, 'Downloads sample.png'), 'utf8'), 'sample');
});

test('Saving pasted text rejects a linked destination directory', async t => {
  const { dataDir, sendBinding } = await startHost(t, {
    settings: { pasteCollapse: true },
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const target = join(dataDir, 'other-directory');
  mkdirSync(target);
  symlinkSync(target, join(dataDir, 'pasted-text'), 'junction');

  assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /目录无效/);
  assert.deepEqual(readdirSync(target), []);
});

test('Issue #264: pricedSession computes cacheSavingsUsd and multi-model breakdown while hiding single-model breakdown and aux calls', () => {
  const rates = [
    { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
    { model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5 }
  ];
  const multiParsed = {
    turns: [{ stepIndexStart: 0, stepIndexEnd: 10 }],
    requests: [
      { stepIndex: 1, model: 'Gemini 4 Neon (High)', inputTokens: 10_000, cacheReadTokens: 400_000, outputTokens: 1_000, tpsMode: 'stream', streamingMs: 10_000, tpsDurationMs: 10_000, durationMs: 10_500, tps: 100 },
      { stepIndex: 2, model: 'Gemini 4 Neon (Medium)', inputTokens: 5_000, cacheReadTokens: 200_000, outputTokens: 500, tpsMode: 'stream', streamingMs: 5_000, tpsDurationMs: 5_000, durationMs: 5_400, tps: 100 },
      { stepIndex: 3, model: 'Gemini 4 Hydrogen (High)', inputTokens: 20_000, cacheReadTokens: 100_000, outputTokens: 2_000, tpsMode: 'stream', streamingMs: 10_000, tpsDurationMs: 10_000, durationMs: 10_300, tps: 200 },
      { stepIndex: 4, kind: 'compaction', role: 'compaction', model: 'Gemini 4 Hydrogen (High)', inputTokens: 50_000, cacheReadTokens: 100_000, outputTokens: 400, durationMs: 20_000, tps: 20 }
    ]
  };
  const priced = pricedSession(multiParsed, rates, { pricingMode: 'standard' });
  // Cache savings spans all priced requests including compaction: Neon 600k * 2.85 + Hydrogen 200k * 1.425 = 1.71 + 0.285 = 1.995
  assert.ok(Math.abs(priced.cacheSavingsUsd - 1.995) < 1e-9, `expected 1.995, got ${priced.cacheSavingsUsd}`);

  // Model breakdown merges Neon (High) + Neon (Medium), excludes compaction aux request, sorts by totalTokens desc
  assert.equal(priced.modelBreakdown.length, 2);
  assert.equal(priced.modelBreakdown[0].id, 'gemini-4-neon');
  assert.equal(priced.modelBreakdown[0].shortName, 'Neon');
  assert.equal(priced.modelBreakdown[0].requestCount, 2);
  assert.equal(priced.modelBreakdown[0].totalTokens, 616_500);
  assert.equal(priced.modelBreakdown[0].avgTps, 100);
  const expectedNeonCost = (15_000 * 3 + 600_000 * 0.15 + 1_500 * 15) / 1e6;
  assert.ok(Math.abs(priced.modelBreakdown[0].costUsd - expectedNeonCost) < 1e-9);

  assert.equal(priced.modelBreakdown[1].id, 'gemini-4-hydrogen');
  assert.equal(priced.modelBreakdown[1].shortName, 'Hydrogen');
  assert.equal(priced.modelBreakdown[1].requestCount, 1);
  assert.equal(priced.modelBreakdown[1].totalTokens, 122_000);
  assert.equal(priced.modelBreakdown[1].avgTps, 200);

  // Single-model session (even with an aux compaction on another model) keeps modelBreakdown empty
  const singleParsed = {
    turns: [{ stepIndexStart: 0, stepIndexEnd: 10 }],
    requests: [
      { stepIndex: 1, model: 'Gemini 4 Neon (High)', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 500, tps: 90 },
      { stepIndex: 2, model: 'Gemini 4 Neon (Low)', inputTokens: 5_000, cacheReadTokens: 0, outputTokens: 300, tps: 95 },
      { stepIndex: 3, kind: 'compaction', role: 'compaction', model: 'Gemini 4 Hydrogen (High)', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 300, tps: 20 }
    ]
  };
  const singlePriced = pricedSession(singleParsed, rates, { pricingMode: 'standard' });
  assert.deepEqual(singlePriced.modelBreakdown, []);
  assert.equal(singlePriced.cacheSavingsUsd, 0);
});

test('Issue #282: session.exportMarkdown RPC validates conversationId, exports local & SSH transcripts without writing to disk', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-export-md-'));
  const previous = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previous;
    rmSync(appDataDir, { recursive: true, force: true });
  });

  const cid = 'conv-export-282';
  const brainDir = join(appDataDir, 'brain', cid);
  const logs = join(brainDir, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-05-03T01:00:00Z', content: 'Summarize build steps' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-05-03T01:00:01Z',
      model: 'Gemini 4 Neon (High)',
      input_tokens: 150,
      output_tokens: 80,
      thinking: 'Inspect package scripts first.',
      content: 'Run `npm test` to verify everything.',
      tool_calls: [{ name: 'read_file', args: { Path: 'package.json' } }]
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-05-03T01:00:02Z', content: 'ok' })
  ].join('\n') + '\n');

  const { rpc } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });

  // 1. Valid local conversation export (default + with tools & thinking)
  const cleanRes = await rpc('session.exportMarkdown', undefined, { conversationId: cid, title: 'Build Guide' });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.turnCount, 1);
  assert.match(cleanRes.filename, /^Build-Guide-\d{8}-\d{4}\.md$/);
  assert.ok(cleanRes.markdown.includes('# Build Guide'));
  assert.ok(cleanRes.markdown.includes('Run `npm test` to verify everything.'));
  assert.equal(cleanRes.markdown.includes('### Tools'), false);
  assert.equal(cleanRes.markdown.includes('<details><summary>Thinking</summary>'), false);

  const fullRes = await rpc('session.exportMarkdown', undefined, {
    conversationId: cid,
    includeTools: true,
    includeThinking: true,
    title: 'Build Guide'
  });
  assert.equal(fullRes.ok, true);
  assert.ok(fullRes.markdown.includes('### Tools'));
  assert.ok(fullRes.markdown.includes('`read_file`'));
  assert.ok(fullRes.markdown.includes('<details><summary>Thinking</summary>\n\nInspect package scripts first.\n\n</details>'));

  const pathFor = conversationId => rpc('session.conversationPath', undefined, { conversationId });
  assert.equal((await pathFor(cid)).path, join(logs, 'transcript.jsonl'));
  renameSync(join(logs, 'transcript.jsonl'), join(logs, 'transcript_full.jsonl'));
  assert.equal((await pathFor(cid)).path, join(logs, 'transcript_full.jsonl'));
  assert.equal((await pathFor('missing-transcript')).path, join(appDataDir, 'brain', 'missing-transcript', '.system_generated', 'logs'));
  assert.equal((await pathFor('../escape')).errorCode, 'INVALID_CONVERSATION_ID');

  // Never writes any exported file into brain/scratch on disk
  assert.deepEqual(readdirSync(brainDir), ['.system_generated']);

  // 2. Rejects missing or invalid conversationId strictly
  for (const badId of [undefined, '', '  ', '../etc/passwd', 'conv/sub', 'conv\\sub', 'conv id', 12345]) {
    const res = await rpc('session.exportMarkdown', undefined, { conversationId: badId });
    assert.ok(res.error, `expected rejection for ${JSON.stringify(badId)}`);
    assert.equal(res.errorCode, 'INVALID_CONVERSATION_ID');
  }

  // 3. Rejects missing conversation with EMPTY_CONVERSATION
  const missing = await rpc('session.exportMarkdown', undefined, { conversationId: 'does-not-exist-282' });
  assert.ok(missing.error);
  assert.equal(missing.errorCode, 'EMPTY_CONVERSATION');

  // 4. SSH remote window routes session.exportMarkdown through remoteTelemetry.exportMarkdown
  const remoteCalls = [];
  const sshHostState = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: 'ssh', sshHost: 'prod-box' } } }),
    options: {
      remoteTelemetry: {
        resolveConnection: host => ({ host, configFile: '' }),
        async conversationPath(host, { conversationId }) {
          assert.equal(host.host, 'prod-box');
          return { ok: true, path: `/home/test/brain/${conversationId}/transcript_full.jsonl` };
        },
        async exportMarkdown(host, params) {
          remoteCalls.push({ host, params });
          return { ok: true, filename: 'remote-20260503-0907.md', markdown: '# Remote\n\n## User\n\nHi\n', turnCount: 1 };
        },
        async close() {}
      }
    }
  });
  const remoteRes = await sshHostState.rpc('session.exportMarkdown', undefined, {
    conversationId: 'remote-conv-1',
    includeTools: true,
    includeThinking: false,
    title: 'Remote Chat'
  });
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.filename, 'remote-20260503-0907.md');
  const remotePath = await sshHostState.rpc('session.conversationPath', undefined, { conversationId: 'remote-conv-1' });
  assert.equal(remotePath.path, '/home/test/brain/remote-conv-1/transcript_full.jsonl');
  assert.equal(remoteCalls.length, 1);
  assert.equal(remoteCalls[0].host.host, 'prod-box');
  assert.deepEqual(remoteCalls[0].params, {
    conversationId: 'remote-conv-1',
    includeTools: true,
    includeThinking: false,
    title: 'Remote Chat'
  });
});

test('dashboard includes safety telemetry only when enabled on the local device and versions new log data', async t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-safety-host-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const logs = join(app, 'logs');
  mkdirSync(logs);
  const log = join(logs, 'language_server.log');
  const date = new Date(Date.now() - 1000);
  const two = value => String(value).padStart(2, '0');
  const stamp = `${two(date.getMonth() + 1)}${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.000000`;
  const line = message => `I${stamp} llm_monitor.go:89] ${message}\n`;
  const call2 = 'LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)';
  writeFileSync(log, [
    'Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: example_tool", duration=1ms',
    'LLM Monitor sir_flash_lite: Trajectory formatted, length: 402',
    call2,
    'LLM Monitor sir_flash_lite: failed: RESOURCE_EXHAUSTED',
    'LLM Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway',
    'LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 800',
    'LLM Monitor severe_internal_risks_agy: Calling LLM (model: risk_model)'
  ].map(line).join(''));
  const probe = await open(log);
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const realRead = prototype.read;
  const reads = t.mock.method(prototype, 'read', function (...args) {
    return realRead.apply(this, args);
  });
  assert.equal(DEFAULT_SETTINGS.includeSafetyMonitor, false);
  const settings = { includeCliUsage: false, includeSafetyMonitor: DEFAULT_SETTINGS.includeSafetyMonitor };
  const env = { ANTIGRAVITY_USER_DATA_DIR: app, HOME: app, USERPROFILE: app };
  const { rpc } = await startHost(t, { env, settings, evaluateProbe: () => ({ result: { value: { isHub: true } } }) });
  const dashboard = params => rpc('dashboard', undefined, params);
  const off = await dashboard();
  assert.ok(Array.isArray(off.requests), off.error);
  assert.equal(off.requests.some(r => r.source === 'safety'), false);
  assert.equal(reads.mock.callCount(), 0);

  settings.includeSafetyMonitor = true;
  const remoteDevice = await dashboard({ deviceFilter: 'remote-device' });
  assert.equal(remoteDevice.requests.some(r => r.source === 'safety'), false);
  assert.equal(reads.mock.callCount(), 0);
  const enabled = await dashboard();
  const safety = enabled.requests.filter(r => r.source === 'safety');
  assert.equal(safety.length, 2);
  const stage2 = safety.find(r => r.model === 'sir_flash_lite');
  const stage3 = safety.find(r => r.model === 'severe_internal_risks_agy');
  assert.equal(stage2.safetyStage, 'stage2');
  assert.equal(stage2.trajectoryLength, 402);
  assert.equal(stage2.inputTokens, 101);
  assert.equal(stage2.safetyReason, 'unsupported_tool');
  assert.equal(stage2.safetyTool, 'example_tool');
  for (const event of safety) {
    assert.equal(event.estimated, true);
    for (const field of ['outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost', 'costUsd']) assert.equal(event[field], 0);
  }
  assert.equal(stage3.inputTokens, 200);
  assert.equal(stage3.parentFailed, true);
  assert.equal(stage2.status, 'error');
  assert.equal(stage2.httpStatus, 429);
  assert.equal(stage2.error, 'RESOURCE_EXHAUSTED (429)');
  assert.deepEqual(enabled.errors.find(r => r.id === stage2.id), stage2);
  assert.equal(enabled.totalRequests, off.totalRequests + 2);
  assert.equal(enabled.totalErrors, off.totalErrors + 1);
  assert.notEqual(enabled.dataVersion, off.dataVersion);
  assert.ok(reads.mock.callCount() > 0);
  reads.mock.resetCalls();
  assert.equal((await dashboard()).dataVersion, enabled.dataVersion);
  assert.equal(reads.mock.callCount(), 0);

  appendFileSync(log, line(call2));
  const appended = await dashboard();
  assert.notEqual(appended.dataVersion, enabled.dataVersion);
  assert.equal(appended.requests.filter(r => r.source === 'safety').length, 3);
  settings.includeSafetyMonitor = false;
  appendFileSync(log, line(call2));
  reads.mock.resetCalls();
  const disabled = await dashboard();
  assert.notEqual(disabled.dataVersion, appended.dataVersion);
  assert.equal(disabled.requests.some(r => r.source === 'safety'), false);
  assert.equal(reads.mock.callCount(), 0);

  settings.includeSafetyMonitor = true;
  const ssh = await startHost(t, {
    env, settings,
    evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: 'ssh', sshHost: 'prod-box' } } }),
    options: { remoteTelemetry: {
      resolveConnection: host => ({ host, configFile: '' }),
      async dashboard() { return { requests: [], errors: [], days: [] }; },
      async close() {}
    } }
  });
  const sshDashboard = await ssh.rpc('dashboard');
  assert.equal(sshDashboard.isRemoteSsh, true, sshDashboard.error);
  assert.deepEqual(sshDashboard.requests, []);
  assert.equal(reads.mock.callCount(), 0);
});


test('previous account RPC permits only explicit recovery from a signed-out auth route', async t => {
  const account = { id: 'previous', email: 'previous@example.com' };
  const restored = [];
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.after(() => pending.resolve({ ok: true }));
  const location = { origin, pathname: '/c/loading' };
  let email = '';
  const { rpc } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    evaluate: ({ expression }) => runInNewContext(expression, {
      location, __agyNativeAdapter: { capabilities: () => ({ email }) }
    }),
    settings: { multiAccount: true },
    options: { accountsStore: {
      previousWorkingAccount: () => account,
      restorePreviousAccount(id) { restored.push(id); started.resolve(); return pending.promise; }
    } }
  });
  assert.deepEqual(await rpc('accounts.previousWorking'), { account: null });
  assert.equal((await rpc('accounts.restorePrevious', undefined, { accountId: account.id })).ok, false);
  location.pathname = '/onboarding';
  email = 'active@example.com';
  assert.deepEqual(await rpc('accounts.previousWorking'), { account: null });
  email = '';
  assert.deepEqual(await rpc('accounts.previousWorking'), { account });
  assert.deepEqual(restored, []);
  const first = rpc('accounts.restorePrevious', undefined, { accountId: account.id });
  await Promise.race([started.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
  try {
    assert.match((await rpc('accounts.restorePrevious', undefined, { accountId: account.id })).error, /正在切换账号/);
  } finally {
    pending.resolve({ ok: true });
  }
  assert.equal((await first).ok, true);
  assert.deepEqual(restored, [account.id]);
});

test('sendHostReply keeps small replies inline, splits large replies on surrogate boundaries, and handles abort/errors', async () => {
  assert.equal(CDP_REPLY_CHUNK_CHARS, 4 * 1024 * 1024);

  const inlineCalls = [];
  const inlineRes = await sendHostReply(
    { send: async (method, params) => { inlineCalls.push({ method, params }); return { result: { value: false } }; } },
    7, 42, { ok: true, label: 'small' }, { chunkChars: 128 }
  );
  assert.deepEqual(inlineRes, { chunked: false, chunks: 1, aborted: false });
  assert.equal(inlineCalls.length, 1);
  assert.equal(inlineCalls[0].method, 'Runtime.evaluate');
  assert.equal(inlineCalls[0].params.contextId, 7);
  assert.equal(inlineCalls[0].params.expression, 'globalThis.__agyPowertoolsReceive?.(42,{"ok":true,"label":"small"})');

  const payload = { ok: true, text: '前缀中文🚀后缀内容', items: ['a', 'b', 'c'] };
  const serialized = JSON.stringify(payload);
  const emojiOffset = serialized.indexOf('\uD83D\uDE80');
  assert.ok(emojiOffset > 0);
  const splitInsideSurrogate = emojiOffset + 1;
  const receivedChunks = [];
  const chunkRes = await sendHostReply(
    {
      send: async (method, params) => {
        assert.equal(method, 'Runtime.evaluate');
        assert.equal(params.returnByValue, true);
        runInNewContext(params.expression, {
          __agyPowertoolsReceiveChunk: (id, index, total, chunk) => {
            receivedChunks.push({ id, index, total, chunk });
          }
        });
        return { result: { value: false } };
      }
    },
    9, 100, payload, { chunkChars: splitInsideSurrogate }
  );
  assert.equal(chunkRes.chunked, true);
  assert.equal(chunkRes.aborted, false);
  assert.equal(chunkRes.chunks, receivedChunks.length);
  assert.ok(receivedChunks.length >= 2);
  for (const part of receivedChunks) {
    assert.equal(part.id, 100);
    assert.equal(part.total, receivedChunks.length);
    const tail = part.chunk.charCodeAt(part.chunk.length - 1);
    const head = part.chunk.charCodeAt(0);
    assert.equal(tail >= 0xD800 && tail <= 0xDBFF, false);
    assert.equal(head >= 0xDC00 && head <= 0xDFFF, false);
  }
  assert.deepEqual(JSON.parse(receivedChunks.map(part => part.chunk).join('')), payload);

  const abortCalls = [];
  const abortRes = await sendHostReply(
    {
      send: async (_method, params) => {
        abortCalls.push(params.expression);
        return { result: { value: abortCalls.length === 2 ? 'abort' : 'ok' } };
      }
    },
    3, 101, { data: 'x'.repeat(80) }, { chunkChars: 16 }
  );
  assert.deepEqual(abortRes, { chunked: true, chunks: 2, aborted: true });
  assert.equal(abortCalls.length, 2);

  const failCalls = [];
  await assert.rejects(
    () => sendHostReply(
      {
        send: async (_method, params) => {
          failCalls.push(params.expression);
          if (failCalls.length === 2) throw new Error('cdp write failed');
          return { result: { value: 'ok' } };
        }
      },
      3, 102, { data: 'y'.repeat(80) }, { chunkChars: 16 }
    ),
    /cdp write failed/
  );
  assert.equal(failCalls.length, 3);
  assert.equal(failCalls[2], 'globalThis.__agyPowertoolsReceiveChunk?.(102,-1,0,"")');

  const circular = {};
  circular.self = circular;
  let fallbackReply;
  await sendHostReply(
    {
      send: async (_method, params) => {
        runInNewContext(params.expression, {
          __agyPowertoolsReceive: (_id, value) => { fallbackReply = value; }
        });
        return { result: { value: true } };
      }
    },
    3, 103, circular, { chunkChars: 256 }
  );
  assert.equal(typeof fallbackReply?.error, 'string');
  assert.ok(fallbackReply.error.length > 0);
});

test('dashboard RPC skips retransmitting row arrays when knownDataVersion matches and reloads on force or change', async t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-dash-version-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const env = { ANTIGRAVITY_USER_DATA_DIR: app, ANTIGRAVITY_APP_DATA_DIR: app, HOME: app, USERPROFILE: app };
  let currentData = {
    accountEmails: ['raw-leak@example.com'],
    requests: [{ id: 'req-1', model: 'gemini-2.5-pro', timestampMs: 1_796_000_000_000, status: 'ok', inputTokens: 100, outputTokens: 50 }],
    errors: [{ id: 'err-1', model: 'gemini-2.5-pro', timestampMs: 1_796_000_000_100, status: 'error', error: 'boom' }],
    days: [{ day: '2026-12-05', requests: 1 }]
  };
  const { rpc } = await startHost(t, {
    env,
    settings: { includeCliUsage: false, includeSafetyMonitor: false },
    evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: 'ssh', sshHost: 'version-box' } } }),
    options: {
      remoteTelemetry: {
        resolveConnection: host => ({ host, configFile: '' }),
        async dashboard() { return currentData; },
        async close() {}
      }
    }
  });

  const first = await rpc('dashboard', undefined, { force: false });
  assert.equal(Number.isInteger(first.dataVersion), true);
  assert.equal(first.unchanged, undefined);
  assert.equal(first.requests.length, 1);
  assert.equal(first.errors.length, 1);
  assert.equal(first.days.length, 1);
  assert.ok(Array.isArray(first.accountEmails));
  assert.equal(first.accountEmails.includes('raw-leak@example.com'), false);

  const second = await rpc('dashboard', undefined, { force: false, knownDataVersion: first.dataVersion });
  assert.equal(second.unchanged, true);
  assert.equal(second.dataVersion, first.dataVersion);
  assert.equal(second.totalRequests, first.totalRequests);
  assert.equal(second.totalErrors, first.totalErrors);
  for (const key of ['requests', 'errors', 'accountEmails', 'days']) {
    assert.equal(Object.hasOwn(second, key), false, `unchanged reply must omit ${key}`);
  }

  const forced = await rpc('dashboard', undefined, { force: true, knownDataVersion: first.dataVersion });
  assert.equal(forced.unchanged, undefined);
  assert.notEqual(forced.dataVersion, first.dataVersion);
  assert.equal(forced.requests.length, 1);
  assert.equal(forced.errors.length, 1);
  assert.equal(forced.days.length, 1);

  currentData = {
    requests: [
      ...currentData.requests,
      { id: 'req-2', model: 'gemini-2.5-pro', timestampMs: 1_796_000_001_000, status: 'ok', inputTokens: 20, outputTokens: 10 }
    ],
    errors: [],
    days: [{ day: '2026-12-05', requests: 2 }]
  };
  const updated = await rpc('dashboard', undefined, { force: false, knownDataVersion: forced.dataVersion });
  assert.notEqual(updated.dataVersion, forced.dataVersion);
  assert.equal(updated.unchanged, undefined);
  assert.equal(updated.requests.length, 2);
});
