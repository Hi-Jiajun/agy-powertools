import { lstat, open } from 'node:fs/promises';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contextGenerations, contextSnapshot, modelContexts, priorContextCapacity, shortModelName } from './context.mjs';
import { readDatabase } from './database.mjs';
import { requestEvents } from './analytics.mjs';
import { classifyModelRouting, isBufferedTailFlush, modelIdentity, robustPeakTps, summarizeResponseModels, summarizeTtftValues } from './dashboard.mjs';
import { readProgress, readProgressSnapshot, resolveTurnExecution } from './progress.mjs';

export const getAppDataDir = () => process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
export const isValidConversationId = validId;
const transcriptLogsDir = (id, dir) => join(dir, 'brain', id, '.system_generated', 'logs');
const transcriptPath = (id, dir = getAppDataDir()) => join(transcriptLogsDir(id, dir), 'transcript.jsonl');
const fullTranscriptPath = (id, dir = getAppDataDir()) => join(transcriptLogsDir(id, dir), 'transcript_full.jsonl');

export function resolveConversationTranscriptPath(id, dir = getAppDataDir()) {
  if (!validId(id)) {
    throw Object.assign(new Error('无效的会话 ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  for (const candidate of [transcriptPath(id, dir), fullTranscriptPath(id, dir)]) {
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return transcriptLogsDir(id, dir);
}
const INTENT_TAIL_BYTES = 256 * 1024;

async function readIntentTail(path) {
  const directories = [];
  for (let dir = dirname(resolve(path)); dir !== dirname(dir); dir = dirname(dir)) directories.unshift(dir);
  const parents = [];
  for (const dir of directories) {
    const stat = await lstat(dir, { bigint: true });
    if (!stat.isDirectory()) return [];
    parents.push(stat);
  }
  const observed = await lstat(path, { bigint: true });
  if (!observed.isFile()) return [];
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
    if (!stat.isFile() || !same(stat, observed) || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return [];
    for (let i = 0; i < directories.length; i++) {
      const current = await lstat(directories[i], { bigint: true });
      if (!current.isDirectory() || !same(current, parents[i])) return [];
    }
    const size = Number(stat.size);
    const start = Math.max(0, size - INTENT_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (start) lines.shift();
    const turns = [];
    let turn;
    for (const line of lines) {
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      if (!Number.isInteger(step?.step_index) || step.step_index < 0) continue;
      const text = typeof step.content === 'string' ? step.content.trim() : '';
      if (step.type === 'USER_INPUT' && !/^Error: The stream was interrupted/i.test(text)) {
        const user = (text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text).trim();
        turn = { user, assistant: '', stepIndex: step.step_index };
        turns.push(turn);
      } else if (turn && step.type === 'PLANNER_RESPONSE' && text) {
        turn.assistant = turn.assistant ? `${turn.assistant}\n${text}` : text;
      }
    }
    return turns.filter(turn => turn.user || turn.assistant).slice(-2);
  } finally {
    await file.close();
  }
}

export async function resolveIntentTurns(conversationId, domTurns, appDataDir = getAppDataDir()) {
  if (!validId(conversationId)) return domTurns;
  const dom = domTurns.at(-1);
  const paths = [transcriptPath(conversationId, appDataDir), fullTranscriptPath(conversationId, appDataDir)];
  const tails = await Promise.all(paths.map(path => readIntentTail(path).catch(() => [])));
  tails.sort((a, b) => (b.at(-1)?.stepIndex ?? -1) - (a.at(-1)?.stepIndex ?? -1));
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  for (const turns of tails) {
    const latest = turns.at(-1);
    if (!latest) continue;
    if (!dom) return turns;
    const domIndex = Number.isInteger(dom.stepIndex) ? dom.stepIndex : null;
    if (domIndex !== null && latest.stepIndex < domIndex) continue;
    if (domIndex !== null && latest.stepIndex > domIndex) return turns;
    const sameUser = (a, b) => normalize(a.user) && normalize(b.user).startsWith(normalize(a.user));
    if (domIndex === null && turns.slice(0, -1).some(turn => sameUser(dom, turn)) && !sameUser(dom, latest)) return turns;
    const assistant = normalize(dom.assistant);
    if (latest.assistant && (domIndex === latest.stepIndex || sameUser(dom, latest)) &&
        (!assistant || (normalize(latest.assistant).startsWith(assistant) || normalize(latest.assistant).endsWith(assistant)))) return turns;
  }
  return domTurns;
}

const JSONL_CACHE_MAX_ENTRIES = 16;
const JSONL_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const JSONL_FINGERPRINT_BYTES = 256;
const TITLE_HEAD_CHUNK_BYTES = 64 * 1024;
const jsonlCache = new Map();
let jsonlCacheBytes = 0;

function dropJsonlCache(path) {
  const entry = jsonlCache.get(path);
  if (!entry) return;
  jsonlCacheBytes -= entry.size;
  jsonlCache.delete(path);
}

function cacheJsonl(path, entry) {
  dropJsonlCache(path);
  if (entry.size > JSONL_CACHE_MAX_BYTES) return;
  jsonlCache.set(path, entry);
  jsonlCacheBytes += entry.size;
  while (jsonlCache.size > JSONL_CACHE_MAX_ENTRIES || jsonlCacheBytes > JSONL_CACHE_MAX_BYTES) {
    dropJsonlCache(jsonlCache.keys().next().value);
  }
}

function sameJsonlFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameJsonlVersion(a, b) {
  return sameJsonlFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readBytes(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const count = readSync(fd, buf, total, length - total, offset + total);
    if (count === 0) break;
    total += count;
  }
  return buf.subarray(0, total);
}

function parseJsonlChunk(buf, start, records) {
  const lastNewline = buf.lastIndexOf(0x0a);
  for (const line of buf.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
    if (line) {
      try { records.push(JSON.parse(line)); } catch {}
    }
  }
  const stableCount = records.length;
  // A valid unterminated line is visible now, but reparsed on the next append.
  const tail = buf.subarray(lastNewline + 1).toString('utf8');
  if (tail) {
    try { records.push(JSON.parse(tail)); } catch {}
  }
  return { stableOffset: start + lastNewline + 1, stableCount };
}

function jsonlFingerprint(read, offset) {
  const length = Math.min(offset, JSONL_FINGERPRINT_BYTES);
  return [read(0, length).toString('hex'), read(offset - length, length).toString('hex')].join(':');
}

function readJsonl(fd, path, stat) {
  if (!stat.isFile()) return [];
  const size = Number(stat.size);
  const cached = jsonlCache.get(path);
  if (cached && sameJsonlVersion(cached.stat, stat)) {
    cacheJsonl(path, cached);
    return cached.records.slice();
  }

  const read = (offset, length) => readBytes(fd, offset, length);
  if (cached && size <= JSONL_CACHE_MAX_BYTES && size > cached.size && cached.stableOffset > 0
    && sameJsonlFile(cached.stat, stat) && jsonlFingerprint(read, cached.stableOffset) === cached.fingerprint) {
    const deltaLen = size - cached.stableOffset;
    const deltaBuf = read(cached.stableOffset, deltaLen);
    if (deltaBuf.length === deltaLen) {
      const fingerprint = jsonlFingerprint(read, cached.stableOffset + deltaBuf.lastIndexOf(0x0a) + 1);
      if (sameJsonlVersion(stat, fstatSync(fd, { bigint: true }))) {
        const records = cached.records;
        records.length = cached.stableCount;
        const stable = parseJsonlChunk(deltaBuf, cached.stableOffset, records);
        cacheJsonl(path, { stat, size, ...stable, fingerprint, records });
        return records.slice();
      }
    }
  }

  dropJsonlCache(path);
  const beforeRead = fstatSync(fd, { bigint: true });
  const raw = readFileSync(fd);
  const records = [];
  const stable = parseJsonlChunk(raw, 0, records);
  if (raw.length <= JSONL_CACHE_MAX_BYTES && BigInt(raw.length) === beforeRead.size
    && sameJsonlVersion(beforeRead, fstatSync(fd, { bigint: true }))) {
    const fingerprint = jsonlFingerprint((offset, length) => raw.subarray(offset, offset + length), stable.stableOffset);
    cacheJsonl(path, { stat: beforeRead, size: raw.length, ...stable, fingerprint, records });
    return records.slice();
  }
  return records;
}

function readLines(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    return readJsonl(fd, path, fstatSync(fd, { bigint: true }));
  } catch {
    dropJsonlCache(path);
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readFirstUserInput(path) {
  const isUserInput = step => step?.type === 'USER_INPUT';
  let fd;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    const cached = jsonlCache.get(path);
    if (cached && sameJsonlVersion(cached.stat, stat)) return cached.records.find(isUserInput);
    const head = readBytes(fd, 0, Math.min(Number(stat.size), TITLE_HEAD_CHUNK_BYTES));
    const hasWholeFile = BigInt(head.length) === stat.size;
    const complete = hasWholeFile ? head : head.subarray(0, head.lastIndexOf(0x0a) + 1);
    for (const line of complete.toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const step = JSON.parse(line);
        if (isUserInput(step)) return step;
      } catch {}
    }
    return hasWholeFile ? null : readJsonl(fd, path, stat).find(isUserInput);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const cleanPrompt = content => {
  const raw = typeof content === 'string' ? content : '';
  return raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1]?.trim() || raw.trim() || '会话';
};
const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const number = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const elapsed = (start, end) => Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
const titleCache = new Map();

export function listRecentConversations({ appDataDir } = {}) {
  const dir = appDataDir || getAppDataDir();
  const brain = join(dir, 'brain');
  if (!existsSync(brain)) return [];
  return readdirSync(brain, { withFileTypes: true }).filter(d => d.isDirectory() && validId(d.name)).flatMap(d => {
    try { return [{ conversationId: d.name, updatedAtMs: statSync(transcriptPath(d.name, dir)).mtimeMs }]; }
    catch { return []; }
  }).sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 12).map(s => {
    const cacheKey = `${dir}\0${s.conversationId}`;
    let cached = titleCache.get(cacheKey);
    if (cached?.mtime !== s.updatedAtMs) {
      const first = readFirstUserInput(transcriptPath(s.conversationId, dir));
      cached = { mtime: s.updatedAtMs, title: cleanPrompt(first?.content).split('\n')[0].slice(0, 60) };
      titleCache.set(cacheKey, cached);
      if (titleCache.size > 24) titleCache.delete(titleCache.keys().next().value);
    }
    return { ...s, title: cached.title, updatedAtIso: iso(s.updatedAtMs) };
  });
}

export function resolveConversationId(requestedId, { appDataDir } = {}) {
  const dir = appDataDir || getAppDataDir();
  if (requestedId) return validId(requestedId) && existsSync(transcriptPath(requestedId, dir)) ? requestedId : '';
  const envId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (validId(envId) && existsSync(transcriptPath(envId, dir))) return envId;
  return listRecentConversations({ appDataDir: dir })[0]?.conversationId || '';
}

function classify(call) {
  const name = call?.name || 'tool';
  const args = Object.fromEntries(Object.entries(call?.args || {}).map(([key, value]) => {
    if (typeof value === 'string' && value.startsWith('"')) { try { value = JSON.parse(value); } catch {} }
    return [key, value];
  }));
  const path = args.Path || args.AbsolutePath || args.DirectoryPath || args.TargetFile || '';
  const file = basename(String(path).replace(/\\/g, '/'));
  let groupKey = 'other', groupLabel = '工具调用', itemLabel = name;
  if (/run_command|command_status/.test(name)) { groupKey = 'commands'; groupLabel = '命令'; itemLabel = args.toolSummary || args.CommandLine || name; }
  else if (/read_file|view_file|list_dir/.test(name)) { groupKey = 'reads'; groupLabel = '文件读取'; itemLabel = file || name; }
  else if (/write_file|edit_file|replace_file/.test(name)) { groupKey = 'edits'; groupLabel = '文件修改'; itemLabel = file || name; }
  else if (/search|find_by_name/.test(name)) { groupKey = 'searches'; groupLabel = '搜索'; itemLabel = args.query || args.Query || args.Pattern || name; }
  return { groupKey, groupLabel, itemLabel: String(itemLabel), detailTitle: args.CommandLine || path || JSON.stringify(args), toolName: name };
}

function countSessionErrors(requests, generations, errors, generationOwners, ownerOf) {
  const failedRequests = requests.filter(r => r.error);
  if (!failedRequests.length || !errors.length) return failedRequests.length + errors.length;

  const failedSteps = new Set(failedRequests.map(r => r.stepIndex).filter(Number.isInteger));
  const unindexedFailures = [];
  const executionTurns = new Map();
  for (const g of generations) {
    const turn = generationOwners.get(g);
    if (g.executionId && turn != null) {
      if (!executionTurns.has(g.executionId)) executionTurns.set(g.executionId, new Set());
      executionTurns.get(g.executionId).add(ownerOf(turn));
    }
    if (!g.error) continue;
    const indices = g.stepIndices.filter(Number.isInteger);
    if (indices.length) {
      for (const index of indices) failedSteps.add(index);
    } else {
      unindexedFailures.push(g);
    }
  }
  const remaining = errors.filter(e => !failedSteps.has(e.stepIndex));
  if (!unindexedFailures.length) return failedRequests.length + remaining.length;

  const normalize = text => text.trim().toLowerCase().replace(/^error:\s*/, '').replace(/\s+/g, ' ');
  const byMessage = new Map();
  for (const error of remaining) {
    const message = normalize(error.message);
    if (!message) continue;
    if (!byMessage.has(message)) byMessage.set(message, []);
    byMessage.get(message).push({ turn: ownerOf(error.stepIndex), matched: false });
  }
  let duplicates = 0;
  // A step-less generation has no request timestamp. Prefer turn evidence from its execution.
  // Without that evidence, match only if the message points to a single turn.
  const pending = [];
  for (const g of unindexedFailures) {
    const matches = byMessage.get(normalize(g.error));
    if (!matches?.length) continue;
    const owners = executionTurns.get(g.executionId);
    if (owners?.size === 1) {
      const match = matches.find(candidate => !candidate.matched && owners.has(candidate.turn));
      if (match) {
        match.matched = true;
        duplicates++;
      }
    } else if (matches.every(candidate => candidate.turn === matches[0].turn)) {
      pending.push(matches);
    }
  }
  for (const matches of pending) {
    const match = matches.find(candidate => !candidate.matched);
    if (match) {
      match.matched = true;
      duplicates++;
    }
  }
  return failedRequests.length + remaining.length - duplicates;
}

const FULL_TRANSCRIPT_MAX_BYTES = 64 * 1024 * 1024;

function extractStepThinking(step) {
  if (!step || typeof step !== 'object') return '';
  const parts = [];
  for (const field of [step.thinking, step.thought, step.thoughts]) {
    if (typeof field === 'string' && field.trim()) parts.push(field.trim());
    else if (Array.isArray(field)) {
      for (const item of field) {
        if (typeof item === 'string' && item.trim()) parts.push(item.trim());
        else if (typeof item?.text === 'string' && item.text.trim()) parts.push(item.text.trim());
      }
    }
  }
  return parts.join('\n\n');
}

function hydrateTruncatedSteps(steps, fullPath, readFullTranscript) {
  if (!Array.isArray(steps) || !steps.length) return steps;
  const needed = new Set();
  for (const step of steps) {
    if (!step || (step.type !== 'USER_INPUT' && step.type !== 'PLANNER_RESPONSE')) continue;
    if (Array.isArray(step.truncated_fields) && step.truncated_fields.some(f => f === 'content' || f === 'thinking' || f === 'thought' || f === 'thoughts')) {
      if (Number.isInteger(step.step_index)) needed.add(step.step_index);
    }
  }
  if (!needed.size) return steps;
  try {
    let raw;
    if (readFullTranscript) {
      raw = readFullTranscript();
    } else {
      if (!existsSync(fullPath)) return steps;
      const st = statSync(fullPath);
      if (!st.isFile() || st.size <= 0 || st.size > FULL_TRANSCRIPT_MAX_BYTES) return steps;
      raw = readFileSync(fullPath, 'utf8');
    }
    const byIndex = new Map();
    for (const line of raw.split('\n')) {
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (Number.isInteger(rec?.step_index) && needed.has(rec.step_index)) {
        byIndex.set(rec.step_index, rec);
        if (byIndex.size >= needed.size) break;
      }
    }
    if (!byIndex.size) return steps;
    return steps.map(step => {
      const full = Number.isInteger(step?.step_index) ? byIndex.get(step.step_index) : null;
      if (!full) return step;
      return {
        ...step,
        ...(typeof full.content === 'string' ? { content: full.content } : {}),
        ...(full.thinking !== undefined ? { thinking: full.thinking } : {}),
        ...(full.thought !== undefined ? { thought: full.thought } : {}),
        ...(full.thoughts !== undefined ? { thoughts: full.thoughts } : {})
      };
    });
  } catch {
    return steps;
  }
}

export function parseSessionData(requestedId, { execution = null, ...options } = {}) {
  return sessionFileSnapshot(requestedId, options)(execution);
}

export function sessionFileSnapshot(requestedId, { includeSessions = true, strict = false, includeTranscriptContent = false, appDataDir } = {}) {
  const dir = appDataDir || getAppDataDir();
  const conversationId = strict && !requestedId ? '' : resolveConversationId(requestedId, { appDataDir: dir });
  return buildSessionSnapshot(conversationId, { dir, includeSessions, includeTranscriptContent });
}

function buildSessionSnapshot(conversationId, { dir, includeSessions, includeTranscriptContent, transcriptSteps }) {
  const sessions = includeSessions ? listRecentConversations({ appDataDir: dir }) : [];
  const rawSteps = transcriptSteps ?? (conversationId ? readLines(transcriptPath(conversationId, dir)) : []);
  const steps = transcriptSteps === undefined && includeTranscriptContent && conversationId
    ? hydrateTruncatedSteps(rawSteps, fullTranscriptPath(conversationId, dir))
    : rawSteps;
  const database = conversationId ? readDatabase(dir, conversationId) : null;
  const generations = database?.generations || [];
  const hookEvents = conversationId ? ['telemetry.jsonl', 'powertools-telemetry.jsonl'].flatMap(name => readLines(join(dir, 'brain', conversationId, '.system_generated', 'logs', name))) : [];
  const turns = [];
  let turn, modelName = '';
  let latestInput = 0, latestCache = 0, latestOutput = 0;
  let totalInput = 0, totalCache = 0, totalOutput = 0, orphanToolCount = 0;
  let modelTimeMs = 0, timedOutputTokens = 0, generationTimeMs = 0;
  let ttfts = [];
  const toolIntervals = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const timing = database?.times.get(step.step_index);
    const createdMs = timing?.createdMs ?? (step.created_at ? Date.parse(step.created_at) : null);
    const completedMs = timing?.completedMs ?? timing?.finishedMs ?? null;
    if (step.type === 'USER_INPUT') {
      if (/^Error: The stream was interrupted/i.test(step.content || '')) continue;
      const selected = (step.content || '').match(/changed setting `Model Selection` from .*? to ([^\n]+?)\./);
      if (selected) modelName = selected[1].trim();
      const prompt = cleanPrompt(step.content);
      turn = {
        turnNumber: turns.length + 1, stepIndexStart: step.step_index, stepIndexEnd: step.step_index,
        prompt, promptTitle: prompt.split('\n')[0].slice(0, 90),
        startedAtMs: createdMs, startedAtIso: iso(createdMs), completedAtMs: null, completedAtIso: null,
        durationMs: null, workedDurationMs: null, inputTokens: 0, cacheReadTokens: 0,
        outputTokens: 0, contextTokens: 0, stepCount: 0, toolCalls: [], toolGroups: [],
        assistantPreview: '', status: 'running', _selectedModel: modelName,
        ...(includeTranscriptContent ? { assistantMessages: [], thinkingBlocks: [], errorMessages: [] } : {})
      };
      turns.push(turn);
      continue;
    }
    if (turn) {
      turn.stepCount++;
      turn.stepIndexEnd = step.step_index;
      if (['PLANNER_RESPONSE', 'GENERIC', 'ERROR_MESSAGE'].includes(step.type) && Number.isFinite(completedMs) && completedMs > (turn.completedAtMs || 0)) turn.completedAtMs = completedMs;
    }
    if (step.type === 'PLANNER_RESPONSE') {
      if (turn) {
        turn.status = 'running';
        if (step.model) turn._stepModel = step.model;
      }
      const input = number(step.input_tokens), cached = number(step.cache_read_tokens), output = number(step.output_tokens);
      totalInput += input; totalCache += cached; totalOutput += output;
      if (turn) {
        turn.inputTokens += input; turn.cacheReadTokens += cached; turn.outputTokens += output;
      }
      if (input + cached + output) {
        latestInput = input; latestCache = cached; latestOutput = output;
        if (turn) turn.contextTokens = input + cached;
      }
      if (turn && step.content) turn.assistantPreview = step.content.slice(0, 240);
      if (turn && includeTranscriptContent) {
        if (typeof step.content === 'string' && step.content.trim()) turn.assistantMessages.push(step.content.trim());
        const stepThinking = extractStepThinking(step);
        if (stepThinking) turn.thinkingBlocks.push(stepThinking);
      }
      const duration = elapsed(createdMs, timing?.finishedMs ?? timing?.completedMs);
      const ttft = elapsed(createdMs, timing?.viewableMs);
      if (output > 0) {
        modelTimeMs += duration ?? 0;
        const streamMs = elapsed(timing?.viewableMs, timing?.finishedMs);
        if (streamMs > 0) {
          timedOutputTokens += output;
          generationTimeMs += streamMs;
          if (ttft !== null) ttfts.push(ttft);
        }
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      for (let c = 0; c < calls.length; c++) {
        const result = steps[i + 1 + c];
        const content = result?.type === 'GENERIC' ? result.content || '' : '';
        const resultTiming = database?.times.get(result?.step_index);
        const matchTime = label => { const m = content.match(new RegExp(`${label}:\\s*([^\\r\\n]+)`)); return m ? Date.parse(m[1]) : null; };
        const start = resultTiming?.startedMs ?? matchTime('Created At');
        const end = resultTiming?.completedMs ?? matchTime('Completed At');
        const durationMs = elapsed(start, end);
        if (durationMs !== null) toolIntervals.push([start, end]);
        if (turn) {
          if (Number.isFinite(end) && end > (turn.completedAtMs || 0)) turn.completedAtMs = end;
          let toolStatus;
          if (includeTranscriptContent) {
            const rawStatus = String(result?.status || '').trim().toLowerCase();
            if (result?.type === 'ERROR_MESSAGE' || rawStatus === 'error' || rawStatus === 'failed' || /Command exited with code [1-9]/i.test(content)) {
              toolStatus = 'error';
            } else if (result?.type === 'GENERIC' || Number.isFinite(end)) {
              toolStatus = 'ok';
            } else if (Number.isFinite(start)) {
              toolStatus = 'running';
            } else {
              toolStatus = 'recorded';
            }
          }
          turn.toolCalls.push({
            id: `step-${step.step_index}-tool-${c}`, stepIndex: step.step_index, ...classify(calls[c]),
            startedAtIso: iso(start), completedAtIso: iso(end), durationMs,
            outputPreview: content.replace(/^(Created At|Completed At):[^\r\n]*[\r\n]+/gm, '').slice(0, 1600),
            ...(includeTranscriptContent ? { status: toolStatus } : {})
          });
        } else {
          orphanToolCount++;
        }
      }
      if (turn && !calls.length && step.content) turn.status = 'complete';
    }
    if (turn && step.type === 'ERROR_MESSAGE') {
      turn.status = 'error';
      if (includeTranscriptContent && typeof step.content === 'string' && step.content.trim()) {
        turn.errorMessages.push(step.content.trim());
      }
    }
  }
  // Resolve request ownership against the transcript's ordered, disjoint turn ranges.
  const generationsByTurn = new Map();
  const generationOwners = new Map();
  function ownerOf(index) {
    if (!Number.isInteger(index)) return -1;
    let lo = 0, hi = turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (turns[mid].stepIndexEnd < index) lo = mid + 1;
      else hi = mid;
    }
    return turns[lo]?.stepIndexStart <= index ? lo : -1;
  }
  for (const generation of generations) {
    let owner = -1;
    for (const index of generation.stepIndices || []) {
      const candidate = ownerOf(index);
      if (candidate >= 0 && (owner < 0 || candidate < owner)) owner = candidate;
    }
    if (owner < 0) continue;
    const turn = turns[owner];
    generationOwners.set(generation, turn.stepIndexStart);
    if (!generationsByTurn.has(turn)) generationsByTurn.set(turn, []);
    generationsByTurn.get(turn).push(generation);
  }
  const checkpointsByTurn = new Map();
  for (const cp of database?.checkpointRequests || []) {
    const owner = ownerOf(cp.stepIndex);
    const t = turns[owner];
    if (!t || generationsByTurn.has(t) || t.inputTokens || t.cacheReadTokens || t.outputTokens || t.assistantPreview || t.toolCalls.length) continue;
    if (!checkpointsByTurn.has(t)) checkpointsByTurn.set(t, []);
    checkpointsByTurn.get(t).push(cp);
  }
  const generationSpeeds = new Map();
  const requests = requestEvents(database, conversationId, generationOwners, generationSpeeds);
  const checkpointModels = new Map();
  let precedingModel = '';
  for (const t of turns) {
    const turnGens = generationsByTurn.get(t) || [];
    const checkpoints = checkpointsByTurn.get(t) || [];
    const compact = checkpoints.length > 0;
    const usage = compact ? checkpoints : turnGens;
    const fallback = t._selectedModel || precedingModel;
    const rawModels = usage.map(g => {
      if (compact && !g.modelName && fallback) checkpointModels.set(g.stepIndex, fallback);
      return g.modelName || (compact ? fallback : '');
    }).filter(Boolean);
    const models = [];
    const shortModels = [];
    const seenShorts = new Set();
    for (const m of rawModels) {
      if (!models.includes(m)) models.push(m);
      const sm = shortModelName(m);
      if (sm && !seenShorts.has(sm)) {
        seenShorts.add(sm);
        shortModels.push(sm);
      }
    }
    const fallbackModel = compact ? fallback : t._stepModel || modelName || '';
    t.modelName = rawModels.at(-1) || fallbackModel;
    t.models = models.length ? models : (t.modelName ? [t.modelName] : []);
    t.shortModel = shortModels.length ? shortModels.join(' → ') : (t.modelName ? shortModelName(t.modelName) : '');
    const turnRouting = compact ? { latest: '', models: [], variantSwitched: false } : summarizeResponseModels(turnGens);
    const lastTurnGenWithResp = compact ? null : [...turnGens].reverse().find(g => g.responseModel);
    const turnClass = turnRouting.latest
      ? classifyModelRouting({ model: lastTurnGenWithResp?.modelName || t.modelName, responseModel: turnRouting.latest, modelEnum: lastTurnGenWithResp?.modelEnum })
      : { kind: 'unknown', badge: '' };
    t.latestResponseModel = turnRouting.latest;
    t.responseModels = turnRouting.models;
    t.variantSwitched = turnRouting.variantSwitched;
    t.routingKind = turnClass.kind;
    t.routingBadge = turnClass.badge;
    // Database generation evidence is resolved against the checkpoint step, not the generation's turn owner.
    precedingModel = t._stepModel || precedingModel;

    let genInput = 0, genCache = 0, genOutput = 0, genThinking = 0;
    for (const g of usage) {
      genInput += number(g.inputTokens);
      genCache += number(g.cacheReadTokens);
      genOutput += number(g.outputTokens);
      genThinking += number(g.thinkingTokens);
    }
    if (!compact && (!turnGens.length || (genInput + genCache + genOutput === 0 && (t.inputTokens + t.cacheReadTokens + t.outputTokens > 0)))) {
      genInput = t.inputTokens;
      genCache = t.cacheReadTokens;
      genOutput = t.outputTokens;
      genThinking = 0;
    }
    t.inputTokens = genInput;
    t.newInputTokens = genInput;
    t.cacheReadTokens = genCache;
    t.totalInputTokens = genInput + genCache;
    t.outputTokens = genOutput;
    t.thinkingTokens = genThinking;
    t.cacheHitPercent = t.totalInputTokens > 0 ? Number((genCache / t.totalInputTokens * 100).toFixed(1)) : null;
    t.requestCount = turnGens.length;

    let sumOut = 0, sumDur = 0;
    for (const g of turnGens) {
      if (!(g.outputTokens > 0)) continue;
      const dur = generationSpeeds.get(g)?.tpsDurationMs;
      if (dur != null && dur > 0) {
        sumOut += g.outputTokens;
        sumDur += dur;
      }
    }
    t.tps = sumDur > 0 ? Number((sumOut * 1000 / sumDur).toFixed(1)) : null;
    if (compact) {
      t.isCompactionTurn = true;
      t.compactionCount = checkpoints.length;
      const durations = checkpoints.map(cp => cp.durationMs).filter(Number.isFinite);
      t.compactionDurationMs = durations.length ? durations.reduce((sum, ms) => sum + ms, 0) : null;
      for (const cp of checkpoints) {
        const timing = database.times.get(cp.stepIndex);
        const end = timing?.completedMs ?? timing?.finishedMs;
        if (Number.isFinite(end) && end > (t.completedAtMs ?? -Infinity)) t.completedAtMs = end;
      }
      if (t.status === 'running' && t.completedAtMs != null) t.status = 'complete';
    }
    delete t._stepModel;
    delete t._selectedModel;
  }
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (i < turns.length - 1 && t.status === 'running') t.status = 'stopped';
    t.completedAtIso = iso(t.completedAtMs);
    t.workedDurationMs = elapsed(t.startedAtMs, t.completedAtMs);
    t.durationMs = t.compactionDurationMs ?? t.workedDurationMs;
    const groups = new Map();
    for (const call of t.toolCalls) {
      if (!groups.has(call.groupKey)) groups.set(call.groupKey, { groupKey: call.groupKey, groupLabel: call.groupLabel, items: [] });
      groups.get(call.groupKey).items.push(call);
    }
    t.toolGroups = [...groups.values()];
  }
  let toolTimeMs = 0, interval = null;
  for (const next of toolIntervals.sort((a, b) => a[0] - b[0])) {
    if (!interval || next[0] > interval[1]) { if (interval) toolTimeMs += interval[1] - interval[0]; interval = [...next]; }
    else interval[1] = Math.max(interval[1], next[1]);
  }
  if (interval) toolTimeMs += interval[1] - interval[0];
  const latestGen = contextGenerations(generations).at(-1);
  if (latestGen?.modelName) modelName = latestGen.modelName;
  const timedGenerations = generations.filter(g => Number.isFinite(g.ttftMs) || Number.isFinite(g.streamingMs) || generationSpeeds.get(g)?.stepDurationMs);
  const bufferedTtfts = [];
  if (timedGenerations.length) {
    modelTimeMs = generationTimeMs = timedOutputTokens = 0;
    ttfts.length = 0;
    for (const g of timedGenerations) {
      const speed = generationSpeeds.get(g);
      const durationMs = speed?.stepDurationMs ?? (number(g.ttftMs) + number(g.streamingMs));
      modelTimeMs += durationMs;
      const decodeMs = speed?.stepDurationMs ? speed.tpsDurationMs : g.streamingMs;
      if (!(g.outputTokens > 0 && decodeMs > 0)) continue;
      generationTimeMs += decodeMs;
      timedOutputTokens += g.outputTokens;
      const ttft = speed?.ttftMs ?? g.ttftMs;
      if (!(ttft > 0)) continue;
      const pool = isBufferedTailFlush(g.outputTokens, speed?.streamingMs ?? g.streamingMs, durationMs) ? bufferedTtfts : ttfts;
      pool.push(ttft);
    }
  }
  for (const cp of database?.checkpointRequests || []) {
    modelTimeMs += number(cp.durationMs);
  }
  const context = contextSnapshot(latestGen, latestInput + latestCache, database?.latestCheckpoint || null, priorContextCapacity(latestGen, generations));
  const multiModel = modelContexts(database?.generations || [], database?.checkpointSteps || [], context);
  for (const request of requests) {
    if (!request.model && (request.kind === 'checkpoint' || request.kind === 'compaction')) {
      request.model = checkpointModels.get(request.stepIndex) || '';
    }
  }
  let requestInput = 0, requestCache = 0, requestOutput = 0;
  for (const r of requests) {
    requestInput += number(r.inputTokens);
    requestCache += number(r.cacheReadTokens);
    requestOutput += number(r.outputTokens);
  }
  if (requestInput + requestCache + requestOutput > 0) {
    totalInput = requestInput;
    totalCache = requestCache;
    totalOutput = requestOutput;
  }
  const totalInputAndCache = totalInput + totalCache;
  const errors = steps.filter(s => s.type === 'ERROR_MESSAGE').map(s => ({ id: `step-${s.step_index}`, timestampMs: database?.times.get(s.step_index)?.createdMs ?? Date.parse(s.created_at), message: s.content || '', stepIndex: s.step_index }));
  const isAuxRequest = r => r?.kind === 'compaction' || r?.role === 'compaction' || r?.kind === 'checkpoint' || r?.role === 'checkpoint';
  const decodeRequests = requests.filter(r => !isAuxRequest(r));
  const speeds = decodeRequests.filter(r => r.outputTokens > 0 && Number.isFinite(r.tps) && r.tps > 0).map(r => r.tps);
  const requestsByModel = new Map();
  for (const r of decodeRequests) {
    const id = modelIdentity(r.model).id || '__unknown__';
    if (!requestsByModel.has(id)) requestsByModel.set(id, []);
    requestsByModel.get(id).push(r);
  }
  let peakTps = null;
  for (const group of requestsByModel.values()) {
    const groupPeak = robustPeakTps(group);
    if (groupPeak != null && (peakTps == null || groupPeak > peakTps)) peakTps = groupPeak;
  }
  const sessionRouting = summarizeResponseModels(decodeRequests);
  const lastDecodedWithResp = [...decodeRequests].reverse().find(r => r.responseModel);
  const sessionRoutingClass = sessionRouting.latest
    ? classifyModelRouting({ model: lastDecodedWithResp?.model || modelName, responseModel: sessionRouting.latest, modelEnum: lastDecodedWithResp?.modelEnum })
    : { kind: 'unknown', badge: '' };
  const snapshot = {
    conversationId, sessions, modelName: modelName || '未知模型',
    latestResponseModel: sessionRouting.latest,
    responseModels: sessionRouting.models,
    responseModelCounts: sessionRouting.counts,
    variantSwitched: sessionRouting.variantSwitched,
    routingKind: sessionRoutingClass.kind,
    routingBadge: sessionRoutingClass.badge,
    workspace: database?.workspace || null, workspaceDetails: database?.workspaceDetails || null, hookEventsCount: hookEvents.length,
    contextWindow: {
      ...context,
      ...multiModel,
      inputTokens: latestGen?.inputTokens ?? latestInput,
      cacheReadTokens: latestGen?.cacheReadTokens ?? latestCache,
      outputTokens: latestGen?.outputTokens ?? latestOutput
    },
    telemetry: {
      turnCount: turns.length, stepCount: steps.length,
      modelTimeMs: modelTimeMs || null, toolTimeMs: toolIntervals.length ? toolTimeMs : null,
      ...summarizeTtftValues(ttfts, bufferedTtfts),
      tps: generationTimeMs > 0 ? Number((timedOutputTokens * 1000 / generationTimeMs).toFixed(1)) : null,
      peakTps,
      latestTps: speeds.at(-1) ?? null, requestCount: requests.length,
      errorCount: countSessionErrors(requests, generations, errors, generationOwners, ownerOf),
      thinkingTokens: requests.reduce((n, r) => n + r.thinkingTokens, 0),
      toolCount: turns.reduce((n, t) => n + t.toolCalls.length, 0) + orphanToolCount,
      timedOutputTokens, generationTimeMs: generationTimeMs || null,
      totalTokens: totalInputAndCache + totalOutput, inputTokens: totalInput,
      cacheReadTokens: totalCache, outputTokens: totalOutput,
      cacheHitPercent: totalInputAndCache > 0 ? Number((totalCache / totalInputAndCache * 100).toFixed(1)) : null
    }, turns, requests, errors
  };
  const progressSnapshot = readProgressSnapshot(dir, conversationId, steps, database);
  return execution => {
    const original = turns.at(-1);
    const latest = resolveTurnExecution(original, execution, conversationId, steps);
    let resolvedTurns = turns;
    if (latest !== original) {
      latest.completedAtIso = iso(latest.completedAtMs);
      latest.workedDurationMs = elapsed(latest.startedAtMs, latest.completedAtMs);
      latest.durationMs = latest.compactionDurationMs ?? latest.workedDurationMs;
      resolvedTurns = [...turns.slice(0, -1), latest];
    }
    return { ...snapshot, turns: resolvedTurns,
      progress: readProgress(dir, conversationId, resolvedTurns, steps, Date.now(), database, execution, progressSnapshot) };
  };
}

export function exportTranscript(conversationId, targetTurnNumber, { appDataDir } = {}) {
  const dir = appDataDir || getAppDataDir();
  if (!validId(conversationId) || !existsSync(transcriptPath(conversationId, dir))) throw new Error('找不到源会话');
  const data = parseSessionData(conversationId, { includeSessions: false, appDataDir: dir });
  const turnNumber = targetTurnNumber ?? data.turns.length;
  if (!Number.isInteger(turnNumber) || turnNumber < 1 || turnNumber > data.turns.length) throw new Error('轮次不存在');
  const next = data.turns[turnNumber];
  const steps = readLines(transcriptPath(conversationId, dir)).filter(s => !next || s.step_index < next.stepIndexStart);
  const lines = ['# 会话上下文', `源会话: ${conversationId}`, `截至轮次: ${turnNumber}`, ''];
  for (const step of steps) {
    if (step.type === 'USER_INPUT') lines.push('## 用户', cleanPrompt(step.content), '');
    else if (step.type === 'PLANNER_RESPONSE') {
      if (step.content) lines.push('## 助手', step.content, '');
      if (step.tool_calls?.length) lines.push('## 工具调用', JSON.stringify(step.tool_calls, null, 2), '');
    } else if (step.type === 'GENERIC' || step.type === 'ERROR_MESSAGE') lines.push(`## ${step.type === 'GENERIC' ? '工具结果' : '错误'}`, step.content || '', '');
  }
  const markdownTranscript = lines.join('\n');
  const scratchDir = join(dir, 'brain', conversationId, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  const stem = `branch-turn-${turnNumber}-${randomUUID()}`;
  const snapshotPath = join(scratchDir, `${stem}.md`), rawSnapshotPath = join(scratchDir, `${stem}.jsonl`);
  writeFileSync(snapshotPath, markdownTranscript, 'utf8');
  writeFileSync(rawSnapshotPath, steps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return {
    snapshotPath, rawSnapshotPath, markdownTranscript,
    turnNumber
  };
}

const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function resolveExportDate(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  if (typeof now === 'number' || typeof now === 'string') {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatExportTimestamp(now) {
  const d = resolveExportDate(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatFilenameTimestamp(now) {
  const d = resolveExportDate(now);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function formatExportDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60000);
  const secs = ((ms % 60000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function sanitizeFilenameSegment(raw, maxChars = 64) {
  const firstLine = String(raw ?? '').split(/\r?\n/)[0] || '';
  let clean = firstLine
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\.{2,}/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '');
  if (clean) {
    clean = Array.from(clean).slice(0, maxChars).join('').replace(/[.\s_-]+$/g, '');
  }
  if (clean && WINDOWS_RESERVED_FILENAME_RE.test(clean)) {
    clean = `chat-${clean}`;
  }
  return clean;
}

export function buildExportFilename(title, conversationId = '', now = new Date()) {
  const safeTitle = sanitizeFilenameSegment(title, 64)
    || sanitizeFilenameSegment(conversationId, 32)
    || 'conversation';
  return `${safeTitle}-${formatFilenameTimestamp(now)}.md`;
}

export function wrapCodeFence(content, lang = '') {
  const body = String(content ?? '').replace(/\r\n?/g, '\n');
  let maxRun = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  const safeLang = String(lang || '').replace(/[`\r\n]/g, '').trim();
  return `${fence}${safeLang}\n${body}\n${fence}`;
}

function formatInlineCode(content) {
  const text = String(content ?? '').replace(/\r?\n/g, ' ').trim();
  let maxRun = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const ticks = '`'.repeat(maxRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ')) ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

function closeUnbalancedFences(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  let active = null;
  for (const line of normalized.split('\n')) {
    const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const marker = match[1];
    const rest = match[2];
    if (!active) {
      if (marker[0] === '`' && rest.includes('`')) continue;
      active = { char: marker[0], len: marker.length };
    } else if (marker[0] === active.char && marker.length >= active.len && rest.trim() === '') {
      active = null;
    }
  }
  if (!active) return normalized;
  const closing = active.char.repeat(active.len);
  return normalized.endsWith('\n') ? `${normalized}${closing}` : `${normalized}\n${closing}`;
}

function collectTurnAssistantMessages(turn) {
  if (!turn || typeof turn !== 'object') return [];
  if (Array.isArray(turn.assistantMessages)) {
    return turn.assistantMessages.filter(msg => typeof msg === 'string' && msg.trim()).map(msg => msg.trim());
  }
  if (Array.isArray(turn.assistantContent)) {
    return turn.assistantContent.filter(msg => typeof msg === 'string' && msg.trim()).map(msg => msg.trim());
  }
  for (const field of [turn.assistantContent, turn.response, turn.assistant, turn.assistantPreview]) {
    if (typeof field === 'string' && field.trim()) return [field.trim()];
  }
  return [];
}

function collectTurnThinking(turn) {
  if (!turn || typeof turn !== 'object') return [];
  const out = [];
  for (const field of [turn.thinkingBlocks, turn.thinking, turn.thoughts]) {
    if (typeof field === 'string' && field.trim()) {
      out.push(field.trim());
      break;
    }
    if (Array.isArray(field)) {
      for (const item of field) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
        else if (typeof item?.text === 'string' && item.text.trim()) out.push(item.text.trim());
      }
      if (out.length) break;
    }
  }
  return out;
}

function formatToolCallSummary(call) {
  if (!call || typeof call !== 'object') return '';
  const name = String(call.toolName || call.name || 'tool').trim() || 'tool';
  const status = typeof call.status === 'string' && call.status.trim()
    ? call.status.trim()
    : (call.completedAtIso ? 'ok' : (call.startedAtIso ? 'running' : 'recorded'));
  const dur = Number.isFinite(call.durationMs) && call.durationMs >= 0 ? formatExportDuration(call.durationMs) : '';
  const meta = [status, dur].filter(Boolean).join(', ');
  const rawDetail = String(call.detailTitle || call.itemLabel || '').trim();
  const hasDetail = Boolean(rawDetail && rawDetail !== name && rawDetail !== '{}');
  if (!hasDetail) {
    return `- ${formatInlineCode(name)}${meta ? ` (${meta})` : ''}`;
  }
  const normalizedDetail = rawDetail.replace(/\r\n?/g, '\n');
  if (normalizedDetail.includes('\n')) {
    const clamped = normalizedDetail.length > 400 ? `${normalizedDetail.slice(0, 399)}…` : normalizedDetail;
    const fenced = wrapCodeFence(clamped, '');
    return `- ${formatInlineCode(name)}${meta ? ` (${meta})` : ''}:\n\n${fenced}`;
  }
  const clamped = normalizedDetail.length > 160 ? `${normalizedDetail.slice(0, 159)}…` : normalizedDetail;
  return `- ${formatInlineCode(name)}${meta ? ` (${meta})` : ''}: ${formatInlineCode(clamped)}`;
}

function formatTurnStatsLine(turn, turnNumber) {
  const parts = [`Turn ${turnNumber}`];
  if (Number.isFinite(turn?.durationMs) && turn.durationMs >= 0) {
    parts.push(`Duration: ${formatExportDuration(turn.durationMs)}`);
  }
  const inTok = number(turn?.newInputTokens ?? turn?.inputTokens);
  const cacheTok = number(turn?.cacheReadTokens);
  const outTok = number(turn?.outputTokens);
  const thinkTok = number(turn?.thinkingTokens);
  const totalTok = inTok + cacheTok + outTok;
  if (totalTok > 0) {
    const breakdown = [`in: ${inTok.toLocaleString('en-US')}`];
    if (cacheTok > 0) breakdown.push(`cache: ${cacheTok.toLocaleString('en-US')}`);
    breakdown.push(`out: ${outTok.toLocaleString('en-US')}`);
    if (thinkTok > 0) breakdown.push(`thinking: ${thinkTok.toLocaleString('en-US')}`);
    parts.push(`Tokens: ${totalTok.toLocaleString('en-US')} (${breakdown.join(', ')})`);
  }
  const model = String(turn?.shortModel || turn?.modelName || '').trim();
  if (model && model !== '未知模型') {
    parts.push(`Model: ${model}`);
  }
  return parts.length > 1 ? `> ${parts.join(' | ')}` : '';
}

export function formatConversationMarkdown(parsed, options = {}) {
  const includeTools = options?.includeTools === true;
  const includeThinking = options?.includeThinking === true;
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];

  const rawTitle = [
    options?.title,
    parsed?.title,
    turns[0]?.promptTitle,
    typeof turns[0]?.prompt === 'string' ? turns[0].prompt.split(/\r?\n/)[0] : ''
  ].find(value => typeof value === 'string' && value.trim()) || 'Conversation';
  const cleanTitle = rawTitle.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Conversation';

  const metaParts = [`Exported: ${formatExportTimestamp(options?.now)}`];
  const modelName = typeof parsed?.modelName === 'string' ? parsed.modelName.trim() : '';
  if (modelName && modelName !== '未知模型') {
    metaParts.push(`Model: ${modelName}`);
  }
  metaParts.push(`Turns: ${turns.length}`);
  const reportedTokens = number(parsed?.telemetry?.totalTokens);
  const summedTokens = reportedTokens || turns.reduce((sum, t) => (
    sum + number(t?.newInputTokens ?? t?.inputTokens) + number(t?.cacheReadTokens) + number(t?.outputTokens)
  ), 0);
  if (summedTokens > 0) {
    metaParts.push(`Tokens: ${summedTokens.toLocaleString('en-US')}`);
  }

  const blocks = [`# ${cleanTitle}`, metaParts.join(' | ')];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const turnNumber = Number.isInteger(turn?.turnNumber) && turn.turnNumber > 0 ? turn.turnNumber : (i + 1);
    const prompt = typeof turn?.prompt === 'string'
      ? turn.prompt.trim()
      : (typeof turn?.user === 'string' ? turn.user.trim() : '');
    const assistantMessages = collectTurnAssistantMessages(turn);
    const thinkingBlocks = includeThinking ? collectTurnThinking(turn) : [];
    const toolCalls = includeTools && Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
    const errorMessages = Array.isArray(turn?.errorMessages)
      ? turn.errorMessages.filter(msg => typeof msg === 'string' && msg.trim()).map(msg => msg.trim())
      : [];
    const statsLine = includeTools ? formatTurnStatsLine(turn, turnNumber) : '';

    blocks.push('---');
    if (prompt) {
      blocks.push('## User');
      blocks.push(closeUnbalancedFences(prompt));
    }

    const assistantParts = [];
    if (thinkingBlocks.length) {
      const safeThinking = closeUnbalancedFences(
        thinkingBlocks.join('\n\n').replace(/<\/details>/gi, '&lt;/details&gt;')
      );
      assistantParts.push(`<details><summary>Thinking</summary>\n\n${safeThinking}\n\n</details>`);
    }
    if (toolCalls.length) {
      const toolLines = toolCalls.map(formatToolCallSummary).filter(Boolean);
      if (toolLines.length) {
        assistantParts.push(`### Tools\n\n${toolLines.join('\n')}`);
      }
    }
    for (const message of assistantMessages) {
      assistantParts.push(closeUnbalancedFences(message));
    }
    for (const errMsg of errorMessages) {
      const normalizedErr = errMsg.replace(/\r\n?/g, '\n');
      if (normalizedErr.includes('\n') || normalizedErr.includes('```')) {
        assistantParts.push(`> Error:\n\n${wrapCodeFence(normalizedErr, '')}`);
      } else {
        assistantParts.push(`> Error: ${normalizedErr}`);
      }
    }
    if (statsLine) {
      assistantParts.push(statsLine);
    }

    if (assistantParts.length) {
      blocks.push('## Assistant');
      blocks.push(...assistantParts);
    }
  }

  return `${blocks.join('\n\n')}\n`;
}

export const MAX_EXPORT_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

function readExportTranscript(path) {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before?.isFile()) return '';
  const tooLarge = () => Object.assign(new Error('会话转录超过 32 MiB 限制'), { code: 'TRANSCRIPT_TOO_LARGE' });
  if (before.size > MAX_EXPORT_TRANSCRIPT_BYTES) throw tooLarge();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!opened.isFile() || !current?.isFile() || !sameJsonlFile(before, opened) || !sameJsonlFile(current, opened)) return '';
    if (opened.size > MAX_EXPORT_TRANSCRIPT_BYTES) throw tooLarge();
    const bytes = readBytes(fd, 0, Number(opened.size));
    if (fstatSync(fd, { bigint: true }).size > MAX_EXPORT_TRANSCRIPT_BYTES) throw tooLarge();
    return bytes.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseExportSteps(text) {
  const steps = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line);
      if (typeof step?.type === 'string' && (step.content == null || typeof step.content === 'string')) steps.push(step);
    } catch {}
  }
  return steps;
}

export function exportConversationMarkdown(conversationId, { includeTools = false, includeThinking = false, title = '', now = new Date(), appDataDir } = {}) {
  const dir = appDataDir || getAppDataDir();
  if (!validId(conversationId)) {
    throw Object.assign(new Error('无效的会话 ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const compactPath = transcriptPath(conversationId, dir);
  const fullPath = fullTranscriptPath(conversationId, dir);
  let fullText;
  let fullError;
  const readFull = () => {
    if (fullText === undefined && !fullError) {
      try { fullText = readExportTranscript(fullPath); } catch (error) { fullError = error; }
    }
    if (fullError) throw fullError;
    return fullText;
  };
  let parsed;
  let readError;
  for (const candidate of [compactPath, fullPath]) {
    let text;
    try { text = candidate === fullPath ? readFull() : readExportTranscript(candidate); }
    catch (error) { readError ??= error; continue; }
    if (!text) continue;
    const steps = parseExportSteps(text);
    if (!steps.some(step => step.type === 'USER_INPUT')) continue;
    const transcriptSteps = candidate === compactPath ? hydrateTruncatedSteps(steps, fullPath, readFull) : steps;
    parsed = buildSessionSnapshot(conversationId, { dir, includeSessions: false, includeTranscriptContent: true, transcriptSteps })(null);
    if (parsed.turns.length) break;
  }
  if (!parsed?.turns.length) {
    if (readError) throw readError;
    throw Object.assign(new Error('当前会话暂无可导出的内容'), { code: 'EMPTY_CONVERSATION' });
  }
  const cleanTitle = typeof title === 'string' && title.trim() && title.trim() !== conversationId
    ? title.trim()
    : (parsed.turns[0]?.promptTitle || '');
  const markdown = formatConversationMarkdown(parsed, {
    includeTools: Boolean(includeTools),
    includeThinking: Boolean(includeThinking),
    title: cleanTitle,
    now
  });
  const filename = buildExportFilename(cleanTitle, conversationId, now);
  return {
    ok: true,
    filename,
    markdown,
    turnCount: parsed.turns.length
  };
}
