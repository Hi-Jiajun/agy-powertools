import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { readDatabase } from './database.mjs';
import { distributionProjects, isBufferedTailFlush, projectIdentity, resolveRequestSpeed, summarizeProjects } from './dashboard.mjs';

export { distributionProjects, projectIdentity, summarizeProjects };

const DASHBOARD_CACHE_TTL_MS = 30000;
const CLI_APP_DIR_NAME = 'antigravity-cli';
const DESKTOP_APP_DIR_NAME = 'antigravity';

export function requestEvents(database, conversationId, generationOwners) {
  const projectName = database?.workspace?.name || '';
  const projectPath = database?.workspace?.path || '';
  const generations = (database?.generations || []).filter(g => g.modelName || g.error || g.outputTokens);
  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const genEvents = generations.map(g => {
    const times = g.stepIndices.map(index => database.times.get(index)).filter(Boolean);
    const created = times.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    // Exclude TTFT for genuine streamed responses so slow prefill/queueing doesn't distort decode speed,
    // while keeping whole-request fallback for buffered providers and extreme short-tail buffered flushes.
    const { durationMs, tpsDurationMs, tps, wholeTps, tpsMode } = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs: g.ttftMs,
      streamingMs: g.streamingMs
    });
    const stepIndex = g.stepIndices.reduce((first, index) => Number.isInteger(index) && (first == null || index < first) ? index : first, null);
    return { stepIndex, ...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null }),
      id: g.requestId || `${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`, conversationId, projectName, projectPath, timestampMs,
      model: g.modelName, role, inputTokens: g.inputTokens, cacheReadTokens: g.cacheReadTokens, outputTokens: g.outputTokens,
      cacheHitPercent: g.inputTokens + g.cacheReadTokens > 0 ? Number((g.cacheReadTokens / (g.inputTokens + g.cacheReadTokens) * 100).toFixed(1)) : null,
      thinkingTokens: g.thinkingTokens, responseTokens: g.responseTokens, ttftMs: g.ttftMs, streamingMs: g.streamingMs,
      durationMs, tpsDurationMs, tps, wholeTps, tpsMode,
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

export function resolveUsageDataDirs(appDataDir, options = {}) {
  const resolvedPrimaryDir = typeof appDataDir === 'string' && appDataDir.trim() ? resolve(appDataDir.trim()) : '';
  if (!resolvedPrimaryDir) return [];
  const candidateDirs = [resolvedPrimaryDir];
  if (options?.includeCli !== false) {
    const env = options?.env || process.env;
    if (typeof options?.cliDataDir === 'string') {
      if (options.cliDataDir.trim()) candidateDirs.push(resolve(options.cliDataDir.trim()));
    } else if (typeof env?.ANTIGRAVITY_CLI_DATA_DIR === 'string') {
      if (env.ANTIGRAVITY_CLI_DATA_DIR.trim()) candidateDirs.push(resolve(env.ANTIGRAVITY_CLI_DATA_DIR.trim()));
    } else if (basename(resolvedPrimaryDir).toLowerCase() === DESKTOP_APP_DIR_NAME) {
      candidateDirs.push(join(dirname(resolvedPrimaryDir), CLI_APP_DIR_NAME));
    }
  }
  if (Array.isArray(options?.extraDirs)) {
    for (const extraDir of options.extraDirs) {
      if (typeof extraDir === 'string' && extraDir.trim()) candidateDirs.push(resolve(extraDir.trim()));
    }
  }
  const seenKeys = new Set();
  const dataDirs = [];
  for (const dataDir of candidateDirs) {
    const normalizedDirKey = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir;
    if (!seenKeys.has(normalizedDirKey)) {
      seenKeys.add(normalizedDirKey);
      dataDirs.push(dataDir);
    }
  }
  return dataDirs;
}

const DB_FILE_NAME_RE = /^[\w-]+\.db$/;
const DB_CACHE_VERSION = 3;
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
const diskFlushAt = new Map();
const archiveMemCache = new Map();
const dbWriteGen = new Map();
const dbWriteInFlight = new Map();
const dbWritePending = new Map();
const archiveWriteGen = new Map();
const archiveWriteInFlight = new Map();
const archiveWritePending = new Map();

