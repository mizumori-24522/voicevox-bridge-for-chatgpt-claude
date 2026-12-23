import type { SynthesisParams, VoicevoxClient } from './voicevox-client';
import { describeError } from './voicevox-client';
import { AbortError } from './http';
import { log, warn } from './logger';

export type QueueDeps = {
  client: VoicevoxClient;
  getStyleId: () => number | null;
  getParams: () => SynthesisParams;
  onError: (message: string) => void;
  onStateChange: (state: PlaybackSnapshot) => void;
};

export type PlaybackSnapshot = {
  queued: number;
  speaking: boolean;
  /** 一時停止中か */
  paused: boolean;
  /** 読んでいる途中の文も、これから読む文も無い */
  idle: boolean;
};

export type EnqueueOptions = {
  /** この文の前に足す無音（秒） */
  leadSilence?: number;
  /** この文の音が鳴り始めるときに呼ぶ */
  onStart?: () => void;
};

/** 関数を渡すと、合成する直前に話者を決める（読んでいる途中で声を変えられる） */
type StyleChoice = number | (() => number | undefined);
type QueuedText = EnqueueOptions & { text: string; styleId?: StyleChoice };
type QueuedAudio = { wav: ArrayBuffer; onStart?: () => void };

/** 再生中に先読み合成しておくチャンク数。文と文の間の無音をなくすための肝。 */
const LOOKAHEAD = 2;
/** notify の取りこぼしで固まらないための保険 */
const WAIT_TIMEOUT_MS = 150;

/**
 * テキスト → 合成 → 再生 のパイプライン。
 *
 * 合成ループと再生ループを分けてあるので、ある文を喋っている間に
 * 次の文の合成が進む。再生は常に 1 本だけで、音声は重ならない。
 */
export class PlaybackQueue {
  private textQueue: QueuedText[] = [];
  private audioQueue: QueuedAudio[] = [];
  private synthRunning = false;
  private playRunning = false;
  private currentAudio: HTMLAudioElement | null = null;
  /** 今の音声を片付けて、再生を待っているループを起こす。 */
  private finishCurrent: (() => void) | null = null;
  private paused = false;
  private abortController: AbortController | null = null;
  private waiters: (() => void)[] = [];
  /** stopAll のたびに増やす。世代が違う非同期処理は破棄する。 */
  private generation = 0;

  constructor(private deps: QueueDeps) {}

  /** styleId を渡すと、そのチャンクだけ指定の話者で読む（省略時は今選んでいる話者） */
  enqueue(text: string, styleId?: StyleChoice, options: EnqueueOptions = {}): void {
    const t = text.trim();
    if (!t) return;
    this.textQueue.push({ ...options, text: t, styleId });
    log('Playback', 'enqueue', t.slice(0, 40));
    this.notify();
    this.emit();
    void this.synthLoop();
    void this.playLoop();
  }

  /**
   * 一時停止。今の文はその場で止め、続きは resume まで流さない。
   * 止めている間に増えた文（生成中の回答の続きなど）も貯めておき、再開したら続けて読む。
   * 何も読んでいないときは何もしない。止めたまま忘れて、次の回答が黙ってしまうのを防ぐため。
   */
  pause(): void {
    if (this.paused || this.isIdle()) return;
    this.paused = true;
    this.currentAudio?.pause();
    log('Playback', 'pause');
    this.emit();
  }

