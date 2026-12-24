import { log, warn } from './logger';

/**
 * 別のタブを見ている間（裏のタブ）も、返答の表示と読み上げを進めるための部品。
 *
 * Chrome は裏のタブで次の 2 つを抑える。
 *   1. requestAnimationFrame を止める。
 *      Claude は届いた文章を描画に合わせて少しずつページへ出すので、
 *      返答が終わるまで文章が現れず、読み上げも始まらない。
 *   2. タイマーを 1 秒に 1 回、音の無いまま 5 分たつと 1 分に 1 回まで減らす。
 *
 * これとは別に、Claude 自身も裏のタブでは文章を約 5 秒ごとにまとめて出す（2026-12-24 に確認）。
 * そこには手を入れないので、読み始めは前面のときより最大 5 秒ほど遅れる。
 *
 * ここでは、抑えられない Worker の時計で拍を打ち、裏にいる間だけ
 * 待たされている描画の処理を代わりに動かす。前面にいる間は何もしない。
 */

/** 返答中の拍の間隔。文章が滞らず、重くもならない程度 */
const ACTIVE_BEAT_MS = 100;
/** 返答を待っていないときの拍の間隔 */
const IDLE_BEAT_MS = 1000;

type FrameWindow = Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'>;

/**
 * ページの requestAnimationFrame を包み、待っている処理を後から動かせるようにする。
 * 普段はブラウザ本来の動きのまま。番号も本来のものを返すので、取り消しも普通に効く。
 */
export function wrapAnimationFrames(win: FrameWindow, now: () => number = () => performance.now()): { flush: () => void } {
  const request = win.requestAnimationFrame.bind(win);
  const cancel = win.cancelAnimationFrame.bind(win);
  const pending = new Map<number, FrameRequestCallback>();

  win.requestAnimationFrame = (callback) => {
    const id = request((time) => {
      pending.delete(id);
      callback(time);
    });
    pending.set(id, callback);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    pending.delete(id);
    cancel(id);
  };

  return {
    flush: () => {
      // 動かした処理が次の描画を頼むことがある。それは次の拍に回す
      for (const [id, callback] of [...pending]) {
        // 先に動いた処理が取り消していたら動かさない
        if (!pending.delete(id)) continue;
        cancel(id);
        try {
          callback(now());
        } catch (e) {
          warn('Background', '描画の処理でエラー', e);
        }
      }
    },
  };
}

/** 裏のタブでも遅れない一回きりのタイマー。Worker が使えないページでは普通のタイマーで代える */
function createClock(): { after: (ms: number, cb: () => void) => void; stop: () => void } {
  let worker: Worker | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting: (() => void) | null = null;
  /** 今待っている合図の番号。先にタイマーが鳴ったあとで届く、古い Worker の合図を捨てるため */
  let turn = 0;

  const fire = () => {
    const cb = waiting;
    waiting = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    cb?.();
  };
  try {
    const url = URL.createObjectURL(
      new Blob(['onmessage = (e) => setTimeout(() => postMessage(e.data.turn), e.data.ms);'], { type: 'text/javascript' }),
    );
    worker = new Worker(url);
    worker.onmessage = (e) => {
      if (e.data === turn) fire();
    };
    worker.onerror = () => {
      log('Background', 'Worker が使えないので普通のタイマーで続ける');
      worker?.terminate();
      worker = null;
    };
  } catch {
    worker = null;
  }

  return {
    after: (ms, cb) => {
      waiting = cb;
      turn++;
      worker?.postMessage({ ms, turn });
      timer = setTimeout(fire, ms);
    },
    stop: () => {
      waiting = null;
      if (timer !== null) clearTimeout(timer);
      worker?.terminate();
      worker = null;
    },
  };
}

export type BackgroundTabDeps = {
  /** 返答を待っている、または受け取っている最中か */
  isActive: () => boolean;
  /** 裏にいる間、拍ごとに呼ぶ */
  onBeat: () => void;
  /** ページの描画の処理も代わりに動かすなら、そのページの window */
  pageWindow?: FrameWindow | null;
};

export function keepAliveInBackground(deps: BackgroundTabDeps): void {
  const frames = deps.pageWindow ? wrapAnimationFrames(deps.pageWindow) : null;
  let clock: ReturnType<typeof createClock> | null = null;

  const beat = () => {
    if (!clock) return;
    let active = false;
    try {
      active = deps.isActive();
      if (active) frames?.flush();
      deps.onBeat();
    } catch (e) {
      warn('Background', '裏のタブでの確認に失敗', e);
    }
    clock?.after(active ? ACTIVE_BEAT_MS : IDLE_BEAT_MS, beat);
  };
  const update = () => {
    if (document.hidden === (clock !== null)) return;
    if (document.hidden) {
      log('Background', '裏のタブになった');
      clock = createClock();
      beat();
    } else {
      log('Background', '前面に戻った');
      clock?.stop();
      clock = null;
    }
  };
  document.addEventListener('visibilitychange', update);
  update();
}
