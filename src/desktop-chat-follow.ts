import { ChatGptAdapter } from './sites/chatgpt';

const STORAGE_KEY = 'cvb.chatgpt.desktop-follow';
const CHECK_MS = 30_000;
const FRAME_TIMEOUT_MS = 60_000;

type Position = { chat: string; message: string | null };

/** Chromeで選んだChatGPTの会話を、同じサイトのフレームで読み直す。 */
export class DesktopChatFollow {
  private position: Position | null = null;
  private frame: HTMLIFrameElement | null = null;
  private lastCheck = 0;
  private candidate = '';
  private report = '';

  constructor(private adapter: ChatGptAdapter, private enqueue: (content: Element) => boolean) {
    try {
      const stored = sessionStorage.getItem(STORAGE_KEY);
      if (stored) this.position = JSON.parse(stored) as Position;
    } catch {
      // 保存できない環境でもこのページを開いている間は使える。
    }
  }

  /** /local/ のチャットは作りが違い、フレームでの読み直しを確かめていないので対象にしない */
  get available(): boolean {
    return !location.pathname.startsWith('/local/') && this.adapter.conversationKey(location.pathname) !== null;
  }

  get active(): boolean {
    return this.available && this.position?.chat === this.adapter.conversationKey(location.pathname);
  }

  get status(): string {
    return this.active ? this.report || '新しい返信を待っています' : '';
  }

  toggle(): void {
    this.clearFrame();
    this.report = '';
    this.lastCheck = 0;
    if (this.active) {
      this.save(null);
      return;
    }
    const chat = this.adapter.conversationKey(location.pathname);
    if (!chat) return;
    const messages = this.adapter.getVisibleAssistantMessages();
    const latest = messages[messages.length - (this.adapter.isGenerating() ? 2 : 1)];
    this.save({ chat, message: latest?.id ?? null });
  }

  tick(ready: boolean): void {
    const position = this.position;
    if (!position || !this.active || !ready) {
      this.clearFrame();
      return;
    }

    const now = Date.now();
    if (!this.frame) {
      if (now - this.lastCheck >= CHECK_MS) this.openFrame(now);
      return;
    }

    const doc = this.frame.contentDocument;
    const framePath = doc?.location?.pathname;
    if (doc && framePath && this.adapter.conversationKey(framePath) === position.chat) {
      const reader = new ChatGptAdapter(doc);
      const messages = reader.getVisibleAssistantMessages();
      const latest = messages[messages.length - 1];
      if (latest && reader.getComposer() && !reader.isGenerating()) {
        // 初期描画では過去の返信が順番に現れるため、最新の返信が安定するまで待つ。
        const candidate = `${latest.id}\n${latest.content.textContent}`;
        if (candidate !== this.candidate) {
          this.candidate = candidate;
          return;
        }

        const anchor = messages.findIndex((message) => message.id === position.message);
        if (anchor >= 0) {
          for (const message of messages.slice(anchor + 1)) this.enqueue(message.content);
        }
        if (!position.message || anchor >= 0) this.save({ chat: position.chat, message: latest.id });
        this.report = position.message && anchor < 0
          ? '前回の返信を見つけられませんでした。オフにして入れ直すと現在の返信から追います'
          : `返信を確認しました（${new Date(now).toLocaleTimeString('ja-JP')}）`;
        this.clearFrame();
        return;
      }
    }

    this.candidate = '';
    if (now - this.lastCheck >= FRAME_TIMEOUT_MS) {
      this.report = '返信の取得を待っています。次の確認で再試行します';
      this.clearFrame();
      this.lastCheck = now;
    }
  }

  private openFrame(now: number): void {
    const frame = document.createElement('iframe');
    frame.title = 'ChatGPTの新着返信を確認';
    frame.setAttribute('aria-hidden', 'true');
    frame.inert = true;
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;opacity:0;z-index:-1;pointer-events:none;border:0';
    frame.src = `${location.origin}${location.pathname}`;
    this.frame = frame;
    this.lastCheck = now;
    document.body.append(frame);
  }

  private clearFrame(): void {
    this.frame?.remove();
    this.frame = null;
    this.candidate = '';
  }

  private save(position: Position | null): void {
    this.position = position;
    try {
      if (position) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(position));
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ページ内の位置は保存済み。
    }
  }
}