function fileStamp(filePath) {
  try {
    const s = statSync(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

function loadDbEventsCache(dataDir, convDir) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');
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
        events.push(normalizeArchivedEvent(r));
      }
      if (!valid) continue;
      fileEventsCache.set(join(convDir, name), { stamp: entry.stamp, events });
    }
  } catch {
    staleDiskCacheDirs.add(dataDir);
    /* Missing or invalid disk cache falls back to cold scan. */
  }
}

function bumpGen(map, key) {
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  return next;
}

function saveDbEventsCache(dataDir, convDir, activeFileNames) {
  bumpGen(dbWriteGen, dataDir);
  dbWritePending.delete(dataDir);
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');
  const cachePath = join(directory, 'db-events-cache.json');
  const files = {};
  for (const name of activeFileNames) {
    const entry = fileEventsCache.get(join(convDir, name));
    if (entry) files[name] = entry;
  }
  const temp = join(directory, `db-events-cache-${randomUUID()}.tmp`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ version: DB_CACHE_VERSION, files }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, cachePath);
    diskDirtyDirs.delete(dataDir);
    staleDiskCacheDirs.delete(dataDir);
    diskFlushAt.set(dataDir, Date.now());
  } catch { /* Read-only profiles keep using in-memory cache. */ }
  finally { try { rmSync(temp, { force: true }); } catch {} }
}

function scheduleDbEventsCacheWriteAsync(dataDir, convDir, activeFileNames) {
  const snapshot = [];
  for (const name of activeFileNames) {
    const entry = fileEventsCache.get(join(convDir, name));
    if (entry) snapshot.push([name, entry]);
  }
  if (dbWriteInFlight.has(dataDir)) {
    dbWritePending.set(dataDir, { convDir, activeFileNames: activeFileNames.slice() });
    return;
  }
  const gen = bumpGen(dbWriteGen, dataDir);
  const task = (async () => {
    let fh = null;
    let temp = '';
    try {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
      if (dbWriteGen.get(dataDir) !== gen) return;
      const directory = join(dataDir, 'plugin_data', 'agy-powertools');
      const cachePath = join(directory, 'db-events-cache.json');
      temp = join(directory, `db-events-cache-${randomUUID()}.tmp`);
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      if (dbWriteGen.get(dataDir) !== gen) return;
      fh = await fsp.open(temp, 'wx', 0o600);
      await fh.write(`{"version":${DB_CACHE_VERSION},"files":{`);
      for (let i = 0; i < snapshot.length; i += DB_WRITE_CHUNK_FILES) {
        if (dbWriteGen.get(dataDir) !== gen) return;
        const end = Math.min(snapshot.length, i + DB_WRITE_CHUNK_FILES);
        let chunk = '';
        for (let j = i; j < end; j++) {
          const [name, entry] = snapshot[j];
          chunk += `${j > 0 ? ',' : ''}${JSON.stringify(name)}:${JSON.stringify(entry)}`;
        }
        if (chunk) await fh.write(chunk);
        if (end < snapshot.length) {
          await new Promise(resolveImmediate => setImmediate(resolveImmediate));
        }
      }
      if (dbWriteGen.get(dataDir) !== gen) return;
      await fh.write('}}');
      await fh.close();
      fh = null;
      if (dbWriteGen.get(dataDir) !== gen) return;
      await fsp.rename(temp, cachePath);
      if (dbWriteGen.get(dataDir) === gen) {
        diskDirtyDirs.delete(dataDir);
        diskFlushAt.set(dataDir, Date.now());
      }
    } catch { /* Read-only profiles or deleted temp dirs keep using in-memory cache. */ }
    finally {
      if (fh) { try { await fh.close(); } catch {} }
      if (temp) { try { await fsp.rm(temp, { force: true }); } catch {} }
      if (dbWriteInFlight.get(dataDir) === task) {
        dbWriteInFlight.delete(dataDir);
      }
      const pending = dbWritePending.get(dataDir);
      if (pending) {
        dbWritePending.delete(dataDir);
        if (dbWriteGen.get(dataDir) === gen) {
          scheduleDbEventsCacheWriteAsync(dataDir, pending.convDir, pending.activeFileNames);
        }
      }
    }
  })();
  dbWriteInFlight.set(dataDir, task);
}

