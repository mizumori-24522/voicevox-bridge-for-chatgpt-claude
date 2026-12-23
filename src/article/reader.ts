import type { EnqueueOptions } from '../playback-queue';
import type { DialogueLine, DialogueRole } from './dialogue';

/** 話し手が替わるとき・同じ人が続けるときに、段落の前に置く間（秒） */
const TURN_SILENCE = 0.4;
const PARAGRAPH_SILENCE = 0.2;

export type ArticleReaderDeps = {
  queue: {
    enqueue(text: string, styleId: () => number | undefined, options: EnqueueOptions): void;
    stopAll(): void;
  };
  /** 段落を、読み上げの長さに切った文章 */
  chunksOf(line: DialogueLine): string[];
  styleOf(role: DialogueRole): number | undefined;
  /** 前書きと見出しも読むか */
  readsNarration(): boolean;
  /** 段落を読み始めた（null は、止まった・読み終えた） */
  onLine(index: number | null): void;
};

/** 記事を、選んだ段落から最後まで、話し手ごとの声で読む */
export class ArticleReader {
  private active = false;
  private last = -1;
  private position = -1;

  constructor(private lines: DialogueLine[], private deps: ArticleReaderDeps) {}

  get reading(): boolean {
    return this.active;
  }

  start(from: number): boolean {
    this.stop();
    let previous: DialogueLine | null = null;
    this.last = -1;
    this.position = -1;
    this.lines.forEach((line, index) => {
      if (index < from) return;
      // 見出しの「ここから読む」を押したときは、その見出しだけは必ず読む
      if (line.role === 'narration' && index !== from && !this.deps.readsNarration()) return;
      const chunks = this.deps.chunksOf(line);
      if (!chunks.length) return;
      const silence = !previous ? 0 : previous.speaker === line.speaker ? PARAGRAPH_SILENCE : TURN_SILENCE;
      this.active = true;
      this.last = index;
      previous = line;
      chunks.forEach((chunk, n) => {
        this.deps.queue.enqueue(
          chunk,
          () => this.deps.styleOf(line.role),
          n === 0 ? { leadSilence: silence, onStart: () => this.enter(index) } : {},
        );
      });
    });
    return this.active;
  }

  stop(): void {
    this.active = false;
    this.deps.queue.stopAll();
    this.deps.onLine(null);
  }

  /** 読み上げの列が空になったら呼ぶ。最後の段落まで読み終えていれば true */
  finish(): boolean {
    if (!this.active) return false;
    this.active = false;
    this.deps.onLine(null);
    return this.position === this.last;
  }

  private enter(index: number): void {
    this.position = index;
    this.deps.onLine(index);
  }
}
