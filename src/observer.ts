import type { SiteAdapter } from './sites/types';
import { StreamTracker } from './text-diff';
import { SpeechChunker } from './chunker';
import { extractSpeechText, type SanitizeOptions } from './speech-sanitizer';
import type { ChunkerOptions } from './chunker';
import { log } from './logger';

export type ObserverDeps = {
  adapter: SiteAdapter;
  getEnabled: () => boolean;
  getSanitizeOptions: () => SanitizeOptions;
  getChunkerOptions: () => ChunkerOptions;
  onChunk: (text: string) => void;
  onNewUserMessage: () => void;
  /** 「チャットを開いたら最新の回答を読む」が ON か */
  getReadOnOpen: () => boolean;
  /** チャットを開いて表示が落ち着いたとき、最新の回答を頭から読ませる */
  onOpenChat: (content: Element) => void;
  /**
   * 長考の知らせ。返答中なのに文章が出てこない時間が続いたら「考え中です」と言わせる。
   * 省略すると知らせない。
   */
  thinking?: {
    /** 知らせ始めるまでの秒数。null なら知らせない（設定で切っている） */
    getWaitSeconds: () => number | null;
    /** 読んでいる途中の文も、これから読む文も無いか（読み上げにかぶせないため） */
    isSpeechIdle: () => boolean;
    /** count は、文章が止まってから何回目の知らせか（1 から） */
    onNotice: (count: number) => void;
  };
};

const TICK_MS = 200;
/**
 * 本文の増加が止まってからこの時間が経てば「生成完了」とみなし、
 * 残りバッファを吐き出す。停止ボタンの検出に失敗しても
 * 読み上げが尻切れにならないための保険。
 */
const SETTLE_MS = 1200;
/**
 * チャットを開いてから、最新の回答が入れ替わらずにこの時間続いたら
 * 「表示が落ち着いた」とみなして読み上げる。仮想化の描画途中で
 * 古い回答を最新と取り違えないため。
 */
const OPEN_STABLE_MS = 1000;
/** 開いてからこの時間内に回答が出てこなければ諦める（空のチャットなど） */
const OPEN_GIVE_UP_MS = 15000;
/**
 * チャットを開いてからこの時間は、DOM に現れた質問を「送信された」とみなさない。
 * 仮想化で過去の質問が順番に描画されるため。本当の送信は送信操作の検出で拾える。
 */
const OPEN_RENDER_GUARD_MS = 3000;
/**
 * 長考の知らせを繰り返す間隔。最初の待ち時間の何倍か。
 * 何分もかかる作業で同じ台詞を言い続けないよう、だんだん間を空ける。
 */
const THINKING_REPEAT_FACTORS = [3, 6, 12];

/**
 * DOM の変化を監視し、正規化した「新しく増えた本文」だけをチャンク化して流す。
 * mutation をそのまま TTS へ渡さない。
 */
export class ChatObserver {
  private mo: MutationObserver | null = null;
  private timer: number | null = null;
  private scheduled = false;
  private lastTickAt = 0;