function scheduleUsageArchiveWriteAsync(dataDir, archivePath, records, nowMs) {
  if (archiveWriteInFlight.has(dataDir)) {
    archiveWritePending.set(dataDir, { archivePath, records, nowMs });
    return;
  }
  const gen = bumpGen(archiveWriteGen, dataDir);
  const directory = dirname(archivePath);
  const task = (async () => {
    let fh = null;
    let temp = '';
    try {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
      if (archiveWriteGen.get(dataDir) !== gen) return;
      temp = join(directory, `usage-history-${randomUUID()}.tmp`);
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      if (archiveWriteGen.get(dataDir) !== gen) return;
      fh = await fsp.open(temp, 'wx', 0o600);
      await fh.write('[');
      for (let i = 0; i < records.length; i += ARCHIVE_WRITE_CHUNK_RECORDS) {
        if (archiveWriteGen.get(dataDir) !== gen) return;
        const end = Math.min(records.length, i + ARCHIVE_WRITE_CHUNK_RECORDS);
        let chunk = '';
        for (let j = i; j < end; j++) {
          chunk += `${j > 0 ? ',' : ''}${JSON.stringify(records[j])}`;
        }
        if (chunk) await fh.write(chunk);
        if (end < records.length) {
          await new Promise(resolveImmediate => setImmediate(resolveImmediate));
        }
      }
      if (archiveWriteGen.get(dataDir) !== gen) return;
      await fh.write(']');
      await fh.close();
      fh = null;
      if (archiveWriteGen.get(dataDir) !== gen) return;
      await fsp.rename(temp, archivePath);
      const mem = archiveMemCache.get(dataDir);
      if (mem && archiveWriteGen.get(dataDir) === gen) {
        mem.stamp = fileStamp(archivePath);
        mem.lastFlushAt = nowMs;
      }
    } catch { /* Live statistics remain available on read-only profiles. */ }
    finally {
      if (fh) { try { await fh.close(); } catch {} }
      if (temp) { try { await fsp.rm(temp, { force: true }); } catch {} }
      if (archiveWriteInFlight.get(dataDir) === task) {
        archiveWriteInFlight.delete(dataDir);
      }
      const pending = archiveWritePending.get(dataDir);
      if (pending) {
        archiveWritePending.delete(dataDir);
        if (archiveWriteGen.get(dataDir) === gen) {
          scheduleUsageArchiveWriteAsync(dataDir, pending.archivePath, pending.records, pending.nowMs);
        }
      }
    }
  })();
  archiveWriteInFlight.set(dataDir, task);
}

export async function flushPendingAnalyticsWrites() {
  while (dbWriteInFlight.size > 0 || archiveWriteInFlight.size > 0) {
    await Promise.allSettled([...dbWriteInFlight.values(), ...archiveWriteInFlight.values()]);
  }
}

function dbStamp(dbPath) {
  return [dbPath, `${dbPath}-wal`].map(fileStamp).join('|');
}

const ARCHIVE_RETENTION_MS = 90 * 86400000;
const ARCHIVE_MAX_REQUESTS = 20000;

