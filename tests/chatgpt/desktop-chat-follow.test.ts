import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DesktopChatFollow } from '../../src/desktop-chat-follow';
import { ChatGptAdapter } from '../../src/sites/chatgpt';

const chatPath = '/g/g-project/c/first';
const reply = (id: string, content: string): string =>
  `<div data-content-search-unit-key="turn:2:assistant" data-chatgpt-search-message-ids="${id}">
    <p data-markdown-text-style="assistant-message">${content}</p>
  </div>`;

function renderFrame(markup: string): void {
  const frame = document.querySelector('iframe')!;
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(`<body><textarea id="prompt-textarea"></textarea>${markup}</body>`);
  doc.close();
}

beforeEach(() => {
  vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
  history.replaceState(null, '', chatPath);
  document.body.innerHTML = reply('previous', '前の回答');
});

afterEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.useRealTimers();
});

it('同じチャットに増えた回答だけを順番に読み、再読み込みで重ねて読まない', () => {
  const speech: string[] = [];
  const follow = new DesktopChatFollow(new ChatGptAdapter(), (element) => {
    speech.push(element.textContent!);
    return true;
  });
  follow.toggle();
  follow.tick(true);
  const markup = reply('previous', '前の回答') + reply('one', '新着1') + reply('two', '新着2');
  renderFrame(markup);
  follow.tick(true);
  expect(speech).toEqual([]);
  follow.tick(true);
  expect(speech).toEqual(['新着1', '新着2']);
  expect(document.querySelector('iframe')).toBeNull();

  const reopened = new DesktopChatFollow(new ChatGptAdapter(), () => {
    throw new Error('同じ返信をもう一度読んだ');
  });
  reopened.tick(true);
  renderFrame(markup);
  reopened.tick(true);
  reopened.tick(true);
  expect(reopened.status).toContain('返信を確認しました');
});

it('生成中の回答を待ち、別のチャットに移ったら確認を止める', () => {
  const enqueue = vi.fn();
  const follow = new DesktopChatFollow(new ChatGptAdapter(), enqueue);
  follow.toggle();
  follow.tick(true);
  renderFrame(`${reply('previous', '前の回答')}${reply('new', '途中')}
    <button data-testid="stop-button"></button>`);
  follow.tick(true);
  follow.tick(true);
  expect(enqueue).not.toHaveBeenCalled();
  history.replaceState(null, '', '/c/other');
  follow.tick(true);
  expect(follow.active).toBe(false);
  expect(document.querySelector('iframe')).toBeNull();
});
