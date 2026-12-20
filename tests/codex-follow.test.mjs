// @vitest-environment node

import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { followStartCursor } from '../companion/rollouts.mjs';
import { createCompanionServer } from '../companion/server.mjs';

const line = (record) => JSON.stringify(record) + '\n';
const question = (text) => line({
  type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});
const reply = (text, phase = 'final_answer') => line({
  type: 'response_item',
  payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] },
});

let serial = 0;
/** Codex と同じ UUID v7 の会話 ID。先頭 48 ビットが作成時刻（ミリ秒） */
function v7Id(createdAt) {
  const time = createdAt.toString(16).padStart(12, '0');
  const tail = (serial++).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7000-8000-${tail}`;
}

/** SSE を読み、届いたイベントを順に貯める */
async function openStream(url) {
  const controller = new AbortController();
  const response = await fetch(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
  const events = [];
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event) events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {
      /* 止めたときの中断 */
    }
  })();

  async function next(predicate, timeout = 8_000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const index = events.findIndex(predicate);
      if (index !== -1) return events.splice(0, index + 1).at(-1);
      if (Date.now() > deadline) throw new Error(`event not received: ${JSON.stringify(events)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return { events, next, close: () => controller.abort() };
}

describe('Codex follow-latest stream', () => {
  let home;
  let dayDir;
  let server;
  let origin;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'codex-follow-'));
    dayDir = join(home, 'sessions', '2026', '11', '28');
    await mkdir(dayDir, { recursive: true });
    server = createCompanionServer({ sessionsDir: join(home, 'sessions'), staticDir: home });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });

  async function createRollout(id, body = '', mtime) {
    const path = join(dayDir, `rollout-2026-11-28T20-00-00-${id}.jsonl`);
    await writeFile(path, line({
      type: 'session_meta',
      payload: { id, originator: 'Codex Desktop', source: 'vscode', cwd: '/Users/name/project' },
    }) + body);
    if (mtime) await utimes(path, mtime, mtime);
    return path;
  }

  it('follows the newest conversation without rereading or dropping messages', async () => {
    const oldId = v7Id(Date.now() - 86_400_000);
    const oldPath = await createRollout(oldId, question('昨日の質問') + reply('昨日の回答'), 1_000);

    const stream = await openStream(`${origin}/api/follow/events`);
    expect((await stream.next(({ event }) => event === 'session')).data.id).toBe(oldId);

    // 追い始める前の回答は読まず、その後の回答だけを読む
    await appendFile(oldPath, reply('続きの回答'));
    await utimes(oldPath, 2_000, 2_000);
    expect((await stream.next(({ event }) => event === 'batch')).data.events)
      .toMatchObject([{ type: 'answer', text: '続きの回答' }]);

    // 新しく始めた会話へ自動で移り、最初の質問と進捗から読む
    const newId = v7Id(Date.now());
    await createRollout(newId, question('新しい質問') + reply('調べています', 'commentary'), 3_000);
    expect((await stream.next(({ event }) => event === 'session')).data.id).toBe(newId);
    expect((await stream.next(({ event }) => event === 'batch')).data.events).toMatchObject([
      { type: 'question' },
      { type: 'progress', text: '調べています' },
    ]);

    // 前の会話に戻っても、読んだところの続きからだけ読む
    await appendFile(oldPath, reply('戻ってきた回答'));
    await utimes(oldPath, 4_000, 4_000);
    expect((await stream.next(({ event }) => event === 'session')).data.id).toBe(oldId);
    expect((await stream.next(({ event }) => event === 'batch')).data.events)
      .toMatchObject([{ type: 'answer', text: '戻ってきた回答' }]);
    stream.close();
  }, 30_000);

  it('resumes from Last-Event-ID after a reconnect', async () => {
    const id = v7Id(Date.now() - 86_400_000);
    const path = await createRollout(id, reply('前の回答'), 1_000);
    const first = await openStream(`${origin}/api/follow/events`);
    await first.next(({ event }) => event === 'session');
    await appendFile(path, reply('一つ目'));
    await first.next(({ event }) => event === 'batch');
    first.close();

    // 切れている間に書かれた回答も、つなぎ直したら読む
    await appendFile(path, reply('切れている間の回答'));
    const response = await fetch(`${origin}/api/follow/events`, {
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': `${id}:${await sizeBefore(path, '切れている間の回答')}` },
    });
    const text = await readUntil(response, '切れている間の回答');
    expect(text).not.toContain('一つ目');
  }, 30_000);

  it('serves past messages page by page', async () => {
    const id = v7Id(Date.now() - 86_400_000);
    await createRollout(id, question('質問') + Array.from({ length: 22 }, (_, n) => reply(`回答${n}`)).join(''));
    const url = `${origin}/api/sessions/${id}/history`;
    const latest = await (await fetch(url)).json();
    expect(latest.events).toHaveLength(20);
    const older = await (await fetch(`${url}?before=${latest.before}`)).json();
    expect(older.events.map(({ text }) => text)).toEqual(['質問', '回答0', '回答1']);
    expect((await fetch(`${url}?before=-1`)).status).toBe(400);
  });

  it('reads a conversation created after following started from the top', async () => {
    const since = Date.now();
    const oldId = v7Id(since - 60_000);
    const newId = v7Id(since + 1_000);
    await createRollout(oldId, reply('古い回答'));
    await createRollout(newId, reply('新しい回答'));
    expect(await followStartCursor(join(home, 'sessions'), oldId, since)).toBeGreaterThan(0);
    expect(await followStartCursor(join(home, 'sessions'), newId, since)).toBe(0);
  });
});

/** ファイルの中で、指定した文の行が始まる位置（バイト） */
async function sizeBefore(path, text) {
  const { readFile } = await import('node:fs/promises');
  const content = await readFile(path);
  const index = content.indexOf(Buffer.from(JSON.stringify(text)));
  return content.lastIndexOf(0x0a, index) + 1;
}

async function readUntil(response, needle, timeout = 8_000) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  const deadline = Date.now() + timeout;
  while (!text.includes(needle)) {
    if (Date.now() > deadline) throw new Error(`not received: ${text}`);
    const { value, done } = await reader.read();
    if (done) break;
    text += value;
  }
  await reader.cancel();
  return text;
}
