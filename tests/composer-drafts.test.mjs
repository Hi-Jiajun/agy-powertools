import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COMPOSER_DRAFT_MAX_CHARS,
  COMPOSER_DRAFT_TTL_MS,
  createComposerDraftsStore,
  normalizeDraftScopeKey,
  normalizeDraftText,
  pruneComposerDrafts
} from '../lib/composer-drafts-store.mjs';
import { nativeSource } from '../lib/native-host.mjs';

test('Issue #516: composer-drafts-store persists multiline drafts atomically, enforces TTL/size/count caps, and deletes cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-drafts-store-'));
  let nowMs = 1_700_000_000_000;
  try {
    assert.equal(normalizeDraftScopeKey('conv:abc-123_XYZ'), 'conv:abc-123_XYZ');
    assert.equal(normalizeDraftScopeKey('path:/'), 'path:/');
    assert.equal(normalizeDraftScopeKey('root'), 'root');
    assert.equal(normalizeDraftScopeKey('../escape'), '');
    assert.equal(normalizeDraftText('line 1\r\nline 2\rline 3'), 'line 1\nline 2\nline 3');
    assert.equal(normalizeDraftText('   \n\t  '), '');

    const store = createComposerDraftsStore(dir, { now: () => nowMs, maxEntries: 3 });
    const s1 = store.set('conv:c1', '第一行\r\n第二行\n  缩进第三行', nowMs);
    assert.equal(s1.ok, true);
    assert.equal(store.list()['conv:c1'].text, '第一行\n第二行\n  缩进第三行');

    // Oversized draft is rejected without corrupting valid drafts
    const tooBig = store.set('conv:big', 'a'.repeat(COMPOSER_DRAFT_MAX_CHARS + 1), nowMs);
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.code, 'too-large');
    assert.equal(store.list()['conv:c1'].text, '第一行\n第二行\n  缩进第三行');

    // Cap evicts oldest entries by atMs
    store.set('conv:c2', 'draft 2', nowMs + 10);
    store.set('conv:c3', 'draft 3', nowMs + 20);
    store.set('conv:c4', 'draft 4', nowMs + 30);
    const listed = store.list();
    assert.deepEqual(Object.keys(listed).sort(), ['conv:c2', 'conv:c3', 'conv:c4']);

    // Clearing by empty string removes entry
    const cleared = store.set('conv:c3', '   \n  ', nowMs + 40);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, true);
    assert.equal('conv:c3' in store.list(), false);

    // Expired entries (> 7 days) are pruned on load
    nowMs += COMPOSER_DRAFT_TTL_MS + 1000;
    assert.deepEqual(store.list(), {});

    // Corrupted JSON recovers cleanly
    writeFileSync(store.filePath, '{corrupted json', 'utf8');
    assert.deepEqual(store.list(), {});
    assert.equal(store.set('conv:fresh', 'recovered', nowMs).ok, true);
    const onDisk = JSON.parse(readFileSync(store.filePath, 'utf8'));
    assert.equal(onDisk.drafts['conv:fresh'].text, 'recovered');
    assert.deepEqual(pruneComposerDrafts({ bad: { text: 'x', atMs: nowMs } }, { nowMs }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #516: native-ui debounces typing to localStorage and Sidecar, restores multiline drafts across restart/crash, ignores side-question/edit mode, and clears on send or manual clear', async () => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const storage = new Map();
  const rpcCalls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const timeouts = [];
  let nextTimerId = 1;
  let routePath = '/c/conv-a';
  let mainText = '';
  let sideText = '';
  let pendingEdit = null;
  let onUserSendCb = null;

  const makeEditor = (getText, setText, isSide = false) => {
    const editor = {
      nodeType: 1,
      isConnected: true,
      get textContent() { return getText(); },
      set textContent(v) { setText(String(v)); },
      get innerText() { return getText(); },
      contains(node) { return node === editor; },
      closest(sel) {
        if (isSide && /side-question/.test(sel)) return { nodeType: 1 };
        if (/surface-composer-card/.test(sel)) return card;
        return null;
      },
      __lexicalEditor: {
        update(fn) { fn(); },
        getEditorState() {
          return {
            _nodeMap: new Map([['root', {
              selectEnd() {
                let buf = getText();
                return {
                  insertText(t) { buf += t; setText(buf); },
                  insertParagraph() { buf += '\n'; setText(buf); }
                };
              }
            }]])
          };
        }
      }
    };
    const card = {
      nodeType: 1,
      closest(sel) { return isSide && /side-question/.test(sel) ? { nodeType: 1 } : null; },
      querySelector(sel) { return /lexical-editor|contenteditable/.test(sel) ? editor : null; }
    };
    return { card, editor };
  };

  const mainComposer = makeEditor(() => mainText, v => { mainText = v; }, false);
  const sideComposer = makeEditor(() => sideText, v => { sideText = v; }, true);

  function bootRenderer({ initialDiskDrafts = {} } = {}) {
    docListeners.clear();
    winListeners.clear();
    timeouts.length = 0;
    const ctx = vm.createContext({
      console,
      URL,
      Set,
      Map,
      Promise,
      Date,
      Math,
      JSON,
      AbortController,
      MutationObserver: class { observe() {} disconnect() {} },
      React: { createElement: () => null, Fragment: 'f', useState: v => [v, () => {}], useEffect() {}, useRef: v => ({ current: v }), useMemo: f => f(), useCallback: f => f },
      ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
      HC: () => null,
      location: { origin: 'https://127.0.0.1:59001', get pathname() { return routePath; } },
      localStorage: {
        getItem: k => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k)
      },
      document: {
        readyState: 'complete',
        title: 'Antigravity',
        head: { append() {}, appendChild() {}, querySelectorAll: () => [] },
        body: { append() {}, appendChild() {}, querySelectorAll: () => [] },
        documentElement: { setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, getAttribute: () => null, classList: { add() {}, remove() {}, toggle() {} }, style: { setProperty() {}, removeProperty() {} } },
        activeElement: null,
        createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, classList: { add() {}, remove() {} } }),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: sel => (sel === '.surface-composer-card' ? [sideComposer.card, mainComposer.card] : []),
        addEventListener(type, fn, opts) {
          const arr = docListeners.get(type) || [];
          const entry = { fn };
          arr.push(entry);
          docListeners.set(type, arr);
          opts?.signal?.addEventListener?.('abort', () => {
            const idx = arr.indexOf(entry);
            if (idx >= 0) arr.splice(idx, 1);
          });
        }
      },
      window: {
        top: null,
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener(type, fn, opts) {
          const arr = winListeners.get(type) || [];
          const entry = { fn };
          arr.push(entry);
          winListeners.set(type, arr);
          opts?.signal?.addEventListener?.('abort', () => {
            const idx = arr.indexOf(entry);
            if (idx >= 0) arr.splice(idx, 1);
          });
        },
        removeEventListener() {}
      },
      setTimeout(fn, ms) {
        const id = nextTimerId++;
        const rec = { id, fn, ms, cleared: false };
        timeouts.push(rec);
        return id;
      },
      clearTimeout(id) {
        const rec = timeouts.find(t => t.id === id);
        if (rec) rec.cleared = true;
      },
      setInterval: () => 1,
      clearInterval() {},
      __agyBundleHash: 'test-draft-hash',
      __agyInitialSettings: { enabled: true },
      __agyInitialComposerDrafts: initialDiskDrafts,
      __agyPowertoolsHost(raw) {
        const req = JSON.parse(raw);
        rpcCalls.push(req);
        if (req.method === 'settings.get') {
          ctx.__agyPowertoolsReceive(JSON.stringify({ id: req.id, result: { enabled: true } }));
        } else {
          ctx.__agyPowertoolsReceive(JSON.stringify({ id: req.id, result: { ok: true } }));
        }
      },
      __agyNativeAdapter: {
        active: true,
        get pendingEdit() { return pendingEdit; },
        onUserSend(fn) { onUserSendCb = fn; return () => { if (onUserSendCb === fn) onUserSendCb = null; }; },
        readComposerDraft: el => ({ text: el === sideComposer.editor ? sideText : mainText }),
        replaceComposerText: (text, el) => {
          if (el === mainComposer.editor) { mainText = text; return true; }
          return false;
        },
        composerCascadeId: card => (card === mainComposer.card ? routePath.replace(/^\/c\//, '') : ''),
        capabilities: () => ({}),
        dispose() {}
      }
    });
    ctx.globalThis = ctx;
    ctx.window.top = ctx.window;
    vm.runInContext(uiCode, ctx);
    return ctx;
  }

  // 1. Continuous debounced typing saves to localStorage (400ms) and Sidecar disk (1500ms), ignoring side-question
  let ctx = bootRenderer();
  sideText = 'side question noise';
  for (const h of docListeners.get('input') || []) h.fn({ target: sideComposer.editor });
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);

  mainText = '第一行内容\n第二行内容';
  for (const h of docListeners.get('input') || []) h.fn({ target: mainComposer.editor });
  const localT = timeouts.findLast(t => t.ms === 400 && !t.cleared);
  const diskT = timeouts.findLast(t => t.ms === 1500 && !t.cleared);
  assert.ok(localT && diskT);
  localT.fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, '第一行内容\n第二行内容');
  diskT.fn();
  const diskSet = rpcCalls.findLast(c => c.method === 'drafts.set');
  assert.equal(diskSet.scopeKey, 'conv:conv-a');
  assert.equal(diskSet.text, '第一行内容\n第二行内容');

  // Edit mode must NOT overwrite saved draft
  pendingEdit = { cascadeId: 'conv-a' };
  mainText = 'historical edited turn';
  for (const h of docListeners.get('input') || []) h.fn({ target: mainComposer.editor });
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, '第一行内容\n第二行内容');
  pendingEdit = null;

  // beforeunload flushes current draft synchronously
  mainText = '重启前最后一句\n换行保留';
  for (const h of winListeners.get('beforeunload') || []) h.fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, '重启前最后一句\n换行保留');
  ctx.__agyPowertools.dispose();

  // 2. Simulate Electron crash where localStorage lost writes, Sidecar disk copy (__agyInitialComposerDrafts) restores multiline draft!
  storage.clear();
  mainText = '';
  ctx = bootRenderer({
    initialDiskDrafts: { 'conv:conv-a': { text: '崩溃恢复第一行\n崩溃恢复第二行', atMs: Date.now() } }
  });
  const bootRestore = timeouts.find(t => t.ms === 600 && !t.cleared);
  bootRestore.fn();
  assert.equal(mainText, '崩溃恢复第一行\n崩溃恢复第二行');
  // Stays persisted until explicitly cleared or sent
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, '崩溃恢复第一行\n崩溃恢复第二行');

  // 3. Conflict guard: if composer already has new text on restart, never overwrite!
  ctx.__agyPowertools.dispose();
  mainText = '用户手动新打的字';
  ctx = bootRenderer();
  timeouts.find(t => t.ms === 600 && !t.cleared).fn();
  assert.equal(mainText, '用户手动新打的字');

  // 4. Sending message clears both localStorage and Sidecar disk immediately
  rpcCalls.length = 0;
  onUserSendCb({ cascadeId: 'conv-a' });
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-a'));

  // 5. After sending (tombstone recorded), stale older disk copy must NOT resurrect on next boot
  const staleAt = Date.now() - 5000;
  ctx.__agyPowertools.dispose();
  mainText = '';
  ctx = bootRenderer({
    initialDiskDrafts: { 'conv:conv-a': { text: 'old already sent', atMs: staleAt } }
  });
  timeouts.find(t => t.ms === 600 && !t.cleared).fn();
  assert.equal(mainText, '');

  // 6. Manual clearing to empty deletes draft immediately
  mainText = 'temp draft';
  for (const h of docListeners.get('input') || []) h.fn({ target: mainComposer.editor });
  timeouts.findLast(t => t.ms === 400 && !t.cleared).fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, 'temp draft');
  mainText = '   ';
  rpcCalls.length = 0;
  for (const h of docListeners.get('input') || []) h.fn({ target: mainComposer.editor });
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-a'));

  ctx.__agyPowertools.dispose();
});