function normalizeArchivedEvent(record) {
  if (!record) return record;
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

function mergeUsageArchive(dataDir, parsedIds, liveEvents, now, { force = false, dirDeleted = false, removedEvents = [], archivePath, archiveStamp, memArchive } = {}) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');
  const path = archivePath || join(directory, 'usage-history-cache.json');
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
        typeof r.conversationId === 'string' && Array.isArray(r.retryErrors)).map(normalizeArchivedEvent);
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
  if (mustSyncWrite) {
    const serialized = JSON.stringify(records);
    if ((previous || records.length) && previous !== serialized) {
      bumpGen(archiveWriteGen, dataDir);
      archiveWritePending.delete(dataDir);
      const temp = join(directory, 'usage-history-' + randomUUID() + '.tmp');
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
        nextStamp = fileStamp(path);
        nextFlushAt = now;
      } catch { /* Live statistics remain available on read-only profiles. */ }
      finally { try { rmSync(temp, { force: true }); } catch {} }
    }
  } else if (records.length > 0 && now - nextFlushAt >= ARCHIVE_FLUSH_INTERVAL_MS) {
    nextFlushAt = now;
    scheduleUsageArchiveWriteAsync(dataDir, path, records, now);
  }

  archiveMemCache.set(dataDir, {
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
  const ttlMs = Number.isFinite(options?.maxAgeMs) && options.maxAgeMs >= 0 ? options.maxAgeMs : DASHBOARD_CACHE_TTL_MS;
  const dataDirs = resolveUsageDataDirs(appDataDir, options);
  const cacheKey = dataDirs.join('\0');
  if (!force && ttlMs > 0 && cache?.dir === cacheKey && Date.now() - cache.at < ttlMs) return cache.value;
  if (fileCacheKey !== cacheKey) {
    fileEventsCache.clear();
    loadedDiskDirs.clear();
    staleDiskCacheDirs.clear();
    diskDirtyDirs.clear();
    diskFlushAt.clear();
    archiveMemCache.clear();
    fileCacheKey = cacheKey;
  }
  const activeFiles = new Set();
  const unique = new Map();
  const archivedEvents = [];
  const parsedConversations = new Set();
  for (const dataDir of dataDirs) {
    const parsedIds = new Set();
    const liveEvents = [];
    const convDir = join(dataDir, 'conversations');
    loadDbEventsCache(dataDir, convDir);
    let files = [];
    try { files = readdirSync(convDir).filter(name => DB_FILE_NAME_RE.test(name)); } catch {}
    let dirChanged = false, dirParsedCount = 0;
    const dirActiveFiles = new Set();
    for (const file of files) {
      const databasePath = join(convDir, file);
      activeFiles.add(databasePath);
      dirActiveFiles.add(databasePath);
      const id = file.slice(0, -3);
      const stamp = dbStamp(databasePath);
      let cached = fileEventsCache.get(databasePath);
      if (force || !cached || cached.stamp !== stamp) {
        const db = readDatabase(dataDir, id, { force });
        if (!db) continue;
        cached = { stamp, events: requestEvents(db, id) };
        fileEventsCache.set(databasePath, cached);
        dirChanged = true;
        dirParsedCount++;
      }
      parsedIds.add(id);
      parsedConversations.add(id);
      for (const event of cached.events) {
        liveEvents.push(event);
        if (!unique.has(event.id)) unique.set(event.id, event);
      }
    }
    const dirPrefix = convDir.endsWith(sep) ? convDir : convDir + sep;
    let dirDeleted = false;
    const removedEvents = [];
    for (const cachedPath of fileEventsCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !dirActiveFiles.has(cachedPath)) {
        const dropped = fileEventsCache.get(cachedPath);
        if (dropped?.events?.length) removedEvents.push(...dropped.events);
        fileEventsCache.delete(cachedPath);
        dirChanged = true;
        dirDeleted = true;
      }
    }
    if (dirChanged) diskDirtyDirs.add(dataDir);
    const nowMs = Date.now();
    const archivePath = join(dataDir, 'plugin_data', 'agy-powertools', 'usage-history-cache.json');
    const archiveStamp = fileStamp(archivePath);
    const memArchive = archiveMemCache.get(dataDir);
    let dirArchived;
    if (!force && !dirChanged && memArchive && memArchive.stamp === archiveStamp && nowMs - memArchive.at < ARCHIVE_MEM_TTL_MS) {
      dirArchived = memArchive.events;
    } else {
      dirArchived = mergeUsageArchive(dataDir, parsedIds, liveEvents, nowMs, {
        force,
        dirDeleted,
        removedEvents,
        archivePath,
        archiveStamp,
        memArchive
      });
    }
    archivedEvents.push(...dirArchived);
    const dbCachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');
    const dbCacheExists = existsSync(dbCachePath);
    const mustSyncDbCache = force || files.length === 0 || !dbCacheExists || staleDiskCacheDirs.has(dataDir);
    if (diskDirtyDirs.has(dataDir) && (files.length > 0 || dbCacheExists) && ((dirChanged && force) || dirParsedCount >= 10 || files.length === 0 || !dbCacheExists || staleDiskCacheDirs.has(dataDir) || nowMs - (diskFlushAt.get(dataDir) || 0) >= DB_CACHE_FLUSH_INTERVAL_MS)) {
      if (mustSyncDbCache) {
        saveDbEventsCache(dataDir, convDir, files);
      } else {
        scheduleDbEventsCacheWriteAsync(dataDir, convDir, files);
      }
    }
  }
  for (const event of archivedEvents) {
    if (!parsedConversations.has(event.conversationId) && !unique.has(event.id)) unique.set(event.id, event);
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
  const errors=requests.flatMap(r=>[...(r.error?[r]:[]),...r.retryErrors.filter(error=>error&&String(error).trim()&&error!==r.error).map((error,index)=>({...r,id:`${r.id}:retry:${index}`,status:'error',error}))]);
  const value = { requests, totalRequests: requests.length, errors, totalErrors:errors.length, days:[...days.values()], updatedAtMs:Date.now() };
  cache = { dir: cacheKey, at: Date.now(), value }; return value;
}