  private currentMessageId: string | null = null;
  private tracker = new StreamTracker();
  private chunker: SpeechChunker;
  private lastUserMessageId: string | null = null;
  private lastDeltaAt = 0;
  /**
   * 「今から現れる回答は読み上げてよい」状態か。
   *
   * 会話は仮想化されており、ページを開き直しただけでも
   * 質問と回答が「後から DOM に現れる」ため、出現だけでは新規と区別できない。
   * 解禁するのは次のいずれかを観測したときだけ:
   *   1. 送信操作そのもの（notifySubmitted）
   *   2. 同じ会話の中で質問が増えた
   *   3. 生成中
   * 解禁は回答 1 つを読み始めたら使い切る。
   */
  private armed = false;
  /**
   * 今の回答を読み上げ中か（読み始めてから読み切るまで）。
   *
   * サイト側が生成中に回答ターンの ID を差し替えることがある
   * （仮の枠 → 本物の ID、新規チャットで URL が確定したときの再描画など）。
   * 解禁は最初の ID で使い切っているので、これが無いと差し替え後の
   * 回答を「前からある回答」とみなして黙ってしまう。
   */
  private live = false;
  /** 今の回答を最後まで読み切ったか */
  private finished = false;
  /**
   * 今の回答を一度でも読み上げたか。
   * 休みのあとに続きが伸びたとき、読んでいた返答の続きなのか、
   * 開いた直後の描画で伸びただけなのかを見分けるのに使う。
   */
  private spokeThisMessage = false;
  /** lastUserMessageId をどの会話で記録したか。会話が変わったら基準を捨てる。 */
  private conversationPath = location.pathname;
  /**
   * チャットを開いた直後で、最新の回答を読むのを待っている状態。
   * 開いたとき（ページ読み込み・別の会話への移動）に立て、
   * 読み終えたか、質問を送ったか、時間切れで下ろす。
   */
  private openPending: { since: number; candidateId: string | null; candidateSince: number } | null = null;
  /** 最後にチャットを開いた時刻 */
  private openedAt = 0;
  /** 返答中で、文章も読み上げも無い状態がいつから続いているか。その状態でなければ null */
  private quietSince: number | null = null;
  /** 今の静かな時間のあいだに、長考の知らせを何回言ったか */
  private thinkingNotices = 0;

  constructor(private deps: ObserverDeps) {
    this.chunker = new SpeechChunker(deps.getChunkerOptions());
  }

  /** 入力欄での送信操作を検出したときに呼ぶ */
  notifySubmitted(): void {
    this.openPending = null;
    this.armed = true;
    this.live = false;
    log('Observer', '送信を検出');
    this.deps.onNewUserMessage();
  }

  start(): void {
    const root = this.deps.adapter.getObserverRoot();
    this.lastUserMessageId = this.deps.adapter.getLatestUserMessageId();
    if (this.deps.adapter.conversationKey(location.pathname) !== null) this.beginOpen();

    this.mo = new MutationObserver(() => this.schedule());
    this.mo.observe(root, { childList: true, subtree: true, characterData: true });
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    log('Observer', 'started');
  }

  stop(): void {
    this.mo?.disconnect();
    this.mo = null;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  /** 読み上げ中断時に、未確定バッファも破棄する */
  resetBuffers(): void {
    this.chunker.clear();
  }

  /** 裏のタブでタイマーが間引かれている間に、外の時計から確認を促す */
  poke(): void {
    if (Date.now() - this.lastTickAt >= TICK_MS) this.tick();
  }

  private schedule(): void {
    if (document.hidden) {
      // 裏のタブでは描画が止まり requestAnimationFrame が来ないので、その場で確認する
      this.poke();
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.tick();
    });
  }

  private extract(content: Element): string {
    return extractSpeechText(content, this.deps.getSanitizeOptions());
  }

