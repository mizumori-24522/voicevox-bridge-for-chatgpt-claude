import { SpeechChunker } from '../chunker';
import { gmAvailable } from '../http';
import { IconCache } from '../icon-cache';
import { log, setDebug, warn } from '../logger';
import { getSelectionFragment, syncReadButtons } from '../message-actions';
import { PlaybackQueue } from '../playback-queue';
import { loadSettings, saveSettings, type Settings } from '../settings';
import { DEFAULT_SANITIZE_OPTIONS, extractSpeechText, type SanitizeOptions } from '../speech-sanitizer';
import { UiPanel } from '../ui';
import { describeError, flattenStyles, resolveStyle, VoicevoxClient, type StyleOption } from '../voicevox-client';
import { GUEST_LABEL, HOST_LABEL, readDialogue, speechOf, type DialogueRole } from './dialogue';
import { ArticleReader } from './reader';
import type { ArticleSite } from './sites';

const POSITION_KEY = 'cvb.article.position';
const READING_ATTR = 'data-cvb-reading';
const PAGE_CSS = `
[${READING_ATTR}] { background: rgba(34,197,94,.16); box-shadow: 0 0 0 8px rgba(34,197,94,.16); border-radius: 2px; }
`;
const BUTTON_CSS = `
[data-cvb-read-btn="here"] { top: -24px; right: 0; background: #fff; color: #1b1b1b; }
[data-cvb-read-btn="here"]:hover { background: #dcfce7; }
`;
/** 聞き手の声をまだ選んでいないときの候補。話し手と違うキャラを使う */
const HOST_VOICES = ['東北イタコ', '四国めたん'];

