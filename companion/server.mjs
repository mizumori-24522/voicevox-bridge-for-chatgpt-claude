import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { followStartCursor, listSessions, readHistory, readSession, sessionCursor } from './rollouts.mjs';

const HOST = '127.0.0.1';
const VOICEVOX_ORIGIN = 'http://127.0.0.1:50021';
const DEFAULT_PORT = 43121;
const POLL_INTERVAL_MS = 500;
const HEARTBEAT_INTERVAL_MS = 15_000;
/** 自動追従で「いちばん新しく動いた会話」を確かめる間隔 */
const LIST_INTERVAL_MS = 1_500;
/** 追い始める少し前に作られた会話も「新しい会話」として頭から読む余裕 */
const NEW_SESSION_GRACE_MS = 10_000;
/** 起動後、既存のタブがつなぎ直してくるのを待つ時間。来なければブラウザでパネルを開く */
const OPEN_BROWSER_DELAY_MS = 2_500;
const FOLLOW_EVENT_ID = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):(\d{1,16})$/i;
const MAX_SYNTHESIS_BODY = 1024 * 1024;
const SESSION_ROUTE = /^\/api\/sessions\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/(cursor|events|history)$/i;
const ASSET_ROUTE = /^\/assets\/[a-z0-9._-]+\.(js|css|png|svg|woff2)$/i;
const RESOURCE_ROUTE = /^\/_?resources\/[a-f0-9]{64}$/i;
const VOICEVOX_ROUTES = new Map([
  ['/version', 'GET'],
  ['/speakers', 'GET'],
  ['/speaker_info', 'GET'],
  ['/audio_query', 'POST'],
  ['/synthesis', 'POST'],
]);
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function parseCursor(value) {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

function followSession(response, sessionsDir, id, cursor) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
  });
  response.write('retry: 1200\n\n');

  let timer;
  let lastActivity = Date.now();
  response.once('close', () => clearTimeout(timer));

  function schedule() {
    if (!response.destroyed) timer = setTimeout(poll, POLL_INTERVAL_MS);
  }

  async function poll() {
    let batch;
    try {
      batch = await readSession(sessionsDir, id, cursor);
    } catch (error) {
      if (response.destroyed) return;
      if (error.code === 'ENOENT') response.end('event: session-missing\ndata: {}\n\n');
      else response.end();
      return;
    }
    if (response.destroyed) return;

    if (batch.cursor !== cursor) {
      cursor = batch.cursor;
      response.write(`id: ${cursor}\nevent: batch\ndata: ${JSON.stringify(batch)}\n\n`);
      lastActivity = Date.now();
    } else if (Date.now() - lastActivity >= HEARTBEAT_INTERVAL_MS) {
      response.write(': keepalive\n\n');
      lastActivity = Date.now();
    }
    if (response.writableNeedDrain) response.once('drain', schedule);
    else schedule();
  }

  void poll();
}