  private tick(): void {
    this.lastTickAt = Date.now();
    const adapter = this.deps.adapter;

    // --- 会話の切り替え検出（SPA 遷移・新規チャットの URL 確定） ---
    if (location.pathname !== this.conversationPath) {
      const prevKey = this.deps.adapter.conversationKey(this.conversationPath);
      this.conversationPath = location.pathname;
      // 別の会話で記録した「最後の質問」は基準にならない。
      // ここを捨てないと、遷移先の過去の質問を「新しい質問」と誤認する。
      this.lastUserMessageId = null;
      if (prevKey !== null && prevKey !== this.deps.adapter.conversationKey(location.pathname)) {
        // 本当に別の会話へ移った。送信直後でも、移動先の回答は読まない。
        this.armed = false;
        this.live = false;
        this.beginOpen();
        log('Observer', '会話が切り替わった', location.pathname);
      } else if (prevKey === null && !this.armed) {
        // 新規チャット画面から、送信せずにサイドバーで既存の会話を開いた
        this.beginOpen();
        log('Observer', '会話を開いた', location.pathname);
      } else {
        // 新規チャットで送信した直後に URL が確定しただけ。解禁は維持する。
        log('Observer', '新規チャットの URL が確定', location.pathname);
      }
    }

    // --- 新しい user メッセージ検出 ---
    const userId = adapter.getLatestUserMessageId();
    if (userId !== null && userId !== this.lastUserMessageId) {
      const known = this.lastUserMessageId !== null;
      const rendering = Date.now() - this.openedAt < OPEN_RENDER_GUARD_MS;
      this.lastUserMessageId = userId;
      if (known && !rendering) {
        // 同じ会話の中で質問が増えた = 本当に送られた
        this.armed = true;
        this.live = false;
        this.openPending = null;
        log('Observer', 'new user message', userId);
        this.deps.onNewUserMessage();
      } else {
        // 基準が無い状態で現れた質問 = 描画されただけの過去の質問
        log('Observer', '既存の質問を基準として記録', userId);
      }
    }

    const generating = adapter.isGenerating();
    if (generating) this.armed = true;
    this.checkThinking(generating);
    const latest = adapter.getLatestAssistantMessage();
    this.checkOpenRead(latest, generating);
    if (!latest) return;

    if (latest.id !== this.currentMessageId) {
      const prevId = this.currentMessageId;
      this.currentMessageId = latest.id;

      if (this.live && this.isContinuation(this.extract(latest.content))) {
        // 読み上げ中の回答の ID が差し替わっただけ。続きから読み続ける。
        log('Observer', '回答の ID が差し替わった（続きから読む）', prevId, '→', latest.id);
      } else {
        this.beginMessage(latest);
        if (!this.live) return;
      }
    }

    if (!this.deps.getEnabled()) {
      // OFF の間も本文追従だけ行い、ON にした瞬間に過去分を一気読みしない
      this.tracker.push(this.extract(latest.content));
      this.chunker.clear();
      return;
    }

    const text = this.extract(latest.content);
    // 再描画の一瞬だけ本文が空になることがある。ここで追従すると
    // 消費済み位置が 0 に戻り、頭から読み直してしまう。
    if (text === '' && this.tracker.consumedLength > 0) return;

    const delta = this.tracker.push(text);
    const resumable = adapter.resumesAfterPause === true;
    if (!this.live) {
      if (!delta) return;
      if (resumable) {
        // Claude Code など: ツールを動かす間に本文が止まり、そのあと同じ返答の続きが出る。
        // 読んでいた返答の続きなら、生成中の印が一瞬消えていても続きから読む。
        // 一度も読んでいない返答は、生成中のときだけ（開いた直後の描画で伸びたのを読まないため）。
        if (!this.spokeThisMessage && !generating) return;
        this.finished = false;
        log('Observer', this.spokeThisMessage ? '休みのあと返答の続きが出たので読む' : '生成中の返答が伸びたので読み始める', latest.id);
      } else {
        // 黙って取り込んだ回答が、その後も伸び続けている = 実は生成中だった
        // （送信も生成中も検出できなかった場合の保険）。読み切った回答は対象外。
        if (this.finished) return;
        log('Observer', '取り込み済みの回答が伸びたので読み始める', latest.id);
      }
      this.live = true;
    }
    this.spokeThisMessage = true;

    this.chunker.setOptions(this.deps.getChunkerOptions());
    if (delta) {
      this.chunker.append(delta);
      this.lastDeltaAt = Date.now();
      this.resetThinking();
    }

    const settled = Date.now() - this.lastDeltaAt >= SETTLE_MS;
    const done = !generating && settled;
    // 休みのあるサイトでは、本文が止まったら切りのよくない残りも読んでおく。
    // ツールを動かしている間（数分のこともある）「〜を確認します：」で待たされないため。
    const chunks = this.chunker.take(done || (resumable && settled));
    for (const c of chunks) {
      log('Chunker', 'chunk', c);
      this.deps.onChunk(c);
    }
    // 本文が出始める前（思考中など）は、止まって見えても終わりではない
    if (done && this.tracker.consumedLength > 0) {
      this.live = false;
      this.finished = true;
      log('Observer', '回答を読み切った', latest.id);
    }
  }