  /** 一時停止を解いて、止めた位置から続きを読む */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    log('Playback', 'resume');
    const audio = this.currentAudio;
    const finish = this.finishCurrent;
    if (audio) {
      audio.play().catch((e) => {
        if (this.paused || this.currentAudio !== audio) return;
        warn('Playback', 'resume rejected', e);
        this.deps.onError('再生がブロックされました。ページを一度クリックしてください');
        finish?.();
      });
    }
    this.notify();
    this.emit();
    void this.playLoop();
  }

  /** 止める・読み直す・新しい質問では、一時停止も解く（新しく読むものが黙らないように） */
  stopAll(): void {
    this.generation++;
    this.paused = false;
    this.textQueue = [];
    this.audioQueue = [];
    const pendingSynthesis = this.abortController;
    this.abortController = null;
    this.synthRunning = false;
    this.playRunning = false;
    this.finishCurrent?.();
    pendingSynthesis?.abort();
    this.notify();
    log('Playback', 'stopAll');
    this.emit();
  }

  get snapshot(): PlaybackSnapshot {
    return {
      queued: this.textQueue.length + this.audioQueue.length,
      speaking: this.currentAudio !== null,
      paused: this.paused,
      idle: this.isIdle(),
    };
  }

  private isIdle(): boolean {
    return (
      this.currentAudio === null &&
      !this.synthRunning &&
      !this.playRunning &&
      this.textQueue.length === 0 &&
      this.audioQueue.length === 0
    );
  }

  private emit(): void {
    this.deps.onStateChange(this.snapshot);
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private wait(): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      this.waiters.push(finish);
      setTimeout(finish, WAIT_TIMEOUT_MS);
    });
  }

  /** 先読みしながらテキストを音声へ変換し続ける */
  private async synthLoop(): Promise<void> {
    if (this.synthRunning) return;
    this.synthRunning = true;
    const gen = this.generation;

    try {
      while (gen === this.generation) {
        if (this.textQueue.length === 0) break;

        if (this.audioQueue.length >= LOOKAHEAD) {
          await this.wait();
          continue;
        }

        const choice = this.textQueue[0].styleId;
        const styleId = (typeof choice === 'function' ? choice() : choice) ?? this.deps.getStyleId();
        if (styleId === null) {
          this.textQueue = [];
          this.deps.onError('話者が選択されていません');
          break;
        }

        const { text, leadSilence = 0, onStart } = this.textQueue.shift()!;
        const params = this.deps.getParams();
        const controller = new AbortController();
        this.abortController = controller;
        try {
          const wav = await this.deps.client.synthesize(
            text,
            styleId,
            leadSilence > 0 ? { ...params, prePhonemeLength: params.prePhonemeLength + leadSilence } : params,
            controller.signal,
          );
          if (gen !== this.generation) break;
          this.audioQueue.push({ wav, onStart });
          this.notify();
          this.emit();
          void this.playLoop();
        } catch (e) {
          if (e instanceof AbortError || gen !== this.generation) break;
          warn('Playback', 'synthesis failed', e);
          this.textQueue = [];
          this.deps.onError(describeError(e));
          break;
        } finally {
          if (this.abortController === controller) this.abortController = null;
        }
      }
    } finally {
      if (gen === this.generation) {
        this.synthRunning = false;
        this.notify();
        this.emit();
        if (gen === this.generation && this.textQueue.length > 0) void this.synthLoop();
      }
    }
  }

  /** 合成済みの音声を 1 本ずつ順番に再生し続ける */
  private async playLoop(): Promise<void> {
    if (this.playRunning) return;
    this.playRunning = true;
    const gen = this.generation;

    try {
      while (gen === this.generation) {
        // 一時停止中は次の文へ進まない（合成の先読みは続ける）
        if (this.paused) {
          await this.wait();
          continue;
        }
        if (this.audioQueue.length === 0) {
          // まだ合成中なら待つ。合成もテキストも無ければ終了。
          if (!this.synthRunning && this.textQueue.length === 0) break;
          await this.wait();
          continue;
        }
        const { wav, onStart } = this.audioQueue.shift()!;
        this.notify();
        onStart?.();
        this.emit();
        await this.play(wav, gen);
      }
    } finally {
      if (gen === this.generation) {
        this.playRunning = false;
        this.emit();
        if (gen === this.generation && this.audioQueue.length > 0) void this.playLoop();
      }
    }
  }

  private play(wav: ArrayBuffer, gen: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (gen !== this.generation) return resolve();

      const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
      const audio = new Audio(url);

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.src = '';
        URL.revokeObjectURL(url);
        this.currentAudio = null;
        this.finishCurrent = null;
        if (gen === this.generation) {
          this.notify();
          this.emit();
        }
        resolve();
      };
      this.currentAudio = audio;
      this.finishCurrent = finish;

      audio.onended = finish;
      audio.onerror = () => {
        if (finished) return;
        warn('Playback', 'audio playback failed');
        this.deps.onError('音声の再生に失敗しました');
        finish();
      };
      this.emit();
      if (finished) return;

      audio.play().catch((e) => {
        // 再生が始まる前に一時停止した。この文は捨てず、再開のときに頭から読む
        if (finished || this.paused) return;
        warn('Playback', 'play() rejected', e);
        this.deps.onError('再生がブロックされました。ページを一度クリックしてください');
        finish();
      });
    });
  }
}
