import { beforeEach, describe, expect, it } from 'vitest';
import type { DialogueLine, DialogueRole } from '../../src/article/dialogue';
import { ArticleReader } from '../../src/article/reader';
import type { EnqueueOptions } from '../../src/playback-queue';

type Spoken = { text: string; style: () => number | undefined; options: EnqueueOptions };
const line = (role: DialogueRole, speaker: string, text: string): DialogueLine => {
  const el = document.createElement('p');
  el.textContent = text;
  return { el, role, speaker, label: null };
};
const LINES = [
  line('narration', '見出し', '前書き'),
  line('host', '聞き手', '質問'),
  line('guest', '山田', '答え1/答え2'),
  line('guest', '山田', '続き'),
  line('narration', '見出し', '見出し'),
  line('host', '聞き手', '次の質問'),
];

describe('対談記事の読み上げ', () => {
  let spoken: Spoken[];
  let shown: (number | null)[];
  let narration: boolean;
  let reader: ArticleReader;
  const voices: Record<DialogueRole, number> = { host: 1, guest: 2, narration: 1 };

  beforeEach(() => {
    spoken = [];
    shown = [];
    narration = true;
    voices.guest = 2;
    reader = new ArticleReader(LINES, {
      queue: { enqueue: (text, style, options) => spoken.push({ text, style, options }), stopAll: () => { spoken = []; } },
      chunksOf: ({ el }) => el.textContent!.split('/'),
      styleOf: (role) => voices[role],
      readsNarration: () => narration,
      onLine: (index) => shown.push(index),
    });
  });

  it('選んだ段落から最後まで、話し手ごとの声で並べる', () => {
    expect(reader.start(1)).toBe(true);
    expect(spoken.map(({ text, style }) => [text, style()])).toEqual([
      ['質問', 1], ['答え1', 2], ['答え2', 2], ['続き', 2], ['見出し', 1], ['次の質問', 1],
    ]);
  });

  it('途中で声を変えると、まだ合成していない文から変わる', () => {
    reader.start(1);
    voices.guest = 9;
    expect(spoken[1].style()).toBe(9);
  });

  it('話し手が替わるところは、同じ人が続けるところより長く間を置く', () => {
    reader.start(1);
    const silence = Object.fromEntries(spoken.map(({ text, options }) => [text, options.leadSilence ?? 0]));
    expect(silence['質問']).toBe(0);
    expect(silence['答え1']).toBeGreaterThan(silence['続き']);
    expect(silence['続き']).toBeGreaterThan(0);
    expect(silence['答え2']).toBe(0);
  });

  it('見出しを読まない設定でも、見出しを選んだときはそこを読む', () => {
    narration = false;
    reader.start(1);
    expect(spoken.map(({ text }) => text)).not.toContain('見出し');
    reader.start(4);
    expect(spoken.map(({ text }) => text)).toEqual(['見出し', '次の質問']);
  });

  it('最後の段落まで読んだときだけ、読み終えたとみなす', () => {
    reader.start(3);
    spoken[0].options.onStart!();
    expect(shown[shown.length - 1]).toBe(3);
    expect(reader.finish()).toBe(false);

    reader.start(3);
    spoken[spoken.length - 1].options.onStart!();
    expect(reader.finish()).toBe(true);
    expect(shown[shown.length - 1]).toBeNull();
    reader.stop();
    expect(reader.finish()).toBe(false);
  });
});
