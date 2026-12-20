import { SpeechChunker } from '../src/chunker';
import { IconCache } from '../src/icon-cache';
import { setDebug } from '../src/logger';
import { getSelectionFragment } from '../src/message-actions';
import { PlaybackQueue } from '../src/playback-queue';
import { loadSettings, saveSettings, type Settings } from '../src/settings';
import { DEFAULT_SANITIZE_OPTIONS, sanitizeMarkdown } from '../src/speech-sanitizer';
import { UiPanel } from '../src/ui';
import { flattenStyles, resolveStyle, VoicevoxClient } from '../src/voicevox-client';
import './style.css';

type Session = { id: string; title: string; project: string };
/** offset は会話の記録の中での位置。並び順と、過去と新着の重なりの見分けに使う */
type SessionEvent = { type: 'question' | 'progress' | 'answer'; text: string; offset: number; at: string | null };
type History = { events: SessionEvent[]; before: number | null; cursor: number };
/** 読み上げ待ちの一件。offset があれば、一覧のどれを読んでいるかを示せる */
type Utterance = { text: string; sessionId?: string; offset?: number };

/** 会話の選び方。AUTO はいちばん新しく動いた会話を自動で追う */
const AUTO = 'auto';
const CHOICE_KEY = 'cvb.codex.choice';
/** 音声を有効にする前などに溜めておく読み上げの上限（件） */
const WAITING_LIMIT = 12;
const KIND_LABELS = { question: 'あなたの質問', progress: '進捗', answer: '最終回答' };
const TAB_CHANNEL = 'cvb-codex-panel';
const sessionSelect = document.querySelector<HTMLSelectElement>('#session')!;
const refreshButton = document.querySelector<HTMLButtonElement>('#refresh')!;
const enableAudioButton = document.querySelector<HTMLButtonElement>('#enable-audio')!;
const takeOverButton = document.querySelector<HTMLButtonElement>('#take-over')!;
const sessionStatus = document.querySelector('#session-status')!;
const messages = document.querySelector('#messages')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const olderButton = document.querySelector<HTMLButtonElement>('#older')!;

let settings = loadSettings();
setDebug(settings.debug);
let sessions: Session[] = [];
/** 選んでいる会話の ID、AUTO、または未選択の '' */
let choice = '';
/** いま読み上げている会話（自動追従では切り替わる） */
let followed: Session | undefined;
let restored = false;
/** 別のタブに読み上げを譲って休んでいる */
let suspended = false;
let refreshing = false;
let historyRequest: AbortController | undefined;
/** 一覧に出しているメッセージ（followed の会話のもの）。キーは offset */
const entries = new Map<number, { event: SessionEvent; item: HTMLLIElement }>();
/** 一覧より前のメッセージを取り出す位置。もう無ければ null */
let olderFrom: number | null = null;
let stream: EventSource | undefined;
let engineReady = false;
let connectingEngine = false;
let audioReady = navigator.userActivation?.hasBeenActive ?? false;
let pendingSpeech: Utterance[] = [];
/** いま読んでいるメッセージ */
let current: Utterance | undefined;
let playbackError = '';

const client = new VoicevoxClient(`${location.origin}/voicevox`);
const icons = new IconCache(client);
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
    playbackError = message;
    pendingSpeech = [];
    renderPlayback();
  },
  onStateChange: () => {
    renderPlayback();
    flushSpeech();
  },
});

const ui = new UiPanel(settings, {
  onToggleEnabled: (enabled) => {
    updateSettings({ enabled });
    if (!enabled) stopSpeech();
  },
  onStop: stopSpeech,
  onTogglePause: () => (queue.snapshot.paused ? queue.resume() : queue.pause()),
  onReconnect: () => void connectVoice(),
  onTestSpeak: () => {
    if (engineReady) speak('ボイスボックス接続テストです。');
    else ui.setStatus('VOICEVOX を起動して「再接続」を押してください。', true);
  },
  onSpeakSelection: () => {
    const fragment = getSelectionFragment();
    if (!fragment?.textContent?.trim()) {
      ui.setStatus('先に読みたい部分を選択してください。', true);
      return;
    }
    stopSpeech();
    speak(fragment.textContent);
  },
  onChange: updateSettings,
  loadIcon: (styleId) => icons.icon(styleId),
}, document.querySelector<HTMLElement>('#audio-panel')!);

function updateSettings(patch: Partial<Settings>): void {
  settings = { ...settings, ...patch };
  saveSettings(settings);
  setDebug(settings.debug);
  ui.setSettings(settings);
  showAudioPrompt();
}