test('Issue #516: nativeSource injects __agyInitialComposerDrafts from disk store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-drafts-boot-'));
  try {
    const store = createComposerDraftsStore(dir);
    store.set('conv:boot-1', 'boot line 1\nboot line 2');
    const src = nativeSource('https://127.0.0.1:59001', [], { dataDir: dir });
    assert.match(src, /__agyInitialComposerDrafts=.*boot-1.*boot line 1\\nboot line 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('composer drafts clear on Lexical delete/send without DOM input or onUserSend, and never resurrect across switches', async () => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const storage = new Map();
  const rpcCalls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const timeouts = [];
  let nextTimerId = 1;
  let routePath = '/c/conv-a';
  let mainText = '';
  const lexicalListeners = new Set();

  const fireLexicalUpdate = next => {
    mainText = next;
    for (const fn of [...lexicalListeners]) fn({ editorState: {} });
  };

  const editor = {
    nodeType: 1,
    isConnected: true,
    get textContent() { return mainText; },
    set textContent(v) { mainText = String(v); },
    get innerText() { return mainText; },
    contains(node) { return node === editor; },
    closest(sel) {
      if (/surface-composer-card/.test(sel)) return card;
      return null;
    },
    __lexicalEditor: {
      isComposing: () => false,
      registerUpdateListener(fn) {
        lexicalListeners.add(fn);
        return () => lexicalListeners.delete(fn);
      },
      update(fn) { fn(); },
      getEditorState() {
        return {
          _nodeMap: new Map([['root', {
            selectEnd() {
              let buf = mainText;
              return {
                insertText(t) { buf += t; mainText = buf; },
                insertParagraph() { buf += '\n'; mainText = buf; }
              };
            }
          }]])
        };
      }
    }
  };
  const sendBtn = {
    nodeType: 1,
    disabled: false,
    closest(sel) {
      if (/send-button/.test(sel)) return sendBtn;
      if (/surface-composer-card/.test(sel)) return card;
      return null;
    }
  };
  const card = {
    nodeType: 1,
    closest: () => null,
    querySelector(sel) { return /lexical-editor|contenteditable/.test(sel) ? editor : null; }
  };

  function boot({ initialDiskDrafts = {} } = {}) {
    docListeners.clear();
    winListeners.clear();
    timeouts.length = 0;
    lexicalListeners.clear();
    const ctx = vm.createContext({
      console, URL, Set, Map, Promise, Date, Math, JSON, AbortController,
      MutationObserver: class { observe() {} disconnect() {} },
      React: { createElement: () => null, Fragment: 'f', useState: v => [v, () => {}], useEffect() {}, useRef: v => ({ current: v }), useMemo: f => f(), useCallback: f => f },
      ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
      HC: () => null,
      location: { origin: 'https://127.0.0.1:59001', get pathname() { return routePath; } },
      localStorage: {
        getItem: k => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k)
      },
      document: {
        readyState: 'complete',
        title: 'Antigravity',
        head: { append() {}, appendChild() {}, querySelectorAll: () => [] },
        body: { append() {}, appendChild() {}, querySelectorAll: () => [] },
        documentElement: { setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, getAttribute: () => null, classList: { add() {}, remove() {}, toggle() {} }, style: { setProperty() {}, removeProperty() {} } },
        activeElement: editor,
        createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, classList: { add() {}, remove() {} } }),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: sel => (sel === '.surface-composer-card' ? [card] : []),
        addEventListener(type, fn, opts) {
          const arr = docListeners.get(type) || [];
          const entry = { fn, capture: Boolean(typeof opts === 'boolean' ? opts : opts?.capture) };
          arr.push(entry);
          docListeners.set(type, arr);
          opts?.signal?.addEventListener?.('abort', () => {
            const idx = arr.indexOf(entry);
            if (idx >= 0) arr.splice(idx, 1);
          });
        }
      },
      window: {
        top: null, innerWidth: 1280, innerHeight: 800,
        addEventListener(type, fn, opts) {
          const arr = winListeners.get(type) || [];
          const entry = { fn };
          arr.push(entry);
          winListeners.set(type, arr);
          opts?.signal?.addEventListener?.('abort', () => {
            const idx = arr.indexOf(entry);
            if (idx >= 0) arr.splice(idx, 1);
          });
        },
        removeEventListener() {}
      },
      setTimeout(fn, ms) {
        const id = nextTimerId++;
        const rec = { id, fn, ms, cleared: false };
        timeouts.push(rec);
        return id;
      },
      clearTimeout(id) {
        const rec = timeouts.find(t => t.id === id);
        if (rec) rec.cleared = true;
      },
      setInterval: () => 1,
      clearInterval() {},
      __agyBundleHash: 'test-draft-fix-hash',
      __agyInitialSettings: { enabled: true },
      __agyInitialComposerDrafts: initialDiskDrafts,
      __agyPowertoolsHost(raw) {
        const req = JSON.parse(raw);
        rpcCalls.push(req);
        if (req.method === 'settings.get') {
          ctx.__agyPowertoolsReceive(JSON.stringify({ id: req.id, result: { enabled: true } }));
        } else {
          ctx.__agyPowertoolsReceive(JSON.stringify({ id: req.id, result: { ok: true } }));
        }
      },
      __agyNativeAdapter: {
        active: true,
        pendingEdit: null,
        // Deliberately omit onUserSend firing (simulates pre-hook destructured sendUserCascadeMessage)
        onUserSend: () => () => {},
        findComposer: () => ({ editor: editor.__lexicalEditor }),
        readComposerDraft: () => ({ text: mainText }),
        replaceComposerText: text => { mainText = text; return true; },
        composerCascadeId: () => routePath.replace(/^\/c\//, ''),
        capabilities: () => ({}),
        dispose() {}
      }
    });
    ctx.globalThis = ctx;
    ctx.window.top = ctx.window;
    vm.runInContext(uiCode, ctx);
    return ctx;
  }

  // 1. Input listener must be bubble-phase (capture=false) so Lexical updates EditorState first
  let ctx = boot();
  assert.ok(lexicalListeners.size >= 1, 'Lexical update listener should attach immediately on boot');
  const inputEntries = docListeners.get('input') || [];
  assert.ok(inputEntries.length >= 1 && inputEntries.every(e => e.capture === false));

  // 2. Typing saves via Lexical listener; selection-only updates do not reschedule timers; Ctrl+A + Backspace (NO DOM input event!) clears localStorage & disk immediately
  fireLexicalUpdate('你分析一下，我把相关图片也下载下来了');
  const savedLocalT = timeouts.findLast(t => t.ms === 400 && !t.cleared);
  const savedDiskT = timeouts.findLast(t => t.ms === 1500 && !t.cleared);
  fireLexicalUpdate('你分析一下，我把相关图片也下载下来了');
  assert.equal(timeouts.findLast(t => t.ms === 400 && !t.cleared), savedLocalT, 'selection-only Lexical update must not reset debounce timer');
  savedLocalT.fn();
  savedDiskT.fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-a'].text, '你分析一下，我把相关图片也下载下来了');

  rpcCalls.length = 0;
  fireLexicalUpdate('');
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-a'));

  // 3. Restored draft deleted via Lexical (no DOM input) clears permanently and never resurrects
  ctx.__agyPowertools.dispose();
  assert.equal(lexicalListeners.size, 0, 'dispose must detach Lexical listener');
  storage.clear();
  mainText = '';
  rpcCalls.length = 0;
  ctx = boot({
    initialDiskDrafts: { 'conv:conv-a': { text: '已恢复草稿', atMs: Date.now() } }
  });
  timeouts.find(t => t.ms === 600 && !t.cleared).fn();
  assert.equal(mainText, '已恢复草稿');
  fireLexicalUpdate('');
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-a'));

  // 4. Route switch while editor has unsent draft preserves BOTH conversations (Lexical clear after pathname change must be ignored!)
  storage.clear();
  storage.set('agy-powertools-pending-drafts', JSON.stringify({
    'conv:conv-b': { text: '会话 B 真实草稿', atMs: Date.now() }
  }));
  fireLexicalUpdate('会话 A 真实草稿');
  timeouts.findLast(t => t.ms === 400 && !t.cleared).fn();
  // Simulate router switching pathname to /c/conv-b BEFORE Antigravity clears reused editor
  routePath = '/c/conv-b';
  fireLexicalUpdate('');
  const afterSwitchStore = JSON.parse(storage.get('agy-powertools-pending-drafts'));
  assert.equal(afterSwitchStore['conv:conv-a'].text, '会话 A 真实草稿');
  assert.equal(afterSwitchStore['conv:conv-b'].text, '会话 B 真实草稿');

  // 5. Fallback when Lexical registerUpdateListener is unavailable: beforeinput(delete) + submit-intent fallback
  ctx.__agyPowertools.dispose();
  storage.clear();
  routePath = '/c/conv-c';
  mainText = '发送测试消息';
  rpcCalls.length = 0;
  ctx = boot();
  lexicalListeners.clear();
  for (const h of docListeners.get('input') || []) h.fn({ target: editor });
  timeouts.findLast(t => t.ms === 400 && !t.cleared).fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-c'].text, '发送测试消息');
  // 5a. Enter that inserts a newline (sendWithModEnter on -> editor stays non-empty) must NOT clear draft
  for (const h of docListeners.get('keydown') || []) h.fn({ key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: editor });
  mainText = '发送测试消息\n第二行';
  timeouts.findLast(t => t.ms === 120 && !t.cleared).fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-c'].text, '发送测试消息');
  // 5b. Clicking Send button empties editor -> submit-intent clears localStorage & disk even without onUserSend
  for (const h of docListeners.get('click') || []) h.fn({ target: sendBtn });
  mainText = '';
  const submitCheck = timeouts.findLast(t => t.ms === 120 && !t.cleared);
  assert.ok(submitCheck);
  submitCheck.fn();
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-c'));

  // 5c. beforeinput(deleteContentBackward) prevented by Lexical (no DOM input) clears via 0ms post-commit sync
  mainText = '待剪切文本';
  for (const h of docListeners.get('input') || []) h.fn({ target: editor });
  timeouts.findLast(t => t.ms === 400 && !t.cleared).fn();
  assert.equal(JSON.parse(storage.get('agy-powertools-pending-drafts'))['conv:conv-c'].text, '待剪切文本');
  rpcCalls.length = 0;
  for (const h of docListeners.get('beforeinput') || []) h.fn({ type: 'beforeinput', inputType: 'deleteContentBackward', target: editor });
  mainText = '';
  timeouts.findLast(t => t.ms === 0 && !t.cleared).fn();
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-c'));

  // 6. Stale disk draft older than tombstone is pruned from Sidecar disk after settings load
  const staleAt = Date.now() - 10_000;
  ctx.__agyPowertools.dispose();
  rpcCalls.length = 0;
  ctx = boot({
    initialDiskDrafts: { 'conv:conv-c': { text: '已经发送过的旧草稿', atMs: staleAt } }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.has('agy-powertools-pending-drafts'), false);
  assert.ok(rpcCalls.some(c => c.method === 'drafts.delete' && c.scopeKey === 'conv:conv-c'));

  ctx.__agyPowertools.dispose();
});
