import { log, warn } from '../logger';
import type { AssistantMessage, Site, SiteAdapter } from './types';

/**
 * ChatGPT Web の DOM 依存を全てこのモジュールへ隔離する。
 * UI 変更時はここだけを直せばよい。生成CSSクラス名には依存しない。
 *
 * 2 世代の構造に対応している。新しいほうを優先して探す。
 *
 * ■ 2026-09-26 に実機で確認した構造（新）
 *   <div data-content-search-turn-key="<ターン>">        ← 最初は fallback-turn-N、後で UUID に差し替わる
 *     <div data-content-search-unit-key="<ターン>:0:user">           ← 幅いっぱい。添付画像はこの外（上）
 *       <div data-user-message-bubble="true">                       ← 吹き出し（右寄せ・overflow: hidden）
 *         <div class="whitespace-pre-wrap">                         ← 質問の本文
 *       （吹き出しの下に コピー・共有・編集 のボタン列）
 *     <div data-content-search-unit-key="<ターン>:2:assistant"
 *          data-chatgpt-search-message-ids="<回答ID> ...">
 *       <div data-chatgpt-selection-message-id="<回答ID>">
 *         <div data-markdown-text-style="assistant-message">  ← 本文
 *   旧来の data-turn / data-message-author-role は一切無い。
 *   質問側にはメッセージ ID が付いていない。
 *
 * ■ 2026-12-31 に確認した構造（URL が /local/<id> のチャット）
 *   unit-key が「<ターン>:<メッセージID>」で、末尾に assistant / user が付かない。
 *   役割は、中の見出し <h4 data-conversation-role="assistant"> に書かれている。
 *     <div data-history-message-id="<ID>" data-content-search-unit-key="<ターン>:<ID>">
 *   1 つのターンに assistant が何個も並ぶ。最後の 1 つが答えで、手前は作業中の途中経過。
 *   途中経過は、答えが出ると data-history-section="disclosure" data-open="false" の中に畳まれる。
 *   質問の吹き出しの横に時刻が付くので、質問の見分けには吹き出しの本文だけを使う。
 *
 * ■ 2026-09-15 に確認した構造（旧）
 *   <section data-turn="assistant" data-turn-id="<uuid>">
 *     <div data-message-author-role="assistant" data-message-id="<uuid>">
 *       <div class="... markdown prose ...">
 */


type Role = 'assistant' | 'user';

const UNIT_SEL = '[data-content-search-unit-key]';
const TURN_KEY_SEL = '[data-content-search-turn-key]';
const TURN_KEY_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TURN_SEL = '[data-turn]';
const TURN_FALLBACK_SEL = '[data-testid^="conversation-turn-"]';
const ASSISTANT_SEL = '[data-message-author-role="assistant"]';
const USER_SEL = '[data-message-author-role="user"]';
const USER_BUBBLE_SEL = '[data-user-message-bubble]';
const ROLE_HEADING_SEL = '[data-conversation-role]';
/** 答えが出たあとに畳まれた、作業中の途中経過 */
const FOLDED_SEL = '[data-history-section="disclosure"][data-open="false"]';
const CONTENT_SELECTORS = [
  '[data-markdown-text-style="assistant-message"]',
  '.markdown',
  '[class*="markdown"]',
  '.prose',
  '[class*="prose"]',
];

/** 新構造の発言単位の役割。unit-key の末尾（…:assistant / …:user）、無ければ中の見出しで判定する */
function unitRole(el: Element): Role | null {
  const key = el.getAttribute('data-content-search-unit-key') ?? '';
  if (key.endsWith(':assistant')) return 'assistant';
  if (key.endsWith(':user')) return 'user';
  const role = el.querySelector(ROLE_HEADING_SEL)?.getAttribute('data-conversation-role');
  return role === 'assistant' || role === 'user' ? role : null;
}

