import { constants } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SESSION_ID = new RegExp(`^${UUID}$`, 'i');
const ROLLOUT_NAME = new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`, 'i');
const MAX_READ_BYTES = 1024 * 1024;
const MAX_SESSIONS = 40;
/** 過去のメッセージを一度に取り出す件数 */
const HISTORY_LIMIT = 20;
const CATALOG_CACHE_MS = 2_000;

const catalogs = new Map();

function catalogFor(sessionsDir) {
  const root = resolve(sessionsDir);
  if (!catalogs.has(root)) catalogs.set(root, { root, paths: new Map() });
  return catalogs.get(root);
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function readBytes(file, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function openRollout(path, read) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw missingSession();
    return await read(file, info);
  } finally {
    await file.close();
  }
}

async function directoryEntries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

async function* rolloutFiles(root, requestedId) {
  for (const year of await directoryEntries(root)) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearPath = join(root, year.name);
    for (const month of await directoryEntries(yearPath)) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const monthPath = join(yearPath, month.name);
      for (const day of await directoryEntries(monthPath)) {
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        const dayPath = join(monthPath, day.name);
        for (const entry of await directoryEntries(dayPath)) {
          const id = entry.isFile() && ROLLOUT_NAME.exec(entry.name)?.[1]?.toLowerCase();
          if (id && (!requestedId || id === requestedId)) yield { id, path: join(dayPath, entry.name) };
        }
      }
    }
  }
}

async function desktopMetadata(path, id) {
  try {
    return await openRollout(path, async (file, info) => {
      const bytes = await readBytes(file, 0, Math.min(info.size, MAX_READ_BYTES));
      const lineEnd = bytes.indexOf(0x0a);
      if (lineEnd === -1) return null;
      const record = parseJson(bytes.toString('utf8', 0, lineEnd));
      const meta = record?.payload;
      if (record?.type !== 'session_meta' || typeof meta?.id !== 'string' || meta.id.toLowerCase() !== id ||
          meta.originator !== 'Codex Desktop' || typeof meta.source !== 'string' ||
          meta.thread_source === 'subagent') return null;
      return meta;
    });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return null;
    throw error;
  }
}

async function readTitles(root) {
  try {
    return await openRollout(join(dirname(root), 'session_index.jsonl'), async (file, info) => {
      const start = Math.max(info.size - MAX_READ_BYTES, 0);
      const bytes = await readBytes(file, start, info.size - start);
      const lines = bytes.toString('utf8').split('\n');
      // An index larger than the window may start partway through a record.
      if (start > 0) lines.shift();
      const titles = new Map();
      for (const line of lines) {
        const record = parseJson(line);
        if (typeof record?.id !== 'string' || typeof record.thread_name !== 'string') continue;
        const title = record.thread_name.trim().slice(0, 160);
        if (title) titles.set(record.id.toLowerCase(), title);
      }
      return titles;
    });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return new Map();
    throw error;
  }
}

async function collectSessions(catalog) {
  const candidates = [];
  for await (const entry of rolloutFiles(catalog.root)) {
    try {
      const { mtimeMs } = await stat(entry.path);
      candidates.push({ ...entry, mtimeMs });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  const titles = await readTitles(catalog.root);
  const sessions = [];
  for (const { id, path, mtimeMs } of candidates) {
    if (sessions.length === MAX_SESSIONS) break;
    const meta = await desktopMetadata(path, id);
    if (!meta) continue;

    catalog.paths.set(id, path);
    const project = typeof meta.cwd === 'string' ? basename(meta.cwd).slice(0, 120) : '';
    sessions.push({
      id,
      title: titles.get(id) ?? `Codex チャット (${id.slice(-8)})`,
      project,
      updatedAt: new Date(mtimeMs).toISOString(),
    });
  }
  return sessions;
}

export async function listSessions(sessionsDir) {
  const catalog = catalogFor(sessionsDir);
  const now = Date.now();
  if (!catalog.pending || catalog.expiresAt <= now) {
    catalog.expiresAt = now + CATALOG_CACHE_MS;
    catalog.pending = collectSessions(catalog);
  }
  return catalog.pending;
}

function missingSession() {
  return Object.assign(new Error('Codex session not found'), { code: 'ENOENT' });
}

async function findSession(sessionsDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw missingSession();
  const id = sessionId.toLowerCase();
  const catalog = catalogFor(sessionsDir);
  const cached = catalog.paths.get(id);
  if (cached) return cached;

  for await (const { path } of rolloutFiles(catalog.root, id)) {
    if (!await desktopMetadata(path, id)) continue;
    catalog.paths.set(id, path);
    return path;
  }
  throw missingSession();
}

export async function sessionCursor(sessionsDir, id) {
  const path = await findSession(sessionsDir, id);
  return openRollout(path, (_file, info) => info.size);
}

/** UUID v7（Codex の会話 ID）に埋め込まれた作成時刻（ミリ秒）。v7 でなければ null */
function uuidV7Time(id) {
  if (id[14] !== '7') return null;
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/**
 * 自動追従で、初めて見かけた会話をどこから読むか。
 * 追い始めた後に作られた会話は頭から（最初の質問と進捗を取りこぼさない）、
 * それより前からある会話は今の末尾から（過去の回答を読み直さない）。
 */
export async function followStartCursor(sessionsDir, id, followingSince) {
  const path = await findSession(sessionsDir, id);
  return openRollout(path, (_file, info) => {
    const created = uuidV7Time(id) ?? (info.birthtimeMs > 0 ? info.birthtimeMs : null);
    return created !== null && created >= followingSince ? 0 : info.size;
  });
}

const REQUEST_HEADING = '## My request for Codex:';

/** 質問の本文。Codex が自動で付ける環境情報などは空にする */
function questionText(content) {
  if (!Array.isArray(content)) return '';
  const text = content
    .filter((part) => part?.type === 'input_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  const request = text.lastIndexOf(REQUEST_HEADING);
  if (request !== -1) return text.slice(request + REQUEST_HEADING.length).trim();
  return /^(<[a-z_]+|# AGENTS\.md)/i.test(text) ? '' : text;
}

/** offset はこの記録が始まる位置。会話の中での並び順と、重複の見分けに使う */
function speechEvent(record, offset) {
  const message = record?.payload;
  if (record?.type !== 'response_item' || message?.type !== 'message') return null;
  const place = { offset, at: typeof record.timestamp === 'string' ? record.timestamp : null };
  if (message.role === 'user') return { type: 'question', text: questionText(message.content), ...place };
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return null;
  const { phase } = message;
  if (phase !== 'commentary' && phase !== 'final_answer') return null;

  const text = message.content
    .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  return text.trim() ? { type: phase === 'commentary' ? 'progress' : 'answer', text, ...place } : null;
}

/** ファイルの end より前にある行を、うしろから順に返す。改行で終わっていない書きかけの行は返さない */
async function* linesBackward(file, end) {
  let position = end;
  let lineEnd = null;
  let parts = [];
  while (position > 0) {
    const start = Math.max(position - MAX_READ_BYTES, 0);
    const bytes = await readBytes(file, start, position - start);
    let tail = bytes.length;
    for (let newline = bytes.lastIndexOf(0x0a); newline !== -1;
      newline = newline > 0 ? bytes.lastIndexOf(0x0a, newline - 1) : -1) {
      if (lineEnd !== null) {
        parts.unshift(bytes.subarray(newline + 1, tail));
        yield { offset: start + newline + 1, end: lineEnd, bytes: Buffer.concat(parts) };
      }
      parts = [];
      lineEnd = start + newline + 1;
      tail = newline;
    }
    if (lineEnd !== null) parts.unshift(bytes.subarray(0, tail));
    position = start;
  }
  if (lineEnd !== null) yield { offset: 0, end: lineEnd, bytes: Buffer.concat(parts) };
}

/**
 * 過去のメッセージを、before（省略時は最新）から古いほうへ limit 件だけ取り出す。
 * events は古い順。before はさらに前を読むときの位置で、もう無ければ null。
 * cursor は読み終えた末尾で、ここから readSession を続けると抜けも重なりも出ない。
 */
export async function readHistory(sessionsDir, id, { before, limit = HISTORY_LIMIT } = {}) {
  const path = await findSession(sessionsDir, id);
  return openRollout(path, async (file, info) => {
    const events = [];
    let cursor = null;
    let more = false;
    for await (const line of linesBackward(file, Math.min(before ?? info.size, info.size))) {
      cursor ??= line.end;
      const event = speechEvent(parseJson(line.bytes.toString('utf8')), line.offset);
      if (!event?.text) continue;
      if (events.length === limit) {
        more = true;
        break;
      }
      events.unshift(event);
    }
    return { cursor: cursor ?? 0, events, before: more ? events[0].offset : null };
  });
}

export async function readSession(sessionsDir, id, cursor) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError('Invalid rollout cursor');
  const path = await findSession(sessionsDir, id);
  return openRollout(path, async (file, info) => {
    if (cursor >= info.size) return { cursor: info.size, events: [] };

    // Read a byte before the cursor to detect mid-line offsets (selection or an oversized record).
    const start = cursor > 0 ? cursor - 1 : 0;
    const offset = cursor - start;
    const bytes = await readBytes(file, start, Math.min(info.size - start, MAX_READ_BYTES + offset));
    const window = bytes.subarray(offset);
    let lineStart = 0;
    if (offset && bytes[0] !== 0x0a) {
      const lineEnd = window.indexOf(0x0a);
      if (lineEnd === -1) return { cursor: cursor + window.length, events: [] };
      lineStart = lineEnd + 1;
    }

    const events = [];
    for (let lineEnd = window.indexOf(0x0a, lineStart); lineEnd !== -1;
      lineEnd = window.indexOf(0x0a, lineStart)) {
      // Decode complete records only. A read may split a UTF-8 character or JSON record.
      const event = speechEvent(parseJson(window.toString('utf8', lineStart, lineEnd)), cursor + lineStart);
      if (event) events.push(event);
      lineStart = lineEnd + 1;
    }

    // Retain an incomplete record for the next poll, except for a record larger than a whole batch.
    const consumed = lineStart === 0 && window.length === MAX_READ_BYTES ? window.length : lineStart;
    return { cursor: cursor + consumed, events };
  });
}