function renderPlayback(): void {
  const state = queue.snapshot;
  ui.setPlayback(state);
  if (playbackError) ui.setStatus(playbackError, true);
  else if (state.paused) ui.setStatus(`一時停止中（待ち ${state.queued}）`);
  else if (state.idle) ui.setStatus('');
  else ui.setStatus(`${state.speaking ? '読み上げ中' : '合成中'}（待ち ${state.queued}）${pendingSpeech.length ? `・あと ${pendingSpeech.length} 件` : ''}`);
}

function stopSpeech(): void {
  pendingSpeech = [];
  playbackError = '';
  queue.stopAll();
  markCurrent(undefined);
}

async function connectVoice(): Promise<void> {
  if (connectingEngine) return;
  connectingEngine = true;
  ui.setConnection('connecting', '接続中…');
  try {
    const [version, speakers] = await Promise.all([client.version(), client.speakers()]);
    const options = flattenStyles(speakers);
    const chosen = resolveStyle(options, settings.styleId, ['東北イタコ', '中国うさぎ']);
    icons.setOptions(options);
    ui.setSpeakers(options, chosen?.styleId ?? null);
    updateSettings({ styleId: chosen?.styleId ?? null, speakerLabel: chosen?.label ?? '' });
    engineReady = chosen !== null;
    playbackError = engineReady ? '' : '話者が見つかりません。';
    ui.setConnection('connected', `v${version}`);
    flushSpeech();
  } catch {
    engineReady = false;
    ui.setConnection('disconnected', '未接続');
    playbackError = 'VOICEVOX を起動して「再接続」を押してください。';
  } finally {
    connectingEngine = false;
    renderPlayback();
  }
}

function speak(markdown: string, source: Omit<Utterance, 'text'> = {}): void {
  const text = sanitizeMarkdown(markdown, {
    ...DEFAULT_SANITIZE_OPTIONS,
    urlMode: settings.urlMode,
    codeMode: settings.codeMode,
    tableMode: settings.tableMode,
    readSymbols: settings.readSymbols,
  });
  if (!text) return;
  pendingSpeech.push({ ...source, text });
  // 音を出せない間に溜まりすぎた分だけ、古いものから捨てる
  if (!(engineReady && audioReady) && pendingSpeech.length > WAITING_LIMIT) pendingSpeech.shift();
  flushSpeech();
}

/** 前のメッセージを読み終えていたら、次の一件を読み始める */
function flushSpeech(): void {
  if (!engineReady || !audioReady || !queue.snapshot.idle) return;
  const next = pendingSpeech.shift();
  markCurrent(next);
  if (!next) return;
  const chunker = new SpeechChunker({
    minimumChunkLength: settings.minimumChunkLength,
    preferredChunkLength: settings.preferredChunkLength,
    maximumChunkLength: settings.maximumChunkLength,
  });
  playbackError = '';
  chunker.append(next.text);
  for (const chunk of chunker.take(true)) queue.enqueue(chunk);
}

/** いま読んでいるメッセージに、一覧で印を付ける */
function markCurrent(next: Utterance | undefined): void {
  current = next;
  for (const [offset, { item }] of entries) {
    item.classList.toggle('speaking', next?.sessionId === followed?.id && next?.offset === offset);
  }
}

/** 選んだメッセージを読む。toLatest なら、そこから最新まで順に続ける */
function readFrom(offset: number, toLatest: boolean): void {
  if (!engineReady) {
    ui.setStatus('VOICEVOX を起動して「再接続」を押してください。', true);
    return;
  }
  stopSpeech();
  const targets = toLatest
    ? [...entries.keys()].filter((key) => key >= offset).sort((x, y) => x - y)
    : [offset];
  for (const key of targets) {
    const event = entries.get(key)?.event;
    if (event && event.type !== 'question') speak(event.text, { sessionId: followed?.id, offset: key });
  }
}

function showAudioPrompt(): void {
  enableAudioButton.hidden = !choice || suspended || audioReady || !settings.enabled;
}

function loadChoice(): string {
  try {
    return localStorage.getItem(CHOICE_KEY) ?? AUTO;
  } catch {
    return AUTO;
  }
}

function saveChoice(value: string): void {
  try {
    localStorage.setItem(CHOICE_KEY, value);
  } catch {
    /* 保存できなくても、このタブでは動く */
  }
}

function followingLabel(session: Session | undefined): string {
  if (!session) return '自動で追っています。Codex デスクトップで会話を始めると読み上げます。';
  const name = session.project ? `${session.title} · ${session.project}` : session.title;
  return `自動で追っています：${name}`;
}