/** 質問の同一性を本文で表す。新構造では質問に ID が無く、ターンの鍵も途中で差し替わるため */
function textKey(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export class ChatGptAdapter implements SiteAdapter {
  constructor(private readonly doc: Document = document) {}

  /** 会話の URL は /c/<id> か /local/<id>。新規チャット（/）は会話未確定なので null */
  conversationKey(pathname: string): string | null {
    const m = pathname.match(/\/(?:c|local)\/([^/]+)/);
    return m ? m[1] : null;
  }

  getObserverRoot(): HTMLElement {
    return this.doc.querySelector('main') ?? this.doc.body;
  }

  /** 新構造の発言単位。無ければ空配列 */
  private units(role: Role): HTMLElement[] {
    return Array.from(this.doc.querySelectorAll<HTMLElement>(UNIT_SEL)).filter(
      (u) => unitRole(u) === role,
    );
  }

  /** assistant の発言を出現順に全部返す（任意の回答を指定して読ませる用） */
  assistantTurns(): HTMLElement[] {
    const units = this.units('assistant');
    // 畳まれた途中経過は画面に見えないので、ボタンも「続けて読む」も対象にしない
    if (units.length > 0) return units.filter((u) => u.closest(FOLDED_SEL) === null);
    return this.legacyTurns().filter(
      (t) =>
        t.getAttribute('data-turn') === 'assistant' ||
        (t.getAttribute('data-turn') === null && t.querySelector(ASSISTANT_SEL) !== null),
    );
  }

  /** 発言から本文要素を取り出す */
  contentOfTurn(turn: HTMLElement): Element {
    return this.findContentRoot(this.messageOf(turn, 'assistant'));
  }

  /** 質問の発言を出現順に全部返す（任意の質問を指定して読ませる用） */
  userTurns(): HTMLElement[] {
    const units = this.units('user');
    if (units.length > 0) return units;
    return Array.from(this.doc.querySelectorAll<HTMLElement>(USER_SEL));
  }

  /** 質問の発言から本文要素を取り出す（添付やボタン列、吹き出しに足された時刻などは含めない） */
  contentOfUserTurn(turn: HTMLElement): Element {
    const bubble = turn.querySelector(USER_BUBBLE_SEL);
    return bubble?.querySelector('.whitespace-pre-wrap') ?? bubble ?? turn;
  }

  getLatestAssistantMessage(): AssistantMessage | null {
    const units = this.units('assistant');
    if (units.length > 0) {
      const unit = units[units.length - 1];
      return {
        id: this.unitMessageId(unit) ?? `${this.doc.location?.pathname ?? ''}:assistant-${units.length - 1}`,
        element: unit,
        content: this.findContentRoot(unit),
      };
    }

    const turn = this.lastLegacyTurn('assistant');
    if (!turn) return null;
    const message = this.messageOf(turn, 'assistant');
    return { id: this.legacyTurnId(turn, message), element: message, content: this.findContentRoot(message) };
  }

  /** 描画済みの回答を出現順に返す。再読み込みで変わりうる仮の ID は使わない。 */
  getVisibleAssistantMessages(): AssistantMessage[] {
    const turns = this.assistantTurns();
    const elements = turns.length > 0 ? turns : this.doc.querySelectorAll<HTMLElement>(ASSISTANT_SEL);
    const messages: AssistantMessage[] = [];
    for (const turn of elements) {
      const element = this.messageOf(turn, 'assistant');
      const content = this.findContentRoot(element);
      if (!content.textContent?.trim()) continue;

      const id = turn.matches(UNIT_SEL)
        ? this.unitMessageId(turn) ?? this.stableUnitTurnId(turn)
        : this.legacyStableId(turn, element);
      if (id) messages.push({ id, element, content });
    }
    return messages;
  }

  getLatestUserMessageId(): string | null {
    const units = this.units('user');
    if (units.length > 0) {
      const unit = units[units.length - 1];
      const text = textKey(this.contentOfUserTurn(unit)) || textKey(unit);
      return text ? `user:${text}` : null;
    }

    const turn = this.lastLegacyTurn('user');
    if (!turn) return null;
    return this.legacyTurnId(turn, this.messageOf(turn, 'user'));
  }

  /**
   * 新構造の回答 ID。メッセージ ID を最優先する。
   * ターンの鍵（unit-key）は fallback-turn-N → UUID と途中で変わるので使わない。
   */
  private unitMessageId(unit: HTMLElement): string | null {
    const ids = unit.getAttribute('data-chatgpt-search-message-ids')?.trim();
    if (ids) return `msg:${ids.split(/\s+/)[0]}`;
    const sel = unit.querySelector('[data-chatgpt-selection-message-id]');
    const selId = sel?.getAttribute('data-chatgpt-selection-message-id')?.trim();
    if (selId) return `msg:${selId}`;
    const historyId = unit.getAttribute('data-history-message-id')?.trim();
    if (historyId) return `msg:${historyId}`;
    return null;
  }

  private stableUnitTurnId(unit: HTMLElement): string | null {
    const key = unit.closest(TURN_KEY_SEL)?.getAttribute('data-content-search-turn-key') ?? '';
    return TURN_KEY_UUID.test(key) ? `turn:${key}` : null;
  }

  private messageOf(turn: HTMLElement, role: Role): HTMLElement {
    const sel = role === 'assistant' ? ASSISTANT_SEL : USER_SEL;
    return turn.matches(sel) ? turn : (turn.querySelector<HTMLElement>(sel) ?? turn);
  }

  // ---- 旧構造 ----

  private legacyTurns(): HTMLElement[] {
    const byTurn = this.doc.querySelectorAll<HTMLElement>(TURN_SEL);
    if (byTurn.length > 0) return Array.from(byTurn);
    return Array.from(this.doc.querySelectorAll<HTMLElement>(TURN_FALLBACK_SEL));
  }

  private lastLegacyTurn(role: Role): HTMLElement | null {
    const turns = this.legacyTurns();
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const attr = t.getAttribute('data-turn');
      if (attr === role) return t;
      if (attr === null && t.querySelector(`[data-message-author-role="${role}"]`)) return t;
    }
    const sel = role === 'assistant' ? ASSISTANT_SEL : USER_SEL;
    const nodes = this.doc.querySelectorAll<HTMLElement>(sel);
    return nodes.length > 0 ? nodes[nodes.length - 1] : null;
  }

  private legacyTurnId(turn: HTMLElement, message: HTMLElement): string {
    const stable = this.legacyStableId(turn, message);
    if (stable) return stable;
    const pathname = this.doc.location?.pathname ?? '';
    const testid = turn.getAttribute('data-testid');
    if (testid) return `${pathname}:${testid}`;
    return `${pathname}:idx-${this.legacyTurns().indexOf(turn)}`;
  }

  private legacyStableId(turn: HTMLElement, message: HTMLElement): string | null {
    const turnId = turn.getAttribute('data-turn-id');
    if (turnId) return `turn:${turnId}`;
    const msgId = message.getAttribute('data-message-id');
    if (msgId) return `msg:${msgId}`;
    return null;
  }

  /** 本文（markdown レンダリング結果）のルート。無ければ要素自身。 */
  private findContentRoot(el: HTMLElement): Element {
    for (const sel of CONTENT_SELECTORS) {
      const hit = el.querySelector(sel);
      if (hit) return hit;
    }
    return el;
  }

  /**
   * 生成中かどうか。停止ボタン等が取れればそれを使うが、
   * ChatGPT の UI 変更で取れなくなる可能性が高いので、
   * observer 側の「本文が増え続けているか」判定と併用する前提。
   */
  isGenerating(): boolean {
    if (this.doc.querySelector('[data-testid="stop-button"]')) return true;
    if (this.doc.querySelector('button[aria-label*="Stop"], button[aria-label*="停止"]')) return true;
    if (this.doc.querySelector('[class*="result-streaming"]')) return true;
    return false;
  }

  getComposer(): HTMLElement | null {
    return (
      this.doc.querySelector<HTMLElement>('[data-composer-body] [contenteditable="true"]') ??
      this.doc.querySelector<HTMLElement>('#prompt-textarea') ??
      this.doc.querySelector<HTMLElement>('form [contenteditable="true"]') ??
      this.doc.querySelector<HTMLElement>('form textarea')
    );
  }

  /**
   * 質問の送信操作を検出する。「読み上げを解禁してよい」の一番確かな根拠。
   *
   * ChatGPT 側がイベントを止めても拾えるよう、capture で document に付ける。
   * 日本語入力の変換確定の Enter（isComposing）は送信ではないので除外する。
   */
  onSubmit(cb: () => void): void {
    const ElementType = this.doc.defaultView?.Element ?? Element;
    const inComposer = (t: EventTarget | null): boolean => {
      if (!(t instanceof ElementType)) return false;
      const composer = this.getComposer();
      return composer !== null && (composer === t || composer.contains(t));
    };
    const hasText = (): boolean => (this.getComposer()?.textContent ?? '').trim().length > 0;

    this.doc.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
        if (!inComposer(e.target) || !hasText()) return;
        cb();
      },
      true,
    );
    this.doc.addEventListener(
      'click',
      (e) => {
        const t = e.target;
        if (!(t instanceof ElementType)) return;
        if (t.closest('[data-testid="send-button"], button[aria-label*="送信"], button[aria-label*="Send"]')) {
          cb();
        }
      },
      true,
    );
  }

  probe(): { ok: boolean; detail: string } {
    const turns = this.doc.querySelectorAll(UNIT_SEL).length + this.legacyTurns().length;
    const composer = this.getComposer() !== null;
    const ok = composer || turns > 0;
    const detail = `turns=${turns} composer=${composer}`;
    if (ok) log('ChatGPT', 'probe ok', detail);
    else warn('ChatGPT', 'DOM を認識できません', detail);
    return { ok, detail };
  }
}