  private resetThinking(): void {
    this.quietSince = null;
    this.thinkingNotices = 0;
  }

  /**
   * 返答中なのに、文章も読み上げも無い時間が続いたら知らせる。
   * 1 回目は設定の秒数で、そのあとは間を空けながら繰り返す。
   */
  private checkThinking(generating: boolean): void {
    const t = this.deps.thinking;
    if (!t) return;
    const wait = t.getWaitSeconds();
    if (wait === null || !generating || !this.deps.getEnabled()) return this.resetThinking();
    const now = Date.now();
    if (!t.isSpeechIdle()) {
      // 読み上げている間は「静か」ではない。読み終わってから数え直す
      this.quietSince = null;
      return;
    }
    if (this.quietSince === null) {
      this.quietSince = now;
      return;
    }
    const n = this.thinkingNotices;
    const factor = n === 0 ? 1 : THINKING_REPEAT_FACTORS[Math.min(n - 1, THINKING_REPEAT_FACTORS.length - 1)];
    if (now - this.quietSince < wait * factor * 1000) return;
    this.thinkingNotices = n + 1;
    this.quietSince = null;
    log('Observer', '長考の知らせ', this.thinkingNotices);
    t.onNotice(this.thinkingNotices);
  }

  private beginOpen(): void {
    const now = Date.now();
    this.openedAt = now;
    this.openPending = { since: now, candidateId: null, candidateSince: now };
  }

  /**
   * チャットを開いた直後なら、表示が落ち着くのを待って最新の回答を頭から読む。
   * 生成中の回答は通常の逐次読み上げに任せるので、ここでは扱わない。
   */
  private checkOpenRead(latest: { id: string; content: Element } | null, generating: boolean): void {
    const p = this.openPending;
    if (!p) return;
    const now = Date.now();
    if (!this.deps.getReadOnOpen() || !this.deps.getEnabled() || generating || this.armed) {
      this.openPending = null;
      return;
    }
    if (now - p.since > OPEN_GIVE_UP_MS) {
      this.openPending = null;
      return;
    }
    if (!latest) return;
    if (latest.id !== p.candidateId) {
      p.candidateId = latest.id;
      p.candidateSince = now;
      return;
    }
    if (now - p.candidateSince < OPEN_STABLE_MS) return;
    if (!this.extract(latest.content)) return;

    this.openPending = null;
    log('Observer', 'チャットを開いたので最新の回答を読む', latest.id);
    this.deps.onOpenChat(latest.content);
  }

  /** 差し替え後の本文が、今読んでいる本文の続きとみなせるか */
  private isContinuation(text: string): boolean {
    const tracked = this.tracker.text;
    return text === '' || text.startsWith(tracked) || tracked.startsWith(text);
  }

  /** 別の回答に切り替わった。解禁されていれば読み始め、そうでなければ黙って取り込む。 */
  private beginMessage(latest: { id: string; content: Element }): void {
    this.finished = false;
    this.spokeThisMessage = false;
    this.tracker.reset();
    this.chunker.clear();
    this.lastDeltaAt = Date.now();

    if (!this.armed) {
      // 質問もしていないのに現れた回答 = 前から存在したもの。
      // 読み上げず、本文だけ取り込んで追従する。
      this.live = false;
      this.tracker.push(this.extract(latest.content));
      log('Observer', '既存の回答として無言で取り込み', latest.id);
      return;
    }
    log('Observer', 'new assistant message', latest.id);
    // 解禁はこの回答で使い切る。別の会話へ移っても読み続けないため。
    this.armed = false;
    this.live = true;
  }
}
