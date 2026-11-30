// @vitest-environment node

import { appendFile, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSessions, readSession, sessionCursor } from '../companion/rollouts.mjs';

const chatId = '019a7777-0000-7000-8000-000000000001';
const otherId = '019a7777-0000-7000-8000-000000000002';
const subagentId = '019a7777-0000-7000-8000-000000000003';
const cliId = '019a7777-0000-7000-8000-000000000004';
const symlinkId = '019a7777-0000-7000-8000-000000000005';

const line = (record) => JSON.stringify(record) + '\n';

function response(text, phase = 'final_answer') {
  return line({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] },
  });
}

describe('Codex desktop rollouts', () => {
  let home;
  let sessionsDir;
  let dayDir;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'codex-rollouts-'));
    sessionsDir = join(home, 'sessions');
    dayDir = join(sessionsDir, '2026', '11', '28');
    await mkdir(dayDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function rolloutPath(id) {
    return join(dayDir, `rollout-2026-11-28T20-00-00-${id}.jsonl`);
  }

  async function createRollout(id = chatId, metadata = {}) {
    const path = rolloutPath(id);
    await writeFile(path, line({
      type: 'session_meta',
      payload: { id, originator: 'Codex Desktop', source: 'vscode', cwd: '/Users/name/project', ...metadata },
    }));
    return path;
  }

  it('lists only desktop chats with the newest first and uses the last indexed title', async () => {
    const oldest = await createRollout(chatId);
    const newest = await createRollout(otherId);
    await createRollout(subagentId, { source: { subagent: {} }, thread_source: 'subagent' });
    await createRollout(cliId, { originator: 'codex_cli_rs', source: 'cli' });
    await symlink(oldest, rolloutPath(symlinkId));
    await utimes(oldest, 20, 20);
    await utimes(newest, 30, 30);
    await writeFile(join(home, 'session_index.jsonl'), [
      { id: otherId, thread_name: '前のタイトル' },
      { id: otherId, thread_name: 'デスクトップの会話' },
    ].map(line).join(''));

    expect(await listSessions(sessionsDir)).toEqual([
      { id: otherId, title: 'デスクトップの会話', project: 'project', updatedAt: new Date(30000).toISOString() },
      { id: chatId, title: expect.stringContaining('Codex チャット'), project: 'project', updatedAt: new Date(20000).toISOString() },
    ]);
    await expect(sessionCursor(sessionsDir, '../session_index')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(sessionCursor(sessionsDir, subagentId)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(sessionCursor(sessionsDir, symlinkId)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts at EOF and only emits new user, progress, and answer events in order', async () => {
    const path = await createRollout();
    await appendFile(path, response('すでに読んだ回答'));
    const start = await sessionCursor(sessionsDir, chatId);
    const addition = line({
      type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '質問' }] },
    }) + response('途中経過', 'commentary') + line({
      type: 'response_item', payload: { type: 'function_call_output', output: 'ツール出力' },
    }) + response('新しい回答') + line({
      type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '新しい回答' },
    });
    await appendFile(path, addition);

    expect(await readSession(sessionsDir, chatId, start)).toEqual({
      cursor: start + Buffer.byteLength(addition),
      events: [{ type: 'question' }, { type: 'progress', text: '途中経過' }, { type: 'answer', text: '新しい回答' }],
    });
    const current = await sessionCursor(sessionsDir, chatId);
    expect(await readSession(sessionsDir, chatId, current)).toEqual({ cursor: current, events: [] });
  });

  it('waits for a whole record when a poll splits a UTF-8 character', async () => {
    const path = await createRollout();
    const start = await sessionCursor(sessionsDir, chatId);
    const bytes = Buffer.from(response('あたらしい回答'));
    const split = bytes.indexOf(Buffer.from('あ')) + 1;
    await appendFile(path, bytes.subarray(0, split));
    expect(await readSession(sessionsDir, chatId, start)).toEqual({ cursor: start, events: [] });
    await appendFile(path, bytes.subarray(split));
    expect(await readSession(sessionsDir, chatId, start)).toEqual({
      cursor: start + bytes.length,
      events: [{ type: 'answer', text: 'あたらしい回答' }],
    });
  });

  it('skips an already started record when selecting a conversation', async () => {
    const path = await createRollout();
    const old = response('選ぶ前の回答');
    await appendFile(path, old.slice(0, -5));
    const start = await sessionCursor(sessionsDir, chatId);
    await appendFile(path, old.slice(-5) + response('選んだ後の回答'));
    expect((await readSession(sessionsDir, chatId, start)).events).toEqual([
      { type: 'answer', text: '選んだ後の回答' },
    ]);
  });

  it('works past a long tool output with bounded reads', async () => {
    const path = await createRollout();
    const start = await sessionCursor(sessionsDir, chatId);
    await appendFile(path, line({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(1_100_000) } }) + response('次の回答'));
    const first = await readSession(sessionsDir, chatId, start);
    expect(first.events).toEqual([]);
    expect(first.cursor).toBeGreaterThan(start);
    expect((await readSession(sessionsDir, chatId, first.cursor)).events).toEqual([
      { type: 'answer', text: '次の回答' },
    ]);
  });
});
