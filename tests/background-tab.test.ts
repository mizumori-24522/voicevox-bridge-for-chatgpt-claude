import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepAliveInBackground, wrapAnimationFrames } from '../src/background-tab';
import { ChatObserver } from '../src/observer';
import { DEFAULT_CHUNKER_OPTIONS } from '../src/chunker';
import { DEFAULT_SANITIZE_OPTIONS } from '../src/speech-sanitizer';
import { ClaudeAdapter } from '../src/sites/claude';

/** 描画の順番を手で進められる window。runNative を呼ばなければ、描画の止まった裏のタブと同じ */
function fakeWindow() {
  let next = 0;
  const native = new Map<number, FrameRequestCallback>();
  const win = {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      native.set(++next, cb);
      return next;
    },
    cancelAnimationFrame: (id: number) => void native.delete(id),
  };
  const runNative = () => {
    const cbs = [...native.values()];
    native.clear();
    for (const cb of cbs) cb(0);
  };
  return { win, runNative };
}

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  setHidden(false);
  Reflect.deleteProperty(document, 'hidden');
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('wrapAnimationFrames', () => {
  it('runs each callback once, whichever of the browser and flush comes first', () => {
    const { win, runNative } = fakeWindow();
    const { flush } = wrapAnimationFrames(win, () => 1);
    const a = vi.fn();
    win.requestAnimationFrame(a);
    runNative();
    flush();
    expect(a).toHaveBeenCalledTimes(1);

    const b = vi.fn();
    win.requestAnimationFrame(b);
    flush();
    runNative();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('does not run cancelled callbacks, even when cancelled during the flush', () => {
    const { win } = fakeWindow();
    const { flush } = wrapAnimationFrames(win, () => 1);
    const cancelled = vi.fn();
    win.cancelAnimationFrame(win.requestAnimationFrame(cancelled));
    let later = 0;
    win.requestAnimationFrame(() => win.cancelAnimationFrame(later));
    later = win.requestAnimationFrame(cancelled);
    flush();
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('leaves callbacks requested during a flush for the next one, and survives errors', () => {
    const { win } = fakeWindow();
    const { flush } = wrapAnimationFrames(win, () => 1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let runs = 0;
    const loop = () => {
      runs++;
      win.requestAnimationFrame(loop);
    };
    win.requestAnimationFrame(() => {
      throw new Error('page error');
    });
    win.requestAnimationFrame(loop);
    flush();
    expect(runs).toBe(1);
    flush();
    expect(runs).toBe(2);
  });
});

describe('keepAliveInBackground', () => {
  it('moves page rendering only while hidden and a reply is being received', () => {
    const { win } = fakeWindow();
    let active = true;
    const onBeat = vi.fn();
    keepAliveInBackground({ isActive: () => active, onBeat, pageWindow: win });
    const frame = vi.fn();
    win.requestAnimationFrame(frame);
    vi.advanceTimersByTime(3000);
    expect(frame).not.toHaveBeenCalled();
    expect(onBeat).not.toHaveBeenCalled();

    setHidden(true);
    expect(frame).toHaveBeenCalledTimes(1);

    active = false;
    vi.advanceTimersByTime(200);
    const idleFrame = vi.fn();
    win.requestAnimationFrame(idleFrame);
    vi.advanceTimersByTime(3000);
    expect(idleFrame).not.toHaveBeenCalled();

    setHidden(false);
    const beats = onBeat.mock.calls.length;
    vi.advanceTimersByTime(3000);
    expect(onBeat).toHaveBeenCalledTimes(beats);
  });

  it('does not speed up when the worker answers after the ordinary timer', () => {
    vi.stubGlobal('Worker', class {
      onmessage: ((e: { data: number }) => void) | null = null;
      postMessage({ ms, turn }: { ms: number; turn: number }) {
        setTimeout(() => this.onmessage?.({ data: turn }), ms + 5);
      }
      terminate() {}
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:test' }));
    const onBeat = vi.fn();
    keepAliveInBackground({ isActive: () => true, onBeat });
    setHidden(true);
    vi.advanceTimersByTime(5000);
    expect(onBeat.mock.calls.length).toBeLessThanOrEqual(51);
  });

  it('keeps beating on the ordinary timer when the page refuses the worker', () => {
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('blocked by CSP');
      }
    });
    const onBeat = vi.fn();
    keepAliveInBackground({ isActive: () => true, onBeat });
    setHidden(true);
    vi.advanceTimersByTime(1000);
    expect(onBeat.mock.calls.length).toBeGreaterThanOrEqual(10);
  });
});

describe('ChatObserver in a hidden tab', () => {
  it('reads a growing reply without animation frames, even if hidden while one was awaited', async () => {
    const raf = vi.fn(() => 1);
    vi.stubGlobal('requestAnimationFrame', raf);
    document.body.innerHTML = '<main><button data-testid="chat-input-stop"></button></main>';
    const chunks: string[] = [];
    const observer = new ChatObserver({
      adapter: new ClaudeAdapter(),
      getEnabled: () => true,
      getSanitizeOptions: () => DEFAULT_SANITIZE_OPTIONS,
      getChunkerOptions: () => DEFAULT_CHUNKER_OPTIONS,
      onChunk: (t) => chunks.push(t),
      onNewUserMessage: () => {},
      getReadOnOpen: () => false,
      onOpenChat: () => {},
    });
    observer.start();
    // タイマーが間引かれて来ない裏のタブを表すため、時計は進めずに時刻だけ動かす
    document.querySelector('main')!.insertAdjacentHTML('beforeend',
      '<div data-testid="assistant-message" data-turn-key="t"><div data-cds="Prose"><p id="p"></p></div></div>');
    await Promise.resolve();
    expect(raf).toHaveBeenCalledTimes(1);

    setHidden(true);
    vi.setSystemTime(Date.now() + 1000);
    document.getElementById('p')!.textContent = 'これは裏のタブで書き足された一つ目の文章で、十分に長く、切りよく終わっています。';
    await Promise.resolve();
    observer.stop();
    expect(chunks.join('')).toContain('裏のタブで書き足された');
  });
});