/**
 * 質問のボタンを、ChatGPT 自身のボタン列（コピー・共有・編集）のすぐ左へ寄せる。
 * ボタン列の数や幅は変わりうるので、決め打ちにせず毎回測る。
 */
function alignQuestionButton(turn: HTMLElement, btn: HTMLElement): void {
  const natives = Array.from(turn.querySelectorAll('button'))
    .filter((b) => b !== btn && b.closest('[data-user-message-bubble]') === null)
    .map((b) => b.getBoundingClientRect())
    .filter((r) => r.width > 0);
  if (natives.length === 0) return;
  const box = turn.getBoundingClientRect();
  const left = Math.min(...natives.map((r) => r.left));
  const row = natives[0];
  btn.style.right = `${Math.round(box.right - left + 6)}px`;
  btn.style.bottom = `${Math.round(box.bottom - row.bottom + (row.height - btn.offsetHeight) / 2)}px`;
}

export const chatgptSite: Site = {
  id: 'chatgpt',
  label: 'ChatGPT',
  createAdapter: () => new ChatGptAdapter(),
  sanitize: {
    skip: () => false,
    isCodeFrame: () => false,
  },
  readButtons: {
    // 回答: 回答のすぐ上の空きの中央。左には「◯秒考えました」などの表示、
    //   右には直前の質問のボタン列（コピー・編集）が来るので、どちらも避ける
    // 質問: 吹き出しの下、ChatGPT 自身のボタン列のすぐ左。
    //   吹き出しは overflow: hidden で、上には添付画像が来るので、そこには置けない
    // 位置は 2026-10-04 に実物の chatgpt.com で確かめた。
    css: `
[data-cvb-read-btn="answer"] { top: -24px; left: 50%; transform: translateX(-50%); }
/* ChatGPT のボタン列の位置が測れないときの置き場所。測れたら alignQuestionButton が上書きする */
[data-cvb-read-btn="question"] { bottom: 5px; right: 104px; }
/* 回答のボタンは枠の外にあるので、回答からボタンへマウスを動かす途中で消えないよう隙間を埋める */
[data-cvb-read-btn="answer"]::after { content: ""; position: absolute; left: 0; right: 0; top: 100%; height: 4px; }
`,
    alignQuestion: alignQuestionButton,
  },
};
