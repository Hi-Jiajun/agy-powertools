import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, promises as fsp, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { atomicRenameAsync, atomicWriteFile } from './atomic-fs.mjs';
import { DEFAULT_MAX_STAGE_SNAPSHOT_BYTES, readDatabase, walFileStamp } from './database.mjs';
import { distributionProjects, isBufferedTailFlush, projectIdentity, requestRetryErrors, resolveRequestSpeed, summarizeProjects } from './dashboard.mjs';

export { distributionProjects, projectIdentity, summarizeProjects };

const DASHBOARD_CACHE_TTL_MS = 30000;
const ACTIVE_DB_AGE_MS = 24 * 60 * 60 * 1000;
const CLI_APP_DIR_NAME = 'antigravity-cli';
const DESKTOP_APP_DIR_NAME = 'antigravity';
const GEMINI_DIR_NAME = '.gemini';
const T3_DIR_NAME = '.t3';
const T3_ACP_DIR_NAME = 'antigravity-acp';
const DEFAULT_MAX_SCAN_STAGE_BYTES = 128 * 1024 * 1024;
const AMBIGUOUS_DISPLAY_MODEL_ENUMS = new Set([1525, 1528, 1530, 1531]);

export function requestEvents(database, conversationId, generationOwners, generationSpeeds) {
  const projectName = database?.workspace?.name || '';
  const projectPath = database?.workspace?.path || '';
  const generations = (database?.generations || []).filter(g =>
    g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0);
  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const genEvents = generations.map(g => {
    const times = g.stepIndices.map(index => database.times.get(index)).filter(Boolean);
    const created = times.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    // Exclude TTFT for genuine streamed responses so slow prefill/queueing doesn't distort decode speed,
    // while keeping whole-request fallback for buffered providers and extreme short-tail buffered flushes.
    const timing = g.stepIndices.length === 1 && (g.ttftMs == null || g.streamingMs == null) ? times[0] : null;
    const positiveElapsed = (start, end) => Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : null;
    const start = timing?.createdMs ?? timing?.startedMs;
    const end = timing?.finishedMs ?? timing?.completedMs;
    const ttftMs = g.ttftMs ?? positiveElapsed(start, timing?.viewableMs);
    const streamingMs = g.streamingMs ?? positiveElapsed(timing?.viewableMs, end);
    const stepDurationMs = positiveElapsed(start, end);
    const { isStreamed, ...speed } = resolveRequestSpeed({ outputTokens: g.outputTokens, ttftMs, streamingMs, durationMs: stepDurationMs });
    generationSpeeds?.set(g, { ...speed, ttftMs, streamingMs, stepDurationMs });
    const stepIndex = g.stepIndices.reduce((first, index) => Number.isInteger(index) && (first == null || index < first) ? index : first, null);
    return { stepIndex, ...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null }),
      id: g.requestId || `${conversationId}:${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`, conversationId, projectName, projectPath, timestampMs,
      model: g.modelName,
      ...(g.responseModel ? { responseModel: g.responseModel } : {}),
      ...(g.responseModelFull ? { responseModelFull: g.responseModelFull } : {}),
      ...(g.apiProvider && g.apiProvider !== 24 ? { apiProvider: g.apiProvider } : {}),
      ...(g.serviceTier ? { serviceTier: g.serviceTier } : {}),
      ...(g.modelEnum && AMBIGUOUS_DISPLAY_MODEL_ENUMS.has(g.modelEnum) ? { modelEnum: g.modelEnum } : {}),
      role, inputTokens: g.inputTokens, cacheReadTokens: g.cacheReadTokens, outputTokens: g.outputTokens,
      cacheHitPercent: g.inputTokens + g.cacheReadTokens > 0 ? Number((g.cacheReadTokens / (g.inputTokens + g.cacheReadTokens) * 100).toFixed(1)) : null,
      thinkingTokens: g.thinkingTokens, responseTokens: g.responseTokens, ttftMs, streamingMs,
      ...speed,
      error: g.error || '', status: g.error ? 'error' : g.outputTokens > 0 ? 'success' : 'recorded', retries: g.retries, retryErrors:g.retryErrors||[] };
  });
  const checkpointEvents = (database?.checkpointRequests || []).map(cp => {
    const isCompaction = cp.isCompaction !== false;
    const { durationMs, tpsDurationMs, tps, wholeTps, tpsMode } = resolveRequestSpeed({
      outputTokens: cp.outputTokens,
      ttftMs: null,
      streamingMs: null,
      durationMs: cp.durationMs
    });
    const inputTokens = cp.inputTokens || 0;
    const cacheReadTokens = cp.cacheReadTokens || 0;
    const outputTokens = cp.outputTokens || 0;
    const totalIn = inputTokens + cacheReadTokens;
    return {
      stepIndex: cp.stepIndex,
      id: cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs || 0}`,
      conversationId,
      projectName,
      projectPath,
      timestampMs: cp.timestampMs ?? null,
      model: cp.modelName,
      role: isCompaction ? 'compaction' : 'checkpoint',
      kind: isCompaction ? 'compaction' : 'checkpoint',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
      thinkingTokens: cp.thinkingTokens || 0,
      responseTokens: cp.responseTokens || 0,
      ttftMs: null,
      streamingMs: null,
      durationMs,
      tpsDurationMs,
      tps,
      wholeTps,
      tpsMode,
      error: '',
      status: outputTokens > 0 ? 'success' : 'recorded',
      retries: 0,
      retryErrors: []
    };
  });
  if (!checkpointEvents.length) return genEvents;
  return genEvents.concat(checkpointEvents).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
}

const usageDirKey = dataDir => process.platform === 'win32' ? dataDir.toLowerCase() : dataDir;

function canonicalPathIdentity(targetPath) {
  let canonPath = '';
  try {
    const resolvedReal = typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
    canonPath = usageDirKey(resolvedReal);
  } catch {
    canonPath = usageDirKey(resolve(targetPath));
  }
  let devIno = '';
  let isFile = false;
  let isDirectory = false;
  try {
    const st = statSync(targetPath, { bigint: true });
    isFile = st.isFile();
    isDirectory = st.isDirectory();
    if (st.ino !== 0n) devIno = `${st.dev}:${st.ino}`;
  } catch { /* Missing or inaccessible path falls back to canonical path string. */ }
  return { canonPath, devIno, isFile, isDirectory };
}

function isT3AcpEnabled(options = {}) {
  const enabled = options?.includeT3Acp === true || (options?.includeT3Acp === undefined && options?.includeT3 === true);
  if (!enabled) return false;
  if (options?.t3Home === false || options?.t3Home === null) return false;
  if (typeof options?.t3Home === 'string') return Boolean(options.t3Home.trim());
  const env = options?.env || process.env;
  if (typeof env?.T3CODE_HOME === 'string') return Boolean(env.T3CODE_HOME.trim());
  return true;
}

function expandLeadingTilde(rawPath) {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function discoverT3AntigravityDataDirs(resolvedPrimaryDir, options = {}) {
  if (!isT3AcpEnabled(options)) return [];
  const env = options?.env || process.env;
  let t3Home = '';
  if (typeof options?.t3Home === 'string') {
    t3Home = options.t3Home.trim();
  } else if (typeof env?.T3CODE_HOME === 'string') {
    t3Home = env.T3CODE_HOME.trim();
  } else if (
    basename(resolvedPrimaryDir).toLowerCase() === DESKTOP_APP_DIR_NAME &&
    basename(dirname(resolvedPrimaryDir)).toLowerCase() === GEMINI_DIR_NAME
  ) {
    t3Home = join(dirname(dirname(resolvedPrimaryDir)), T3_DIR_NAME);
  }
  if (!t3Home) return [];
  const profilesDir = join(resolve(expandLeadingTilde(t3Home)), 'userdata', 'providers', 'antigravity');
  let entries = [];
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const discovered = [];
  const seenCanon = new Set();
  const seenDevIno = new Set();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const profileDir = join(profilesDir, entry.name);
    const acpDir = resolve(join(profileDir, T3_ACP_DIR_NAME));
    const convDir = join(acpDir, 'conversations');
    const acpId = canonicalPathIdentity(acpDir);
    if (!acpId.isDirectory) continue;
    const convId = canonicalPathIdentity(convDir);
    if (!convId.isDirectory) continue;
    if (seenCanon.has(acpId.canonPath) || (acpId.devIno && seenDevIno.has(acpId.devIno))) continue;
    seenCanon.add(acpId.canonPath);
    if (acpId.devIno) seenDevIno.add(acpId.devIno);
    discovered.push(acpDir);
  }
  return discovered;
}

function resolveUsageDataSources(appDataDir, options = {}) {
  const resolvedPrimaryDir = typeof appDataDir === 'string' && appDataDir.trim() ? resolve(appDataDir.trim()) : '';
  if (!resolvedPrimaryDir) return [];
  const env = options?.env || process.env;
  const configuredCliDir = typeof options?.cliDataDir === 'string' ? options.cliDataDir : env.ANTIGRAVITY_CLI_DATA_DIR;
  const cliDir = typeof configuredCliDir === 'string'
    ? (configuredCliDir.trim() ? resolve(configuredCliDir.trim()) : '')
    : (basename(resolvedPrimaryDir).toLowerCase() === DESKTOP_APP_DIR_NAME
        ? join(dirname(resolvedPrimaryDir), CLI_APP_DIR_NAME)
        : '');
  const cliKey = usageDirKey(cliDir);
  const includeCli = options?.includeCli !== false;
  const candidates = [];
  if (cliDir && includeCli) candidates.push({ dataDir: cliDir, source: 'cli', readOnly: false });
  if (isT3AcpEnabled(options)) {
    for (const t3Dir of discoverT3AntigravityDataDirs(resolvedPrimaryDir, options)) {
      candidates.push({ dataDir: t3Dir, source: 't3', readOnly: true });
    }
  }
  if (Array.isArray(options?.extraDirs)) {
    for (const extraDir of options.extraDirs) {
      if (typeof extraDir === 'string' && extraDir.trim()) {
        const resolvedExtra = resolve(extraDir.trim());
        const key = usageDirKey(resolvedExtra);
        if (!includeCli && key === cliKey) continue;
        candidates.push({ dataDir: resolvedExtra, source: key === cliKey ? 'cli' : 'app', readOnly: false });
      }
    }
  }
  const primaryId = canonicalPathIdentity(resolvedPrimaryDir);
  const byKey = new Map();
  const byCanon = new Map();
  const byDevIno = new Map();
  const primaryEntry = { dataDir: resolvedPrimaryDir, source: 'app', readOnly: false, canonKey: primaryId.canonPath };
  const sources = [primaryEntry];
  byKey.set(usageDirKey(resolvedPrimaryDir), primaryEntry);
  byCanon.set(primaryId.canonPath, primaryEntry);
  if (primaryId.devIno) byDevIno.set(primaryId.devIno, primaryEntry);

  for (const candidate of candidates) {
    const key = usageDirKey(candidate.dataDir);
    if (!includeCli && key === cliKey) continue;
    const ident = canonicalPathIdentity(candidate.dataDir);
    const existing = byKey.get(key) || byCanon.get(ident.canonPath) || (ident.devIno ? byDevIno.get(ident.devIno) : null);
    if (existing) {
      if (candidate.readOnly) existing.readOnly = true;
      continue;
    }
    const entry = {
      dataDir: candidate.dataDir,
      source: candidate.source,
      readOnly: candidate.readOnly,
      canonKey: ident.canonPath
    };
    sources.push(entry);
    byKey.set(key, entry);
    byCanon.set(ident.canonPath, entry);
    if (ident.devIno) byDevIno.set(ident.devIno, entry);
  }
  return sources;
}

export function resolveUsageDataDirs(appDataDir, options = {}) {
  return resolveUsageDataSources(appDataDir, options).map(({ dataDir }) => dataDir);
}

const DB_FILE_NAME_RE = /^[\w-]+\.db$/;
const DB_CACHE_VERSION = 4;
const DB_CACHE_FLUSH_INTERVAL_MS = 300000;
const ARCHIVE_MEM_TTL_MS = 300000;
const ARCHIVE_FLUSH_INTERVAL_MS = 300000;
const DB_WRITE_CHUNK_FILES = 40;
const ARCHIVE_WRITE_CHUNK_RECORDS = 1000;

let cache;
const fileEventsCache = new Map();
let fileCacheKey = '';
const loadedDiskDirs = new Set();
const staleDiskCacheDirs = new Set();
const diskDirtyDirs = new Set();
const dbDirtySeq = new Map();
const diskFlushAt = new Map();
const archiveMemCache = new Map();
const dbWriteGen = new Map();
const dbWriteInFlight = new Map();
const dbWritePending = new Map();
const dbPostSyncReconcile = new Map();
const archiveWriteGen = new Map();
const archiveWriteInFlight = new Map();
const archiveWritePending = new Map();
const archivePostSyncReconcile = new Map();

function bumpGen(map, key) {
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  return next;
}

function invalidateAllAsyncWrites() {
  for (const dir of dbWriteGen.keys()) {
    if (dbWriteInFlight.has(dir)) bumpGen(dbWriteGen, dir);
    else dbWriteGen.delete(dir);
  }
  dbWritePending.clear();

  for (const dir of archiveWriteGen.keys()) {
    if (archiveWriteInFlight.has(dir)) bumpGen(archiveWriteGen, dir);
    else archiveWriteGen.delete(dir);
  }
  archiveWritePending.clear();
}

function markDbCacheDirty(dataDir) {
  diskDirtyDirs.add(dataDir);
  bumpGen(dbDirtySeq, dataDir);
}

function snapshotDbFiles(convDir, activeFileNames) {
  const snapshot = [];
  for (const name of activeFileNames) {
    const entry = fileEventsCache.get(join(convDir, name));
    if (entry) snapshot.push([name, entry]);
  }
  return snapshot;
}

function fileStamp(filePath) {
  try {
    const s = statSync(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

function usageCacheDir(entry, primaryDir) {
  if (!entry.readOnly) {
    return join(entry.dataDir, 'plugin_data', 'agy-powertools');
  }
  const keyHash = createHash('sha256').update(entry.canonKey || usageDirKey(entry.dataDir)).digest('hex').slice(0, 16);
  return join(primaryDir, 'plugin_data', 'agy-powertools', 'external', keyHash);
}

function loadDbEventsCache(dataDir, convDir, source, cacheDir = join(dataDir, 'plugin_data', 'agy-powertools')) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(cacheDir, 'db-events-cache.json');
  if (!existsSync(cachePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed?.version !== DB_CACHE_VERSION || !parsed.files || typeof parsed.files !== 'object') {
      staleDiskCacheDirs.add(dataDir);
      return;
    }
    for (const [name, entry] of Object.entries(parsed.files)) {
      if (!DB_FILE_NAME_RE.test(name)) continue;
      if (typeof entry?.stamp !== 'string' || !Array.isArray(entry?.events)) continue;
      let valid = true;
      const events = [];
      for (const r of entry.events) {
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.conversationId !== 'string' || !Array.isArray(r.retryErrors)) {
          valid = false;
          break;
        }
        events.push(normalizeArchivedEvent(r, source));
      }
      if (!valid) continue;
      if (entry.events.some(event => event.source !== source)) {
        markDbCacheDirty(dataDir);
        staleDiskCacheDirs.add(dataDir);
      }
      fileEventsCache.set(join(convDir, name), { stamp: entry.stamp.replace(/^(\d+(?:\.\d+)?:\d+\|)\d+(?:\.\d+)?:0$/, '$1'), events });
    }
  } catch {
    staleDiskCacheDirs.add(dataDir);
    /* Missing or invalid disk cache falls back to cold scan. */
  }
}

function saveDbEventsCache(dataDir, convDir, activeFileNames, cacheDir = join(dataDir, 'plugin_data', 'agy-powertools'), { allowWrite = true } = {}) {
  if (!allowWrite) return;
  const gen = bumpGen(dbWriteGen, dataDir);
  dbWritePending.delete(dataDir);
  const directory = cacheDir;
  const cachePath = join(directory, 'db-events-cache.json');
  const files = {};
  for (const name of activeFileNames) {
    const entry = fileEventsCache.get(join(convDir, name));
    if (entry) files[name] = entry;
  }
  const serialized = JSON.stringify({ version: DB_CACHE_VERSION, files });
  try {
    atomicWriteFile(cachePath, serialized, { mode: 0o600, dirMode: 0o700 });
    diskDirtyDirs.delete(dataDir);
    staleDiskCacheDirs.delete(dataDir);
    diskFlushAt.set(dataDir, Date.now());
    if (dbWriteInFlight.has(dataDir)) {
      dbPostSyncReconcile.set(dataDir, { cachePath, serialized, gen });
    } else {
      dbPostSyncReconcile.delete(dataDir);
    }
  } catch { /* Read-only profiles keep using in-memory cache. */ }
}

function scheduleDbEventsCacheWriteAsync(dataDir, snapshot, capturedDirtySeq = dbDirtySeq.get(dataDir), cacheDir = join(dataDir, 'plugin_data', 'agy-powertools')) {
  if (dbWriteInFlight.has(dataDir)) {
    dbWritePending.set(dataDir, { snapshot, capturedDirtySeq, cacheDir, expectedGen: dbWriteGen.get(dataDir) || 0 });
    return;
  }
  const gen = bumpGen(dbWriteGen, dataDir);
  const task = (async () => {
    let fh = null;
    let temp = '';
    let renamed = false;
    try {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
      if (dbWriteGen.get(dataDir) !== gen) return;
      const directory = cacheDir;
      const cachePath = join(directory, 'db-events-cache.json');
      temp = join(directory, `db-events-cache.${process.pid}.${randomUUID()}.tmp`);
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      if (dbWriteGen.get(dataDir) !== gen) return;
      fh = await fsp.open(temp, 'wx', 0o600);
      await fh.writeFile(`{"version":${DB_CACHE_VERSION},"files":{`);
      for (let i = 0; i < snapshot.length; i += DB_WRITE_CHUNK_FILES) {
        if (dbWriteGen.get(dataDir) !== gen) return;
        const end = Math.min(snapshot.length, i + DB_WRITE_CHUNK_FILES);
        let chunk = '';
        for (let j = i; j < end; j++) {
          const [name, entry] = snapshot[j];
          chunk += `${j > 0 ? ',' : ''}${JSON.stringify(name)}:${JSON.stringify(entry)}`;
        }
        if (chunk) await fh.writeFile(chunk);
        if (end < snapshot.length) {
          await new Promise(resolveImmediate => setImmediate(resolveImmediate));
        }
      }
      if (dbWriteGen.get(dataDir) !== gen) return;
      await fh.writeFile('}}');
      await fh.close();
      fh = null;
      if (dbWriteGen.get(dataDir) !== gen) return;
      const res = await atomicRenameAsync(temp, cachePath, {
        mode: 0o600,
        shouldAbort: () => dbWriteGen.get(dataDir) !== gen
      });
      renamed = res.renamed;
      if (renamed && dbWriteGen.get(dataDir) === gen) {
        if (dbDirtySeq.get(dataDir) === capturedDirtySeq) diskDirtyDirs.delete(dataDir);
        staleDiskCacheDirs.delete(dataDir);
        diskFlushAt.set(dataDir, Date.now());
      }
    } catch { /* Read-only profiles or deleted temp dirs keep using in-memory cache. */ }
    finally {
      if (fh) { try { await fh.close(); } catch {} }
      if (temp && !renamed) { try { await fsp.rm(temp, { force: true }); } catch {} }
      if (dbWriteInFlight.get(dataDir) === task) {
        dbWriteInFlight.delete(dataDir);
      }
      const reconcile = dbPostSyncReconcile.get(dataDir);
      if (reconcile) {
        dbPostSyncReconcile.delete(dataDir);
        if (renamed && reconcile.gen > gen) {
          try { atomicWriteFile(reconcile.cachePath, reconcile.serialized, { mode: 0o600, dirMode: 0o700 }); } catch {}
        }
      }
      const pending = dbWritePending.get(dataDir);
      if (pending) {
        dbWritePending.delete(dataDir);
        if (dbWriteGen.get(dataDir) === pending.expectedGen) {
          scheduleDbEventsCacheWriteAsync(dataDir, pending.snapshot, pending.capturedDirtySeq, pending.cacheDir);
        }
      }
    }
  })();
  dbWriteInFlight.set(dataDir, task);
}

function scheduleUsageArchiveWriteAsync(dataDir, memKey, archivePath, records) {
  if (archiveWriteInFlight.has(dataDir)) {
    archiveWritePending.set(dataDir, { memKey, archivePath, records, expectedGen: archiveWriteGen.get(dataDir) || 0 });
    return;
  }
  const gen = bumpGen(archiveWriteGen, dataDir);
  const directory = dirname(archivePath);
  const task = (async () => {
    let fh = null;
    let temp = '';
    let renamed = false;
    try {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
      if (archiveWriteGen.get(dataDir) !== gen) return;
      temp = join(directory, `usage-history.${process.pid}.${randomUUID()}.tmp`);
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      if (archiveWriteGen.get(dataDir) !== gen) return;
      fh = await fsp.open(temp, 'wx', 0o600);
      await fh.writeFile('[');
      for (let i = 0; i < records.length; i += ARCHIVE_WRITE_CHUNK_RECORDS) {
        if (archiveWriteGen.get(dataDir) !== gen) return;
        const end = Math.min(records.length, i + ARCHIVE_WRITE_CHUNK_RECORDS);
        let chunk = '';
        for (let j = i; j < end; j++) {
          chunk += `${j > 0 ? ',' : ''}${JSON.stringify(records[j])}`;
        }
        if (chunk) await fh.writeFile(chunk);
        if (end < records.length) {
          await new Promise(resolveImmediate => setImmediate(resolveImmediate));
        }
      }
      if (archiveWriteGen.get(dataDir) !== gen) return;
      await fh.writeFile(']');
      await fh.close();
      fh = null;
      if (archiveWriteGen.get(dataDir) !== gen) return;
      const res = await atomicRenameAsync(temp, archivePath, {
        mode: 0o600,
        shouldAbort: () => archiveWriteGen.get(dataDir) !== gen
      });
      renamed = res.renamed;
      const mem = archiveMemCache.get(memKey);
      if (renamed && mem && archiveWriteGen.get(dataDir) === gen) {
        mem.stamp = fileStamp(archivePath);
      }
    } catch { /* Live statistics remain available on read-only profiles. */ }
    finally {
      if (fh) { try { await fh.close(); } catch {} }
      if (temp && !renamed) { try { await fsp.rm(temp, { force: true }); } catch {} }
      if (archiveWriteInFlight.get(dataDir) === task) {
        archiveWriteInFlight.delete(dataDir);
      }
      const reconcile = archivePostSyncReconcile.get(dataDir);
      if (reconcile) {
        archivePostSyncReconcile.delete(dataDir);
        if (renamed && reconcile.gen > gen) {
          try {
            atomicWriteFile(reconcile.archivePath, reconcile.serialized, { mode: 0o600, dirMode: 0o700 });
            const mem = archiveMemCache.get(reconcile.memKey);
            if (mem && archiveWriteGen.get(dataDir) === reconcile.gen) {
              mem.stamp = fileStamp(reconcile.archivePath);
            }
          } catch {}
        }
      }
      const pending = archiveWritePending.get(dataDir);
      if (pending) {
        archiveWritePending.delete(dataDir);
        if (archiveWriteGen.get(dataDir) === pending.expectedGen) {
          scheduleUsageArchiveWriteAsync(dataDir, pending.memKey, pending.archivePath, pending.records);
        }
      }
    }
  })();
  archiveWriteInFlight.set(dataDir, task);
}

export async function flushPendingAnalyticsWrites({ timeoutMs = 2000 } = {}) {
  const drain = async () => {
    while (dbWriteInFlight.size > 0 || archiveWriteInFlight.size > 0) {
      await Promise.allSettled([...dbWriteInFlight.values(), ...archiveWriteInFlight.values()]);
    }
  };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    await drain();
    return;
  }
  let timer = null;
  try {
    await Promise.race([
      drain(),
      new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const ARCHIVE_RETENTION_MS = 90 * 86400000;
const ARCHIVE_MAX_REQUESTS = 20000;

function normalizeArchivedEvent(record, source) {
  if (record.source !== source) record = { ...record, source };
  if (source === 't3' && !record.accountEmail && record.unattributedExternal !== true) {
    record = { ...record, unattributedExternal: true };
  }
  const isStreamTimed = record.tpsMode === 'stream' || (
    record.tpsMode == null &&
    record.tpsDurationMs != null &&
    record.streamingMs != null &&
    record.tpsDurationMs === record.streamingMs
  );
  if (!isStreamTimed) return record;
  const durationMs = record.durationMs != null
    ? record.durationMs
    : (record.ttftMs != null && record.streamingMs != null ? record.ttftMs + record.streamingMs : null);
  if (!isBufferedTailFlush(record.outputTokens, record.streamingMs, durationMs)) return record;
  const speed = resolveRequestSpeed({
    outputTokens: record.outputTokens,
    ttftMs: record.ttftMs,
    streamingMs: record.streamingMs,
    durationMs
  });
  return {
    ...record,
    durationMs: speed.durationMs,
    tpsDurationMs: speed.tpsDurationMs,
    tps: speed.tps,
    wholeTps: record.wholeTps ?? speed.wholeTps,
    tpsMode: speed.tpsMode
  };
}

function appendEvents(target, items) {
  for (const item of items) target.push(item);
}

function readArchivedEventsFile(archivePath, cutoff, source = 't3') {
  try {
    if (!lstatSync(archivePath).isFile()) return [];
    const records = JSON.parse(readFileSync(archivePath, 'utf8'));
    if (!Array.isArray(records)) return [];
    return records
      .filter(r => r && typeof r.id === 'string' && typeof r.conversationId === 'string' && Array.isArray(r.retryErrors))
      .map(r => normalizeArchivedEvent(r, source))
      .filter(r => r.timestampMs >= cutoff);
  } catch {
    return [];
  }
}

function loadOrphanedExternalArchives(primaryDir, activeExternalCacheDirs, nowMs, force) {
  if (!primaryDir) return [];
  const externalRoot = join(primaryDir, 'plugin_data', 'agy-powertools', 'external');
  let entries = [];
  try {
    entries = readdirSync(externalRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const cutoff = nowMs - ARCHIVE_RETENTION_MS;
  const orphaned = [];
  for (const entry of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const extCacheDir = join(externalRoot, entry.name);
    if (activeExternalCacheDirs.has(usageDirKey(extCacheDir))) continue;
    const archivePath = join(extCacheDir, 'usage-history-cache.json');
    const archiveStamp = fileStamp(archivePath);
    if (!archiveStamp) continue;
    const memKey = `orphan:${extCacheDir}`;
    const memArchive = archiveMemCache.get(memKey);
    let events;
    if (!force && memArchive && memArchive.stamp === archiveStamp && nowMs - memArchive.at < ARCHIVE_MEM_TTL_MS) {
      events = memArchive.events.filter(r => r.timestampMs >= cutoff);
    } else {
      events = readArchivedEventsFile(archivePath, cutoff, 't3');
      archiveMemCache.set(memKey, { at: nowMs, stamp: archiveStamp, events });
    }
    appendEvents(orphaned, events);
  }
  return orphaned;
}

function mergeUsageArchive(dataDir, source, parsedIds, liveEvents, now, {
  force = false,
  dirDeleted = false,
  removedEvents = [],
  archivePath,
  archiveStamp,
  memArchive,
  memKey,
  allowWrite = true
} = {}) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');
  const path = archivePath || join(directory, 'usage-history-cache.json');
  const resolvedMemKey = memKey || `${dataDir}\0${source}`;
  const currentStamp = archiveStamp !== undefined ? archiveStamp : fileStamp(path);
  const canReuseMem = !force && memArchive && memArchive.stamp === currentStamp;
  let previous = '', archived = [], loadedFromDisk = false;
  if (canReuseMem) {
    archived = memArchive.allArchived;
  } else {
    loadedFromDisk = true;
    try {
      previous = readFileSync(path, 'utf8');
      const records = JSON.parse(previous);
      if (Array.isArray(records)) archived = records.filter(r => r && typeof r.id === 'string' &&
        typeof r.conversationId === 'string' && Array.isArray(r.retryErrors)).map(r => normalizeArchivedEvent(r, source));
    } catch { /* A missing or invalid archive can be rebuilt from live files. */ }
  }
  const cutoff = now - ARCHIVE_RETENTION_MS;
  const retained = archived.filter(r => r.timestampMs >= cutoff && !parsedIds.has(r.conversationId));
  const mergedArchived = removedEvents.length
    ? (() => {
        const seen = new Set();
        const combined = [];
        for (const r of removedEvents) {
          if (r && r.timestampMs >= cutoff && !parsedIds.has(r.conversationId) && !seen.has(r.id)) {
            seen.add(r.id);
            combined.push(r);
          }
        }
        for (const r of retained) {
          if (!seen.has(r.id)) {
            seen.add(r.id);
            combined.push(r);
          }
        }
        return combined;
      })()
    : retained;
  const records = liveEvents.filter(r => r.timestampMs >= cutoff).concat(mergedArchived)
    .sort((a, b) => b.timestampMs - a.timestampMs).slice(0, ARCHIVE_MAX_REQUESTS);
  const retainedOut = records.filter(r => !parsedIds.has(r.conversationId));

  const mustSyncWrite = force || !currentStamp || dirDeleted || loadedFromDisk;
  let nextStamp = currentStamp;
  let nextFlushAt = memArchive?.lastFlushAt || 0;
  if (allowWrite && mustSyncWrite) {
    const gen = bumpGen(archiveWriteGen, dataDir);
    archiveWritePending.delete(dataDir);
    const serialized = JSON.stringify(records);
    if ((previous || records.length) && previous !== serialized) {
      try {
        atomicWriteFile(path, serialized, { mode: 0o600, dirMode: 0o700 });
        nextStamp = fileStamp(path);
        nextFlushAt = now;
        if (archiveWriteInFlight.has(dataDir)) {
          archivePostSyncReconcile.set(dataDir, { archivePath: path, serialized, gen, memKey: resolvedMemKey });
        } else {
          archivePostSyncReconcile.delete(dataDir);
        }
      } catch { /* Live statistics remain available on read-only profiles. */ }
    } else if (previous && archiveWriteInFlight.has(dataDir)) {
      // An older rename may already be running even if the disk matches this snapshot now.
      archivePostSyncReconcile.set(dataDir, { archivePath: path, serialized, gen, memKey: resolvedMemKey });
    }
  } else if (allowWrite && records.length > 0 && now - nextFlushAt >= ARCHIVE_FLUSH_INTERVAL_MS) {
    nextFlushAt = now;
    scheduleUsageArchiveWriteAsync(dataDir, resolvedMemKey, path, records);
  }

  archiveMemCache.set(resolvedMemKey, {
    at: now,
    stamp: nextStamp,
    events: retainedOut,
    allArchived: records,
    lastFlushAt: nextFlushAt
  });
  return retainedOut;
}

export function usageDashboard(appDataDir, options = {}) {
  const force = options?.force === true;
  const refreshActive = options?.refreshActive === true;
  const ttlMs = Number.isFinite(options?.maxAgeMs) && options.maxAgeMs >= 0 ? options.maxAgeMs : DASHBOARD_CACHE_TTL_MS;
  const includeT3Acp = isT3AcpEnabled(options);
  const dataSources = resolveUsageDataSources(appDataDir, options);
  const primaryDir = dataSources[0]?.dataDir || '';
  const allowPrimaryDiskWrite = Boolean(primaryDir && !dataSources[0]?.readOnly);
  const cacheKey = `${JSON.stringify(dataSources)}\x01${includeT3Acp ? '1' : '0'}`;
  if (!force && !refreshActive && ttlMs > 0 && cache?.dir === cacheKey && Date.now() - cache.at < ttlMs) return cache.value;
  const activeCutoff = Date.now() - ACTIVE_DB_AGE_MS;
  if (fileCacheKey !== cacheKey) {
    invalidateAllAsyncWrites();
    fileEventsCache.clear();
    loadedDiskDirs.clear();
    staleDiskCacheDirs.clear();
    diskDirtyDirs.clear();
    dbDirtySeq.clear();
    diskFlushAt.clear();
    archiveMemCache.clear();
    fileCacheKey = cacheKey;
  }
  const activeFiles = new Set();
  const activeExternalCacheDirs = new Set();
  const seenDbCanonPaths = new Set();
  const seenDbDevInos = new Set();
  const unique = new Map();
  const archivedEvents = [];
  const parsedConversations = { app: new Set(), cli: new Set(), t3: new Set() };
  const maxStageBytes = Number.isFinite(options?.maxStageBytes) && options.maxStageBytes >= 0
    ? options.maxStageBytes
    : DEFAULT_MAX_STAGE_SNAPSHOT_BYTES;
  const stageBudget = {
    remainingBytes: Number.isFinite(options?.maxTotalStageBytes) && options.maxTotalStageBytes >= 0
      ? options.maxTotalStageBytes
      : DEFAULT_MAX_SCAN_STAGE_BYTES
  };

  for (const entry of dataSources) {
    const { dataDir, source, readOnly } = entry;
    const parsedIds = new Set();
    const liveEvents = [];
    const convDir = join(dataDir, 'conversations');
    const cacheDir = usageCacheDir(entry, primaryDir);
    const allowWrite = readOnly ? allowPrimaryDiskWrite : true;
    if (readOnly) {
      activeExternalCacheDirs.add(usageDirKey(cacheDir));
    }
    loadDbEventsCache(dataDir, convDir, source, cacheDir);
    let entries = [];
    try { entries = readdirSync(convDir); } catch {}
    const files = entries.filter(name => DB_FILE_NAME_RE.test(name));
    const cacheableFiles = [];
    let dirChanged = false, dirParsedCount = 0;
    const dirActiveFiles = new Set();
    for (const file of files) {
      const databasePath = join(convDir, file);
      const dbId = canonicalPathIdentity(databasePath);
      if (!dbId.isFile) continue;
      if (seenDbCanonPaths.has(dbId.canonPath) || (dbId.devIno && seenDbDevInos.has(dbId.devIno))) {
        continue;
      }
      seenDbCanonPaths.add(dbId.canonPath);
      if (dbId.devIno) seenDbDevInos.add(dbId.devIno);

      activeFiles.add(databasePath);
      dirActiveFiles.add(databasePath);
      const id = file.slice(0, -3);
      const mainStamp = fileStamp(databasePath);
      const walStamp = walFileStamp(`${databasePath}-wal`);
      const stamp = walStamp === null ? null : `${mainStamp}|${walStamp}`;
      const refreshDb = refreshActive && (Boolean(walStamp) || Number.parseFloat(mainStamp) >= activeCutoff);
      const cached = fileEventsCache.get(databasePath);
      const cacheMiss = stamp === null || cached?.stamp !== stamp;
      let events = cached?.events;
      let effectiveStamp = stamp;
      if (force || cacheMiss || refreshDb) {
        const db = readDatabase(dataDir, id, {
          force: force || refreshDb || stamp === null,
          walStamp,
          noSidecarWrites: readOnly,
          ...(readOnly ? { maxStageBytes, stageBudget } : {})
        });
        if (db) {
          events = requestEvents(db, id).map(event => (
            source === 't3'
              ? { ...event, source: 't3', ...(!event.accountEmail ? { unattributedExternal: true } : {}) }
              : { ...event, source }
          ));
          effectiveStamp = 'snapshotStamp' in db ? db.snapshotStamp : stamp;
          if (effectiveStamp !== null) {
            fileEventsCache.set(databasePath, { stamp: effectiveStamp, events });
            dirChanged = true;
            dirParsedCount++;
          }
        } else if (force || cacheMiss) continue;
      }
      if (effectiveStamp !== null) cacheableFiles.push(file);
      parsedIds.add(id);
      (parsedConversations[source] || (parsedConversations[source] = new Set())).add(id);
      for (const event of events) {
        const normalizedEvent = source === 't3' && !event.accountEmail && event.unattributedExternal !== true
          ? { ...event, source: 't3', unattributedExternal: true }
          : event;
        liveEvents.push(normalizedEvent);
        if (!unique.has(normalizedEvent.id)) unique.set(normalizedEvent.id, normalizedEvent);
      }
    }
    const dirPrefix = convDir.endsWith(sep) ? convDir : convDir + sep;
    let dirDeleted = false;
    const removedEvents = [];
    for (const cachedPath of fileEventsCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !dirActiveFiles.has(cachedPath)) {
        const dropped = fileEventsCache.get(cachedPath);
        if (dropped?.events?.length) appendEvents(removedEvents, dropped.events);
        fileEventsCache.delete(cachedPath);
        dirChanged = true;
        dirDeleted = true;
      }
    }
    if (dirChanged) markDbCacheDirty(dataDir);
    const nowMs = Date.now();
    const archivePath = join(cacheDir, 'usage-history-cache.json');
    const archiveStamp = fileStamp(archivePath);
    const archiveMemKey = `${dataDir}\0${source}`;
    const memArchive = archiveMemCache.get(archiveMemKey);
    let dirArchived;
    if (!force && !dirChanged && memArchive && memArchive.stamp === archiveStamp && nowMs - memArchive.at < ARCHIVE_MEM_TTL_MS) {
      dirArchived = memArchive.events;
    } else {
      dirArchived = mergeUsageArchive(dataDir, source, parsedIds, liveEvents, nowMs, {
        force,
        dirDeleted,
        removedEvents,
        archivePath,
        archiveStamp,
        memArchive,
        memKey: archiveMemKey,
        allowWrite
      });
    }
    appendEvents(archivedEvents, dirArchived);
    const dbCachePath = join(cacheDir, 'db-events-cache.json');
    const dbCacheExists = existsSync(dbCachePath);
    const mustSyncDbCache = force || files.length === 0 || !dbCacheExists || staleDiskCacheDirs.has(dataDir);
    const flushDue = dirParsedCount >= 10 || nowMs - (diskFlushAt.get(dataDir) || 0) >= DB_CACHE_FLUSH_INTERVAL_MS;
    if (allowWrite && diskDirtyDirs.has(dataDir) && (files.length > 0 || dbCacheExists) && (mustSyncDbCache || flushDue)) {
      if (mustSyncDbCache) {
        saveDbEventsCache(dataDir, convDir, cacheableFiles, cacheDir, { allowWrite });
      } else {
        scheduleDbEventsCacheWriteAsync(dataDir, snapshotDbFiles(convDir, cacheableFiles), dbDirtySeq.get(dataDir), cacheDir);
      }
    }
  }
  if (includeT3Acp) {
    appendEvents(archivedEvents, loadOrphanedExternalArchives(primaryDir, activeExternalCacheDirs, Date.now(), force));
  }
  for (const event of archivedEvents) {
    const sourceSet = parsedConversations[event.source || 'app'];
    if ((!sourceSet || !sourceSet.has(event.conversationId)) && !unique.has(event.id)) unique.set(event.id, event);
  }
  for (const cachedPath of fileEventsCache.keys()) {
    if (!activeFiles.has(cachedPath)) fileEventsCache.delete(cachedPath);
  }
  const requests = [...unique.values()].sort((a,b) => (b.timestampMs || 0) - (a.timestampMs || 0));
  const days = new Map();
  for (const r of requests) {
    if (!r.timestampMs) continue;
    const date = new Date(r.timestampMs);
    const key = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
    if (!days.has(key)) days.set(key, { date: key, requests: 0, tokens: 0 });
    const day = days.get(key); day.requests++; day.tokens += r.inputTokens + r.cacheReadTokens + r.outputTokens;
  }
  const errors=requests.flatMap(r=>[...(r.error?[r]:[]),...requestRetryErrors(r).map((error,index)=>({...r,id:`${r.id}:retry:${index}`,status:'error',error}))]);
  const value = { requests, totalRequests: requests.length, errors, totalErrors:errors.length, days:[...days.values()], updatedAtMs:Date.now() };
  cache = { dir: cacheKey, at: Date.now(), value }; return value;
}