function sendEvent(response, event, data, id) {
  response.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** EventSource がつなぎ直すときの Last-Event-ID（"会話ID:読んだ位置"）を読む */
function parseFollowEventId(value) {
  const match = typeof value === 'string' ? FOLLOW_EVENT_ID.exec(value) : null;
  if (!match) return null;
  const cursor = Number(match[2]);
  return Number.isSafeInteger(cursor) ? { id: match[1].toLowerCase(), cursor } : null;
}

/**
 * いちばん新しく動いた会話を自動で追い、その会話の新しい進捗と回答を届ける。
 *
 * 会話ごとに読んだ位置を覚えておくので、二つの会話を行き来しても
 * 読み直しも取りこぼしもしない。切り替える前に、今の会話の残りを読み切る。
 */
function followLatest(response, sessionsDir, resume) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
  });
  response.write('retry: 1200\n\n');

  const followingSince = Date.now() - NEW_SESSION_GRACE_MS;
  const cursors = new Map();
  let current = null;
  let lastList = 0;
  let lastActivity = Date.now();
  let timer;
  response.once('close', () => clearTimeout(timer));

  function schedule() {
    if (!response.destroyed) timer = setTimeout(poll, POLL_INTERVAL_MS);
  }

  function announce(session) {
    current = session;
    sendEvent(response, 'session', session ?? null);
    lastActivity = Date.now();
  }

  async function init() {
    const sessions = await listSessions(sessionsDir);
    for (const { id } of sessions) {
      try {
        cursors.set(id, await sessionCursor(sessionsDir, id));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const resumed = resume && sessions.find(({ id }) => id === resume.id);
    if (resumed) cursors.set(resumed.id, resume.cursor);
    announce(resumed || sessions.find(({ id }) => cursors.has(id)) || null);
  }

  async function readCurrent() {
    if (!current) return;
    const cursor = cursors.get(current.id);
    let batch;
    try {
      batch = await readSession(sessionsDir, current.id, cursor);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      cursors.delete(current.id);
      announce(null);
      return;
    }
    if (batch.cursor === cursor) return;
    cursors.set(current.id, batch.cursor);
    sendEvent(response, 'batch', batch, `${current.id}:${batch.cursor}`);
    lastActivity = Date.now();
  }

  async function switchToNewest() {
    const newest = (await listSessions(sessionsDir))[0];
    if (!newest || newest.id === current?.id) return;
    if (!cursors.has(newest.id)) cursors.set(newest.id, await followStartCursor(sessionsDir, newest.id, followingSince));
    announce(newest);
  }

  async function poll() {
    try {
      await readCurrent();
      if (Date.now() - lastList >= LIST_INTERVAL_MS) {
        lastList = Date.now();
        await switchToNewest();
        await readCurrent();
      }
    } catch {
      if (!response.destroyed) response.end();
      return;
    }
    if (response.destroyed) return;
    if (Date.now() - lastActivity >= HEARTBEAT_INTERVAL_MS) {
      response.write(': keepalive\n\n');
      lastActivity = Date.now();
    }
    if (response.writableNeedDrain) response.once('drain', schedule);
    else schedule();
  }

  void (async () => {
    try {
      await init();
    } catch {
      if (!response.destroyed) response.end();
      return;
    }
    lastList = Date.now();
    schedule();
  })();
}

async function readSynthesisBody(request) {
  if (Number(request.headers['content-length']) > MAX_SYNTHESIS_BODY) {
    request.resume();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_SYNTHESIS_BODY) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function rewriteSpeakerImage(resource, origin) {
  if (typeof resource !== 'string' || !resource.startsWith(VOICEVOX_ORIGIN)) return resource;
  const path = resource.slice(VOICEVOX_ORIGIN.length);
  return RESOURCE_ROUTE.test(path) ? `${origin}/voicevox${path}` : resource;
}

async function proxyVoicevox(request, response, url, origin) {
  const path = url.pathname.slice('/voicevox'.length);
  const method = RESOURCE_ROUTE.test(path) ? 'GET' : VOICEVOX_ROUTES.get(path);
  if (!method || method !== request.method) return json(response, 404, { error: 'VOICEVOX の機能が見つかりません。' });

  const body = path === '/synthesis' ? await readSynthesisBody(request) : undefined;
  if (body === null) return json(response, 413, { error: '音声合成のリクエストが大きすぎます。' });

  const controller = new AbortController();
  response.once('close', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);

  try {
    const upstream = await fetch(`${VOICEVOX_ORIGIN}${path}${url.search}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body,
      signal,
      redirect: 'error',
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return json(response, upstream.status, { error: 'VOICEVOX がリクエストを処理できませんでした。' });
    }
    if (path === '/speaker_info') {
      const info = await upstream.json();
      info.portrait = rewriteSpeakerImage(info.portrait, origin);
      for (const style of info.style_infos ?? []) style.icon = rewriteSpeakerImage(style.icon, origin);
      return json(response, 200, info);
    }
    response.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
    });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
  } catch {
    if (response.destroyed) return;
    if (response.headersSent) response.destroy();
    else json(response, 502, { error: 'VOICEVOX に接続できません。VOICEVOX を起動してください。' });
  }
}

async function serveStatic(response, pathname, staticDir) {
  const relativePath = pathname === '/' ? 'index.html' : pathname.slice(1);
  try {
    const file = await readFile(join(staticDir, relativePath));
    response.writeHead(200, {
      'Content-Type': STATIC_TYPES[extname(relativePath).toLowerCase()],
      'Content-Security-Policy': PAGE_POLICY,
    });
    response.end(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (pathname === '/') return json(response, 503, { error: 'npm run build:codex で画面をビルドしてください。' });
    json(response, 404, { error: 'ファイルが見つかりません。' });
  }
}

export function createCompanionServer({
  sessionsDir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'),
  staticDir = fileURLToPath(new URL('./dist/', import.meta.url)),
} = {}) {
  let streams = 0;
  function countStream(response) {
    streams += 1;
    response.once('close', () => { streams -= 1; });
  }
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    const port = request.socket.localPort;
    const host = port === 80 ? HOST : `${HOST}:${port}`;
    if (request.headers.host !== host) return json(response, 403, { error: 'ローカルホストから開いてください。' });
    if (!request.url?.startsWith('/') || request.url.startsWith('//')) {
      return json(response, 400, { error: 'URL が無効です。' });
    }
    const origin = `http://${host}`;

    try {
      const url = new URL(request.url, origin);
      if (url.origin !== origin) return json(response, 400, { error: 'URL が無効です。' });
      const { pathname } = url;
      if (request.method === 'GET' && (pathname === '/' || ASSET_ROUTE.test(pathname))) {
        await serveStatic(response, pathname, staticDir);
        return;
      }

      const requestOrigin = request.headers.origin;
      const site = request.headers['sec-fetch-site'];
      if ((requestOrigin && requestOrigin !== origin) || (site && site !== 'same-origin' && site !== 'none')) {
        return json(response, 403, { error: 'この画面からのみアクセスできます。' });
      }
      if (pathname.startsWith('/voicevox/')) return await proxyVoicevox(request, response, url, origin);
      if (request.method === 'GET') {
        if (pathname === '/api/sessions') return json(response, 200, { sessions: await listSessions(sessionsDir) });
        if (pathname === '/api/follow/events') {
          countStream(response);
          return followLatest(response, sessionsDir, parseFollowEventId(request.headers['last-event-id']));
        }
        const match = pathname.match(SESSION_ROUTE);
        if (match) {
          const [, id, action] = match;
          if (action === 'cursor') return json(response, 200, { cursor: await sessionCursor(sessionsDir, id) });
          if (action === 'history') {
            const value = url.searchParams.get('before');
            const before = value === null ? undefined : parseCursor(value);
            if (before === null) return json(response, 400, { error: '読み上げ位置が無効です。' });
            return json(response, 200, await readHistory(sessionsDir, id, { before }));
          }
          const stream = request.headers.accept?.includes('text/event-stream');
          const cursor = parseCursor((stream ? request.headers['last-event-id'] : undefined) ?? url.searchParams.get('cursor'));
          if (cursor === null) return json(response, 400, { error: '読み上げ位置が無効です。' });
          if (stream) {
            countStream(response);
            return followSession(response, sessionsDir, id, cursor);
          }
          return json(response, 200, await readSession(sessionsDir, id, cursor));
        }
      }
      json(response, 404, { error: 'ページが見つかりません。' });
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      if (error.code === 'ENOENT') return json(response, 404, { error: 'Codex の会話が見つかりません。' });
      json(response, 500, { error: 'ローカルの読み上げ処理に失敗しました。' });
    }
  });
  /** いまつながっているパネル（読み上げの受信）の数 */
  server.streamCount = () => streams;
  return server;
}

/**
 * 起動してもパネルのタブが一つもつないでこなければ、既定のブラウザでパネルを開く。
 * サーバーを再起動したときは開いたままのタブが自分でつなぎ直すので、二つ目は開かない。
 */
function openPanelWhenAlone(server, url) {
  if (process.platform !== 'darwin' || process.env.CODEX_VOICE_OPEN === '0') return;
  setTimeout(() => {
    if (server.streamCount() > 0) return;
    execFile('open', [url], (error) => {
      if (error) console.error(`ブラウザを開けませんでした。${url} を開いてください。`);
    });
  }, OPEN_BROWSER_DELAY_MS).unref();
}

export function startCompanionServer({ port = DEFAULT_PORT, ...options } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new RangeError('ポート番号が無効です。');
  return createCompanionServer(options).listen(port, HOST);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const port = process.env.CODEX_VOICE_PORT === undefined ? DEFAULT_PORT : Number(process.env.CODEX_VOICE_PORT);
    const server = startCompanionServer({ port });
    server.on('listening', () => {
      const url = `http://${HOST}:${server.address().port}`;
      console.log(`Codex → VOICEVOX Bridge: ${url}`);
      openPanelWhenAlone(server, url);
    });
    server.on('error', (error) => {
      console.error(error.code === 'EADDRINUSE' ? 'ポートが使用中です。' : '読み上げサーバーを起動できませんでした。');
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