/** 対談記事のページで、聞き手と話し手を別々の声で読む */
export function runArticle(site: ArticleSite): void {
  const lines = readDialogue(site);
  const guests = [...new Set(lines.filter(({ role }) => role === 'guest').map(({ speaker }) => speaker))];
  if (!guests.length) {
    log('Article', '話し手の名前が見つからないので、何も出しません');
    return;
  }

  let settings: Settings = loadSettings();
  setDebug(settings.debug);
  const client = new VoicevoxClient(settings.engineOrigin);
  const icons = new IconCache(client);
  let styleOptions: StyleOption[] = [];
  let problem = '';
  let current: number | null = null;

  const queue = new PlaybackQueue({
    client,
    getStyleId: () => settings.styleId,
    getParams: () => ({
      speedScale: settings.speedScale,
      volumeScale: settings.volumeScale,
      pitchScale: settings.pitchScale,
      intonationScale: settings.intonationScale,
      prePhonemeLength: settings.prePhonemeLength,
      postPhonemeLength: settings.postPhonemeLength,
      pauseLengthScale: settings.pauseLengthScale,
    }),
    onError: (message) => {
      problem = message;
      reader.stop();
      if (message.includes('接続')) void connect();
    },
    onStateChange: (state) => {
      if (state.idle && reader.finish()) savePosition(null);
      ui.setPlayback(state);
      renderStatus();
    },
  });

  const reader = new ArticleReader(lines, {
    queue,
    chunksOf: (line) => chunksOf(speechOf(line, sanitizeOptions())),
    styleOf,
    readsNarration: () => settings.readNarration,
    onLine: (index) => {
      showReading(index);
      if (index !== null) savePosition(index);
    },
  });

  const startButton = button('▶ 最初から読む', () => {
    readFrom(settings.readNarration ? 0 : lines.findIndex(({ role }) => role !== 'narration'));
  });
  const resumeButton = button('続きから読む', () => readFrom(loadPosition() ?? 0));
  const narration = document.createElement('label');
  narration.className = 'chk';
  const narrationBox = document.createElement('input');
  narrationBox.type = 'checkbox';
  narrationBox.checked = settings.readNarration;
  narrationBox.addEventListener('change', () => update({ readNarration: narrationBox.checked }));
  narration.append(narrationBox, `前書きと見出しも読む（${HOST_LABEL}の声）`);
  const starts = document.createElement('div');
  starts.className = 'row';
  starts.append(startButton, resumeButton);

  const ui = new UiPanel(settings, {
    onToggleEnabled: () => {},
    onStop: stop,
    onTogglePause: () => (queue.snapshot.paused ? queue.resume() : queue.pause()),
    onReconnect: () => void connect(),
    onTestSpeak: () => {
      stop();
      queue.enqueue(`${HOST_LABEL}の声です。`, () => styleOf('host'));
      queue.enqueue(`${GUEST_LABEL}の声です。`, () => styleOf('guest'), { leadSilence: 0.4 });
    },
    onSpeakSelection: speakSelection,
    loadIcon: (styleId) => icons.icon(styleId),
    onChange: update,
  }, undefined, {
    guestLabel: guests.length === 1 ? guests[0] : GUEST_LABEL,
    hostLabel: HOST_LABEL,
    controls: [starts, narration],
  });

  function button(label: string, onClick: () => void): HTMLButtonElement {
    const element = document.createElement('button');
    element.className = 'btn';
    element.textContent = label;
    element.addEventListener('click', onClick);
    return element;
  }

  function update(patch: Partial<Settings>): void {
    settings = { ...settings, ...patch };
    saveSettings(settings);
    setDebug(settings.debug);
    ui.setSettings(settings);
  }

  function sanitizeOptions(): SanitizeOptions {
    return {
      ...DEFAULT_SANITIZE_OPTIONS,
      urlMode: settings.urlMode,
      codeMode: settings.codeMode,
      tableMode: settings.tableMode,
      readSymbols: settings.readSymbols,
    };
  }

  function chunksOf(text: string): string[] {
    const chunker = new SpeechChunker({
      minimumChunkLength: settings.minimumChunkLength,
      preferredChunkLength: settings.preferredChunkLength,
      maximumChunkLength: settings.maximumChunkLength,
    });
    chunker.append(text);
    return chunker.take(true);
  }

  function styleOf(role: DialogueRole): number | undefined {
    return (role === 'guest' ? settings.styleId : settings.questionStyleId) ?? undefined;
  }

  function readFrom(index: number): void {
    problem = '';
    if (!styleOptions.length) {
      problem = 'VOICEVOX を起動して「再接続」を押してください';
      renderStatus();
      return;
    }
    if (!reader.start(Math.max(index, 0))) problem = '読み上げる内容がありません';
    renderStatus();
  }

  function stop(): void {
    problem = '';
    reader.stop();
    renderStatus();
  }

  function speakSelection(): void {
    const fragment = getSelectionFragment();
    if (!fragment) {
      ui.setStatus('先に読みたい部分を選択してください', true);
      return;
    }
    stop();
    const holder = document.createElement('div');
    holder.append(fragment);
    for (const chunk of chunksOf(extractSpeechText(holder, sanitizeOptions()))) queue.enqueue(chunk);
  }

  function renderStatus(): void {
    const { paused, idle } = queue.snapshot;
    const saved = loadPosition();
    resumeButton.hidden = saved === null || reader.reading;
    if (saved !== null) resumeButton.title = `${lines[saved].speaker}（${saved + 1}／${lines.length} 段落目）から読みます`;
    if (problem) ui.setStatus(problem, true);
    else if (idle) ui.setStatus('');
    else if (current === null) ui.setStatus(paused ? '一時停止中' : '読み上げ中');
    else ui.setStatus(`${paused ? '一時停止中' : '読み上げ中'}：${lines[current].speaker}（${current + 1}／${lines.length}）`);
  }

  /** 読んでいる段落に印を付け、画面に出す。自分で別の場所を見ているときは、画面を動かさない */
  function showReading(index: number | null): void {
    const before = current === null ? null : lines[current].el;
    const wasVisible = !before || isVisible(before);
    before?.removeAttribute(READING_ATTR);
    current = index;
    if (index === null) return;
    const { el } = lines[index];
    el.setAttribute(READING_ATTR, '');
    if (wasVisible && !isFullyVisible(el)) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function loadPosition(): number | null {
    try {
      const saved = JSON.parse(localStorage.getItem(POSITION_KEY) ?? 'null') as { path: string; index: number } | null;
      return saved?.path === location.pathname && lines[saved.index] ? saved.index : null;
    } catch {
      return null;
    }
  }

  function savePosition(index: number | null): void {
    try {
      if (index === null) localStorage.removeItem(POSITION_KEY);
      else localStorage.setItem(POSITION_KEY, JSON.stringify({ path: location.pathname, index }));
    } catch {
      /* 覚えられなくても読み上げはできる */
    }
  }

  async function connect(): Promise<void> {
    ui.setConnection('connecting', '接続中…');
    try {
      const [version, speakers] = await Promise.all([client.version(), client.speakers()]);
      styleOptions = flattenStyles(speakers);
      icons.setOptions(styleOptions);
      const guest = resolveStyle(styleOptions, settings.styleId);
      const others = styleOptions.filter(({ speakerUuid }) => speakerUuid !== guest?.speakerUuid);
      const host = styleOptions.find(({ styleId }) => styleId === settings.questionStyleId)
        ?? resolveStyle(others, null, HOST_VOICES) ?? guest;
      update({ styleId: guest?.styleId ?? null, speakerLabel: guest?.label ?? '', questionStyleId: host?.styleId ?? null });
      ui.setSpeakers(styleOptions, settings.styleId);
      ui.setConnection('connected', `v${version}`);
      problem = guest ? '' : '話者が見つかりません';
    } catch (e) {
      warn('VOICEVOX', 'connect failed', e);
      styleOptions = [];
      ui.setConnection('disconnected', '未接続');
      problem = `${describeError(e)}。VOICEVOXを起動してください`;
    }
    renderStatus();
  }

  const style = document.createElement('style');
  style.textContent = PAGE_CSS;
  document.head.append(style);
  syncReadButtons(
    lines.map(({ el }) => el),
    'here',
    (el) => readFrom(lines.findIndex((line) => line.el === el)),
    { css: BUTTON_CSS },
  );
  ui.setSettings(settings);
  renderStatus();
  if (!gmAvailable()) warn('Article', 'GM_xmlhttpRequest が使えません。fetch へフォールバックします（CORSに注意）');
  void connect();
  log('Article', `${site.label}: ${lines.length} 段落、話し手 ${guests.join('・')}`);
}

function isVisible(el: Element): boolean {
  const { top, bottom } = el.getBoundingClientRect();
  return bottom > 0 && top < window.innerHeight;
}

function isFullyVisible(el: Element): boolean {
  const { top, bottom } = el.getBoundingClientRect();
  return top >= 0 && bottom <= window.innerHeight;
}
