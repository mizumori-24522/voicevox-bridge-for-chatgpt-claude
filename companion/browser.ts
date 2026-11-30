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
type Message = { type: 'progress' | 'answer'; text: string };
type SessionEvent = Message | { type: 'question' };

/** 会話の選び方。AUTO はいちばん新しく動いた会話を自動で追う */
const AUTO = 'auto';
const CHOICE_KEY = 'cvb.codex.choice';
const MESSAGE_LIMIT = 12;
const TAB_CHANNEL = 'cvb-codex-panel';
const sessionSelect = document.querySelector<HTMLSelectElement>('#session')!;
const refreshButton = document.querySelector<HTMLButtonElement>('#refresh')!;
const enableAudioButton = document.querySelector<HTMLButtonElement>('#enable-audio')!;
const takeOverButton = document.querySelector<HTMLButtonElement>('#take-over')!;
const sessionStatus = document.querySelector('#session-status')!;
const messages = document.querySelector('#messages')!;
const empty = document.querySelector<HTMLElement>('#empty')!;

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
let cursorRequest: AbortController | undefined;
let stream: EventSource | undefined;
let engineReady = false;
let connectingEngine = false;
let audioReady = navigator.userActivation?.hasBeenActive ?? false;
let pendingSpeech: string[] = [];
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
    renderPlayback();
  },
  onStateChange: () => renderPlayback(),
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
  else ui.setStatus(`${state.speaking ? '読み上げ中' : '合成中'}（待ち ${state.queued}）`);
}

function stopSpeech(): void {
  pendingSpeech = [];
  playbackError = '';
  queue.stopAll();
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

function speak(markdown: string): void {
  const text = sanitizeMarkdown(markdown, {
    ...DEFAULT_SANITIZE_OPTIONS,
    urlMode: settings.urlMode,
    codeMode: settings.codeMode,
    tableMode: settings.tableMode,
    readSymbols: settings.readSymbols,
  });
  if (!text) return;
  pendingSpeech.push(text);
  if (pendingSpeech.length > MESSAGE_LIMIT) pendingSpeech.shift();
  flushSpeech();
}

function flushSpeech(): void {
  if (!engineReady || !audioReady || !pendingSpeech.length) return;
  const chunker = new SpeechChunker({
    minimumChunkLength: settings.minimumChunkLength,
    preferredChunkLength: settings.preferredChunkLength,
    maximumChunkLength: settings.maximumChunkLength,
  });
  playbackError = '';
  for (const text of pendingSpeech) {
    chunker.append(text);
    for (const chunk of chunker.take(true)) queue.enqueue(chunk);
  }
  pendingSpeech = [];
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

function displayMessage(message: Message): void {
  const item = document.createElement('li');
  const label = document.createElement('div');
  label.className = 'message-label';
  const kind = message.type === 'progress' ? '進捗' : '最終回答';
  label.textContent = choice === AUTO && followed ? `${kind} · ${followed.title}` : kind;
  const body = document.createElement('p');
  body.className = 'message-text';
  body.textContent = message.text;
  item.append(label, body);
  messages.prepend(item);
  if (messages.childElementCount > MESSAGE_LIMIT) messages.lastElementChild?.remove();
  empty.hidden = true;
}

function handleBatch(data: string): void {
  const { events } = JSON.parse(data) as { events: SessionEvent[] };
  for (const item of events) {
    if (item.type === 'question') {
      if (settings.stopOnNewQuestion) stopSpeech();
    } else {
      displayMessage(item);
      if (settings.enabled) speak(item.text);
    }
  }
}

function closeStream(): void {
  cursorRequest?.abort();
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

/** 選んだ会話（または自動追従）の新しい進捗と回答を受け取り始める */
async function startSession(next: string): Promise<void> {
  closeStream();
  stopSpeech();
  choice = next;
  followed = undefined;
  saveChoice(next);
  showAudioPrompt();
  messages.replaceChildren();
  empty.hidden = false;
  empty.textContent = next ? '新しい進捗や回答を待っています。' : '会話を選ぶと、ここに新しい進捗や回答が表示されます。';
  if (suspended) return;
  sessionStatus.textContent = next ? '会話に接続しています…' : '読み上げる会話を選んでください。';
  if (!next) return;

  if (next === AUTO) {
    const source = new EventSource('/api/follow/events');
    watchStream(source, () => followingLabel(followed));
    source.addEventListener('session', (event: MessageEvent<string>) => {
      if (stream !== source) return;
      followed = (JSON.parse(event.data) as Session | null) ?? undefined;
      sessionStatus.textContent = followingLabel(followed);
    });
    return;
  }

  const session = sessions.find(({ id }) => id === next);
  followed = session;
  const request = new AbortController();
  cursorRequest = request;
  const path = `/api/sessions/${encodeURIComponent(next)}`;
  try {
    const response = await fetch(`${path}/cursor`, { signal: request.signal });
    if (!response.ok) throw new Error('cursor');
    const { cursor } = await response.json() as { cursor: number };
    if (request.signal.aborted) return;

    const source = new EventSource(`${path}/events?cursor=${cursor}`);
    watchStream(source, () => '監視中。Codex でいつもどおり質問できます。');
    source.addEventListener('session-missing', () => {
      if (stream !== source) return;
      source.close();
      sessionStatus.textContent = '会話を取得できません。別の会話を選んでください。';
    });
  } catch {
    if (!request.signal.aborted) sessionStatus.textContent = '会話を開けませんでした。「更新」で再試行できます。';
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
refreshButton.addEventListener('click', () => void refreshSessions(true));
document.addEventListener('click', enableAudio, { capture: true });
window.addEventListener('focus', () => void refreshSessions());
window.setInterval(() => {
  if (!document.hidden && document.activeElement !== sessionSelect) void refreshSessions();
}, 10000);

ui.setSettings(settings);
void connectVoice();
void refreshSessions();
