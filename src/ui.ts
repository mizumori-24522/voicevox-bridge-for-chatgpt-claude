import type { Settings } from './settings';
import type { StyleOption } from './voicevox-client';
import type { PlaybackSnapshot } from './playback-queue';
import { VoicePicker, PICKER_CSS, pushRecent } from './voice-picker';

export type UiCallbacks = {
  onToggleEnabled: (v: boolean) => void;
  onStop: () => void;
  onTogglePause: () => void;
  onReconnect: () => void;
  onTestSpeak: () => void;
  onSpeakSelection: () => void;
  onToggleDesktopFollow?: () => void;
  onChange: (patch: Partial<Settings>) => void;
  loadIcon: (styleId: number) => Promise<string | null>;
};

/** 対談記事のページで使うときの、パネルの中身 */
export type ArticlePanel = {
  guestLabel: string;
  hostLabel: string;
  /** 再生ボタンの上に置く、記事用の操作 */
  controls: HTMLElement[];
};

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

const CSS = `
:host { all: initial; }
.panel {
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
  width: 260px; font: 12px/1.5 -apple-system, "Hiragino Sans", sans-serif;
  color: #1b1b1b; background: #fff; border: 1px solid #d5d5d5;
  border-radius: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.18); overflow: hidden;
}
.head { display: flex; align-items: center; gap: 6px; padding: 8px 10px;
  border-bottom: 1px solid rgba(128,128,128,.25); cursor: pointer; }
.title { font-weight: 600; flex: 1; }
.panel.mini { width: auto; }
.panel.mini .head { border-bottom: none; padding: 6px 12px; }
.panel.mini .title { flex: none; }
.panel.mini #conn { display: none; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #999; flex: none; }
.dot.connected { background: #22c55e; }
.dot.connecting { background: #eab308; }
.dot.disconnected { background: #9ca3af; }
.body { padding: 8px 10px; display: grid; gap: 7px; }
.body.hidden { display: none; }
.row { display: flex; align-items: center; gap: 6px; }
.row > label { flex: none; opacity: .8; }
.slot { flex: 1; min-width: 0; }
select, input[type=number] { flex: 1; min-width: 0; font: inherit; padding: 2px 4px;
  border: 1px solid #ccc; border-radius: 6px; background: #fff; color: inherit; }
input[type=range] { flex: 1; min-width: 0; }
.btn { flex: 1; font: inherit; padding: 4px 6px; border: 1px solid #ccc;
  border-radius: 7px; background: #f6f6f6; cursor: pointer; color: inherit; }
.btn:hover { filter: brightness(.96); }
.btn.on { background: #22c55e; border-color: #22c55e; color: #fff; }
.btn.stop { background: #ef4444; border-color: #ef4444; color: #fff; }
.btn.paused { background: #f59e0b; border-color: #f59e0b; color: #fff; }
.btn.fit { flex: none; }
.btn:disabled { opacity: .45; cursor: default; filter: none; }
.status { font-size: 11px; opacity: .8; min-height: 15px; }
.status.err { color: #ef4444; opacity: 1; }
.val { flex: none; width: 34px; text-align: right; font-variant-numeric: tabular-nums; }
details summary { cursor: pointer; opacity: .8; font-size: 11px; }
.chk { display: flex; align-items: center; gap: 5px; font-size: 11px; }

/* ダーク配色は必ず最後に置く。前に置くと通常の指定に上書きされ、白地に白文字になる */
@media (prefers-color-scheme: dark) {
  .panel { color: #ececec; background: #202123; border-color: #3a3a3a; }
  select, input[type=number] { color: #ececec; background: #2b2c2f; border-color: #4a4a4a; }
  .btn { background: #2b2c2f; border-color: #4a4a4a; color: #ececec; }
  .btn.on { background: #22c55e; border-color: #22c55e; color: #fff; }
  .btn.stop { background: #ef4444; border-color: #ef4444; color: #fff; }
  .btn.paused { background: #f59e0b; border-color: #f59e0b; color: #fff; }
}
`;