function enableAudio(): void {
  if (audioReady || navigator.userActivation?.hasBeenActive === false) return;
  audioReady = true;
  showAudioPrompt();
  flushSpeech();
}

function formatTime(at: string | null): string {
  const date = at ? new Date(at) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString('ja-JP', {
    ...(today ? {} : { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit',
  });
}

function actionButton(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'message-action';
  button.textContent = label;
  button.title = title;
  button.addEventListener('click', onClick);
  return button;
}

/** 一覧へ、新しいものが上になる位置に入れる。すでにあれば何もしない */
function displayMessage(event: SessionEvent): void {
  if (!event.text || entries.has(event.offset)) return;
  const item = document.createElement('li');
  item.className = event.type;
  const label = document.createElement('div');
  label.className = 'message-label';
  label.textContent = [KIND_LABELS[event.type], formatTime(event.at)].filter(Boolean).join(' · ');
  const body = document.createElement('p');
  body.className = 'message-text clamped';
  body.textContent = event.text;
  const actions = document.createElement('div');
  actions.className = 'message-actions';
  if (event.type !== 'question') {
    actions.append(
      actionButton('▶ 読む', 'このメッセージだけを読みます', () => readFrom(event.offset, false)),
      actionButton('▶ ここから続けて読む', 'このメッセージから最新まで、順に読みます', () => readFrom(event.offset, true)),
    );
  }
  item.append(label, body, actions);

  const newer = [...entries.keys()].filter((key) => key > event.offset);
  const above = newer.length ? entries.get(Math.min(...newer))!.item : null;
  if (above) above.after(item);
  else messages.prepend(item);
  entries.set(event.offset, { event, item });
  empty.hidden = true;

  if (body.scrollHeight > body.clientHeight + 1) {
    const toggle = actionButton('全文を見る', '長いメッセージを全部表示します', () => {
      toggle.textContent = body.classList.toggle('clamped') ? '全文を見る' : 'たたむ';
    });
    actions.append(toggle);
  }
}

function clearMessages(): void {
  historyRequest?.abort();
  entries.clear();
  messages.replaceChildren();
  olderFrom = null;
  olderButton.hidden = true;
  empty.hidden = false;
}

/** 過去のメッセージを一覧に足す（読み上げはしない）。before を省くと最新から */
async function loadHistory(id: string, before?: number): Promise<History | null> {
  historyRequest?.abort();
  const request = new AbortController();
  historyRequest = request;
  olderButton.disabled = true;
  try {
    const query = before === undefined ? '' : `?before=${before}`;
    const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/history${query}`, { signal: request.signal });
    if (!response.ok) throw new Error('history');
    const history = await response.json() as History;
    if (request.signal.aborted) return null;
    const known = entries.size > 0 && before === undefined ? Math.min(...entries.keys()) : Infinity;
    // つなぎ直しのときは、すでにさかのぼった位置を戻さない
    const rewinds = history.events.length > 0 && history.events[0].offset > known && olderFrom !== null;
    for (const event of history.events) displayMessage(event);
    if (!rewinds) olderFrom = history.before;
    olderButton.hidden = olderFrom === null;
    markCurrent(current);
    return history;
  } finally {
    if (historyRequest === request) olderButton.disabled = false;
  }
}

function handleBatch(data: string): void {
  const { events } = JSON.parse(data) as { events: SessionEvent[] };
  for (const event of events) {
    displayMessage(event);
    if (event.type === 'question') {
      if (settings.stopOnNewQuestion) stopSpeech();
    } else if (settings.enabled) {
      speak(event.text, { sessionId: followed?.id, offset: event.offset });
    }
  }
}

function closeStream(): void {
  historyRequest?.abort();
  stream?.close();
  stream = undefined;
}

function watchStream(source: EventSource, connectedText: () => string): void {
  stream = source;
  source.onopen = () => {
    if (stream === source) sessionStatus.textContent = connectedText();
  };
  source.addEventListener('batch', (event: MessageEvent<string>) => {
    if (stream === source) handleBatch(event.data);
  });
  source.onerror = () => {
    if (stream !== source) return;
    sessionStatus.textContent = source.readyState === EventSource.CLOSED
      ? '会話への接続が切れました。「更新」で再接続できます。'
      : '接続が切れました。再接続しています…';
  };
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function showHistoryError(error: unknown): void {
  if (!isAbort(error)) sessionStatus.textContent = '過去のメッセージを取得できませんでした。新しいメッセージは読み上げます。';
}

/** 選んだ会話（または自動追従）の新しい進捗と回答を受け取り始める */
async function startSession(next: string): Promise<void> {
  closeStream();
  stopSpeech();
  choice = next;
  followed = undefined;
  saveChoice(next);
  showAudioPrompt();
  clearMessages();
  empty.textContent = next ? 'まだメッセージはありません。' : '会話を選ぶと、ここにメッセージが表示されます。';
  if (suspended) return;
  sessionStatus.textContent = next ? '会話に接続しています…' : '読み上げる会話を選んでください。';
  if (!next) return;

  if (next === AUTO) {
    const source = new EventSource('/api/follow/events');
    watchStream(source, () => followingLabel(followed));
    source.addEventListener('session', (event: MessageEvent<string>) => {
      if (stream !== source) return;
      const next = (JSON.parse(event.data) as Session | null) ?? undefined;
      if (next?.id !== followed?.id) clearMessages();
      followed = next;
      sessionStatus.textContent = followingLabel(followed);
      if (followed) void loadHistory(followed.id).catch(showHistoryError);
    });
    return;
  }

  const session = sessions.find(({ id }) => id === next);
  followed = session;
  const path = `/api/sessions/${encodeURIComponent(next)}`;
  try {
    const history = await loadHistory(next);
    if (!history) return;

    const source = new EventSource(`${path}/events?cursor=${history.cursor}`);
    watchStream(source, () => '監視中。Codex でいつもどおり質問できます。');
    source.addEventListener('session-missing', () => {
      if (stream !== source) return;
      source.close();
      sessionStatus.textContent = '会話を取得できません。別の会話を選んでください。';
    });
  } catch (error) {
    if (!isAbort(error)) sessionStatus.textContent = '会話を開けませんでした。「更新」で再試行できます。';
  }
}

async function refreshSessions(retrySelected = false): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  refreshButton.disabled = true;
  try {
    const response = await fetch('/api/sessions');
    if (!response.ok) throw new Error('sessions');
    ({ sessions } = await response.json() as { sessions: Session[] });
    const pinned = choice && choice !== AUTO ? followed : undefined;
    if (pinned && !sessions.some(({ id }) => id === pinned.id)) sessions.push(pinned);
    sessionSelect.replaceChildren(new Option('自動：いちばん新しく動いた会話', AUTO));
    for (const { title, project, id } of sessions) {
      sessionSelect.add(new Option(project ? `${title} · ${project}` : title, id));
    }
    sessionSelect.add(new Option('読み上げない', ''));
    sessionSelect.disabled = false;
    if (!restored) {
      restored = true;
      const saved = loadChoice();
      const known = saved === AUTO || saved === '' || sessions.some(({ id }) => id === saved);
      void startSession(known ? saved : AUTO);
    } else if (retrySelected && choice && (!stream || stream.readyState === EventSource.CLOSED)) {
      void startSession(choice);
    }
    sessionSelect.value = choice;
  } catch {
    if (!choice) sessionStatus.textContent = '会話の一覧を取得できませんでした。「更新」で再試行できます。';
  } finally {
    refreshing = false;
    refreshButton.disabled = false;
  }
}

sessionSelect.addEventListener('change', () => {
  enableAudio();
  void startSession(sessionSelect.value);
});

/**
 * 同じパネルを二つのタブで開くと、同じ回答を二重に読み上げてしまう。
 * 後から開いたタブ（または「このタブで読む」を押したタブ）が読み上げを引き継ぎ、ほかのタブは休む。
 */
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel(TAB_CHANNEL) : undefined;

function suspend(): void {
  suspended = true;
  closeStream();
  stopSpeech();
  takeOverButton.hidden = false;
  showAudioPrompt();
  sessionStatus.textContent = '別のタブで読み上げています。このタブは休止中です。';
}

function takeOver(): void {
  tabs?.postMessage('take-over');
  if (!suspended) return;
  suspended = false;
  takeOverButton.hidden = true;
  enableAudio();
  void startSession(choice);
}

tabs?.addEventListener('message', (event) => {
  if (event.data === 'take-over' && !suspended) suspend();
});
takeOverButton.addEventListener('click', takeOver);
tabs?.postMessage('take-over');
olderButton.addEventListener('click', () => {
  if (followed && olderFrom !== null) void loadHistory(followed.id, olderFrom).catch(showHistoryError);
});
refreshButton.addEventListener('click', () => void refreshSessions(true));
document.addEventListener('click', enableAudio, { capture: true });
window.addEventListener('focus', () => void refreshSessions());
window.setInterval(() => {
  if (!document.hidden && document.activeElement !== sessionSelect) void refreshSessions();
}, 10000);

ui.setSettings(settings);
void connectVoice();
void refreshSessions();