export class UiPanel {
  private host: HTMLDivElement;
  private root: ShadowRoot;
  private el!: Record<string, HTMLElement>;
  private collapsed = false;
  private picker!: VoicePicker;
  private questionPicker!: VoicePicker;

  constructor(
    private settings: Settings,
    private cb: UiCallbacks,
    /** 指定すると、画面の右下に浮かべずにこの要素の中へ置く（Codex の読み上げページ用） */
    private container?: HTMLElement,
    /** 指定すると、チャット用の項目を隠して、対談記事用のパネルにする */
    private article?: ArticlePanel,
  ) {
    this.host = document.createElement('div');
    this.host.id = 'voicevox-bridge-root';
    this.root = this.host.attachShadow({ mode: 'open' });
    this.render();
    if (container) this.host.classList.add('embedded');
    if (article) this.host.classList.add('article');
    (container ?? document.body).appendChild(this.host);
  }

  private render(): void {
    const style = document.createElement('style');
    style.textContent = CSS + PICKER_CSS + `
      :host(.embedded) .panel { position: static; width: auto; box-shadow: none; }
      :host(.embedded) .chat-only { display: none; }
      :host(.article) .chat-only:not(.voice-row), :host(.article) .not-article { display: none; }
      .controls { display: grid; gap: 7px; }
      .controls[hidden], .btn[hidden] { display: none; }
      :host(.embedded) .picker { right: 16px; width: min(460px, calc(100vw - 32px)); }
    `;

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <div class="head" part="head">
        <span class="dot disconnected" id="dot"></span>
        <span class="title">VOICEVOX</span>
        <span id="conn" style="font-size:11px;opacity:.75">未接続</span>
      </div>
      <div class="body" id="body">
        <div class="row"><label id="voiceLabel" hidden></label><div class="slot" id="voiceSlot"></div></div>
        <div class="row chat-only voice-row" id="questionRow" title="自分の質問を「🔊 この質問を読む」で読むときの声">
          <label id="questionLabel">質問</label>
          <div class="slot" id="questionVoiceSlot"></div>
        </div>
        <div class="row">
          <label>話速</label>
          <input type="range" id="speed" min="0.5" max="2" step="0.05">
          <span class="val" id="speedVal"></span>
        </div>
        <div class="row">
          <label>音量</label>
          <input type="range" id="volume" min="0" max="2" step="0.05">
          <span class="val" id="volumeVal"></span>
        </div>
        <div class="row" title="文と文の間の無音。小さいほど箇条書きの移りが速くなります">
          <label>文間</label>
          <input type="range" id="gap" min="0" max="0.3" step="0.01">
          <span class="val" id="gapVal"></span>
        </div>
        <div class="controls" id="articleControls" hidden></div>
        <div class="row">
          <button class="btn fit not-article" id="toggle">🔊 ON</button>
          <button class="btn" id="pause" disabled title="今の文で止め、続きは「再開」で読みます">⏸ 一時停止</button>
          <button class="btn stop" id="stop">■ STOP</button>
        </div>
        <div class="row">
          <button class="btn" id="speakSel" title="ページ上で選択した部分だけを読み上げます">
            🔈 選択した部分を読む
          </button>
        </div>
        <div class="status" id="status"></div>
        <div id="desktopFollow" hidden>
          <button class="btn" id="desktopFollowToggle" aria-pressed="false">このチャットのデスクトップ返信も読む</button>
          <div class="status" id="desktopFollowStatus" hidden></div>
        </div>
        <details>
          <summary>詳細設定</summary>
          <div class="body" style="padding:6px 0 0">
            <div class="row"><label>コード</label>
              <select id="codeMode">
                <option value="skip">読まない</option>
                <option value="announce-once">最初の1回だけ伝える</option>
                <option value="announce">毎回あることを伝える</option>
                <option value="read">読む</option>
              </select></div>
            <div class="row"><label>URL</label>
              <select id="urlMode">
                <option value="skip">読まない</option>
                <option value="announce">あることだけ伝える</option>
                <option value="read">読む</option>
              </select></div>
            <div class="row"><label>表</label>
              <select id="tableMode">
                <option value="skip">読まない</option>
                <option value="announce">あることだけ伝える</option>
                <option value="read">読む</option>
              </select></div>
            <label class="chk" title="ファイル名やパスの中の _ - . / を読み上げます">
              <input type="checkbox" id="readSymbols">記号を読む（_ - . /）</label>
            <label class="chk chat-only"><input type="checkbox" id="readOnOpen">チャットを開いたら最新の回答を読む</label>
            <label class="chk not-article"><input type="checkbox" id="stopOnNew">新しい質問で読み上げ停止</label>
            <label class="chk chat-only" title="「▶ ここから続けて読む」のとき、間の質問も質問用の声で読みます">
              <input type="checkbox" id="contQuestions">続けて読むとき、質問も読む</label>
            <label class="chk chat-only" title="返答中に文章がしばらく出てこないとき、声で知らせます">
              <input type="checkbox" id="thinking">長考中は「考え中です」と知らせる</label>
            <div class="row chat-only"><label title="文章が止まってから「考え中です」と言うまでの秒数">考え中</label>
              <input type="number" id="thinkingSec" min="3" max="120" step="1" style="flex:none;width:52px">
              <span style="font-size:11px">秒たったら知らせる</span></div>
            <label class="chk"><input type="checkbox" id="debug">デバッグログ</label>
            <div class="row">
              <button class="btn" id="test">テスト発声</button>
              <button class="btn" id="reconnect">再接続</button>
            </div>
          </div>
        </details>
      </div>`;

    this.root.append(style, panel);

    const q = <T extends HTMLElement>(id: string) => this.root.getElementById(id) as T;
    this.el = {
      dot: q('dot'), conn: q('conn'), body: q('body'), voiceSlot: q('voiceSlot'),
      questionVoiceSlot: q('questionVoiceSlot'),
      speed: q('speed'), speedVal: q('speedVal'), volume: q('volume'),
      volumeVal: q('volumeVal'), gap: q('gap'), gapVal: q('gapVal'),
      toggle: q('toggle'), pause: q('pause'), stop: q('stop'),
      status: q('status'), codeMode: q('codeMode'), urlMode: q('urlMode'),
      desktopFollow: q('desktopFollow'), desktopFollowToggle: q('desktopFollowToggle'),
      desktopFollowStatus: q('desktopFollowStatus'),
      tableMode: q('tableMode'), stopOnNew: q('stopOnNew'), debug: q('debug'),
      readSymbols: q('readSymbols'), readOnOpen: q('readOnOpen'),
      contQuestions: q('contQuestions'), thinking: q('thinking'), thinkingSec: q('thinkingSec'),
      test: q('test'), reconnect: q('reconnect'), speakSel: q('speakSel'),
    };

    if (this.article) {
      const { guestLabel, hostLabel, controls } = this.article;
      q('voiceLabel').textContent = guestLabel;
      q('voiceLabel').hidden = false;
      q('questionLabel').textContent = hostLabel;
      q('questionRow').title = `${hostLabel}の言葉を読む声`;
      q('articleControls').hidden = false;
      q('articleControls').append(...controls);
    }

    this.root.querySelector('.head')!.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      this.el.body.classList.toggle('hidden', this.collapsed);
      panel.classList.toggle('mini', this.collapsed);
      this.picker.close();
      this.questionPicker.close();
    });

    this.el.toggle.addEventListener('click', () => this.cb.onToggleEnabled(!this.settings.enabled));
    this.el.stop.addEventListener('click', () => this.cb.onStop());
    this.el.pause.addEventListener('click', () => this.cb.onTogglePause());
    this.el.test.addEventListener('click', () => this.cb.onTestSpeak());
    // mousedown で選択が消える環境があるため、押す前の選択を保持する
    this.el.speakSel.addEventListener('mousedown', (e) => e.preventDefault());
    this.el.speakSel.addEventListener('click', () => this.cb.onSpeakSelection());
    this.el.reconnect.addEventListener('click', () => this.cb.onReconnect());
    this.el.desktopFollowToggle.addEventListener('click', () => this.cb.onToggleDesktopFollow?.());

    this.picker = new VoicePicker({
      root: this.root,
      host: this.host,
      loadIcon: this.cb.loadIcon,
      onSelect: (opt) =>
        this.cb.onChange({
          styleId: opt.styleId,
          speakerLabel: opt.label,
          recentStyleIds: pushRecent(this.settings.recentStyleIds, opt.styleId),
        }),
      onFavoritesChange: (favoriteSpeakers) => this.cb.onChange({ favoriteSpeakers }),
      onCollapsedChange: (collapsedPickerGroups) => this.cb.onChange({ collapsedPickerGroups }),
      onOpen: () => this.questionPicker.close(),
    });
    this.el.voiceSlot.appendChild(this.picker.element);

    // 自分の質問を読むときの声。選ばなければ回答と同じ声で読む
    this.questionPicker = new VoicePicker({
      root: this.root,
      host: this.host,
      loadIcon: this.cb.loadIcon,
      compact: true,
      emptyLabel: this.article ? '話し手と同じ声' : '回答と同じ声',
      onSelect: (opt) =>
        this.cb.onChange({
          questionStyleId: opt.styleId,
          recentStyleIds: pushRecent(this.settings.recentStyleIds, opt.styleId),
        }),
      onFavoritesChange: (favoriteSpeakers) => this.cb.onChange({ favoriteSpeakers }),
      onCollapsedChange: (collapsedPickerGroups) => this.cb.onChange({ collapsedPickerGroups }),
      onOpen: () => this.picker.close(),
    });
    this.el.questionVoiceSlot.appendChild(this.questionPicker.element);

    const range = (key: 'speedScale' | 'volumeScale', input: HTMLElement, out: HTMLElement): void => {
      input.addEventListener('input', () => {
        const v = Number((input as HTMLInputElement).value);
        out.textContent = v.toFixed(2);
        this.cb.onChange({ [key]: v } as Partial<Settings>);
      });
    };
    range('speedScale', this.el.speed, this.el.speedVal);
    range('volumeScale', this.el.volume, this.el.volumeVal);

    // 「文間」は postPhonemeLength（チャンク末尾の無音）を直接動かす
    this.el.gap.addEventListener('input', () => {
      const v = Number((this.el.gap as HTMLInputElement).value);
      this.el.gapVal.textContent = v.toFixed(2);
      this.cb.onChange({ postPhonemeLength: v });
    });

    for (const key of ['codeMode', 'urlMode', 'tableMode'] as const) {
      this.el[key].addEventListener('change', (e) => {
        this.cb.onChange({ [key]: (e.target as HTMLSelectElement).value } as Partial<Settings>);
      });
    }
    this.el.readOnOpen.addEventListener('change', (e) => {
      this.cb.onChange({ readOnOpen: (e.target as HTMLInputElement).checked });
    });
    this.el.readSymbols.addEventListener('change', (e) => {
      this.cb.onChange({ readSymbols: (e.target as HTMLInputElement).checked });
    });
    this.el.stopOnNew.addEventListener('change', (e) => {
      this.cb.onChange({ stopOnNewQuestion: (e.target as HTMLInputElement).checked });
    });
    this.el.contQuestions.addEventListener('change', (e) => {
      this.cb.onChange({ continuousReadsQuestions: (e.target as HTMLInputElement).checked });
    });
    this.el.thinking.addEventListener('change', (e) => {
      this.cb.onChange({ thinkingNotice: (e.target as HTMLInputElement).checked });
    });
    this.el.thinkingSec.addEventListener('change', (e) => {
      const v = Math.round(Number((e.target as HTMLInputElement).value));
      if (!Number.isFinite(v)) return;
      this.cb.onChange({ thinkingNoticeSeconds: Math.min(120, Math.max(3, v)) });
    });
    this.el.debug.addEventListener('change', (e) => {
      this.cb.onChange({ debug: (e.target as HTMLInputElement).checked });
    });
  }

  setSettings(s: Settings): void {
    this.settings = s;
    (this.el.speed as HTMLInputElement).value = String(s.speedScale);
    this.el.speedVal.textContent = s.speedScale.toFixed(2);
    (this.el.volume as HTMLInputElement).value = String(s.volumeScale);
    this.el.volumeVal.textContent = s.volumeScale.toFixed(2);
    (this.el.gap as HTMLInputElement).value = String(s.postPhonemeLength);
    this.el.gapVal.textContent = s.postPhonemeLength.toFixed(2);
    (this.el.codeMode as HTMLSelectElement).value = s.codeMode;
    (this.el.urlMode as HTMLSelectElement).value = s.urlMode;
    (this.el.tableMode as HTMLSelectElement).value = s.tableMode;
    (this.el.readSymbols as HTMLInputElement).checked = s.readSymbols;
    (this.el.readOnOpen as HTMLInputElement).checked = s.readOnOpen;
    (this.el.stopOnNew as HTMLInputElement).checked = s.stopOnNewQuestion;
    (this.el.contQuestions as HTMLInputElement).checked = s.continuousReadsQuestions;
    (this.el.thinking as HTMLInputElement).checked = s.thinkingNotice;
    (this.el.thinkingSec as HTMLInputElement).value = String(s.thinkingNoticeSeconds);
    (this.el.thinkingSec as HTMLInputElement).disabled = !s.thinkingNotice;
    (this.el.debug as HTMLInputElement).checked = s.debug;
    this.el.toggle.textContent = s.enabled ? '🔊 ON' : '🔇 OFF';
    this.el.toggle.classList.toggle('on', s.enabled);
    this.picker.setPrefs(s.recentStyleIds, s.favoriteSpeakers, s.collapsedPickerGroups);
    this.picker.setSelected(s.styleId);
    this.questionPicker.setPrefs(s.recentStyleIds, s.favoriteSpeakers, s.collapsedPickerGroups);
    this.questionPicker.setSelected(s.questionStyleId);
  }

  setSpeakers(options: StyleOption[], selectedId: number | null): void {
    this.picker.setOptions(options, selectedId);
    this.questionPicker.setOptions(options, this.settings.questionStyleId);
  }

  setDesktopFollow(available: boolean, active: boolean, status: string): void {
    this.el.desktopFollow.hidden = !available;
    this.el.desktopFollowToggle.setAttribute('aria-pressed', String(active));
    this.el.desktopFollowToggle.classList.toggle('on', active);
    this.el.desktopFollowStatus.hidden = !active;
    if (this.el.desktopFollowStatus.textContent !== status) this.el.desktopFollowStatus.textContent = status;
  }

  /** 再生の状態に合わせて一時停止ボタンを切り替える。読むものが無いときは押せない */
  setPlayback(s: PlaybackSnapshot): void {
    const btn = this.el.pause as HTMLButtonElement;
    btn.textContent = s.paused ? '▶ 再開' : '⏸ 一時停止';
    btn.classList.toggle('paused', s.paused);
    btn.disabled = s.idle && !s.paused;
  }

  setConnection(state: ConnectionState, text: string): void {
    this.el.dot.className = `dot ${state}`;
    this.el.conn.textContent = text;
    // 小さくした時はバージョン表示を隠すので、マウスを乗せると見えるようにしておく
    this.el.conn.parentElement!.title = `VOICEVOX ${text}`;
  }

  setStatus(text: string, isError = false): void {
    this.el.status.textContent = text;
    this.el.status.classList.toggle('err', isError);
  }

  /**
   * ChatGPT も Claude も SPA なので、ページ遷移で body ごと作り直されると
   * パネルが DOM から外れて消える。外れていたら付け直す。
   */
  ensureMounted(): void {
    if (!document.body.contains(this.host)) {
      (this.container ?? document.body).appendChild(this.host);
    }
  }

  destroy(): void {
    this.host.remove();
  }
}
