import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/settings';
import { UiPanel, type ArticlePanel, type UiCallbacks } from '../../src/ui';

const noop = () => {};
const callbacks: UiCallbacks = {
  onToggleEnabled: noop, onStop: noop, onTogglePause: noop, onReconnect: noop, onTestSpeak: noop,
  onSpeakSelection: noop, onChange: noop, loadIcon: async () => null,
};
function panel(article?: ArticlePanel): { host: HTMLElement; root: ShadowRoot } {
  new UiPanel(DEFAULT_SETTINGS, callbacks, undefined, article).setSettings(DEFAULT_SETTINGS);
  const host = document.getElementById('voicevox-bridge-root')!;
  return { host, root: host.shadowRoot! };
}

describe('対談記事のパネル', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('二人の名前と記事用の操作を出す', () => {
    const start = document.createElement('button');
    const { host, root } = panel({ guestLabel: '山田', hostLabel: '聞き手', controls: [start] });
    expect(host.classList.contains('article')).toBe(true);
    expect(root.getElementById('voiceLabel')!.textContent).toBe('山田');
    expect(root.getElementById('voiceLabel')!.hidden).toBe(false);
    expect(root.getElementById('questionLabel')!.textContent).toBe('聞き手');
    expect(root.getElementById('articleControls')!.contains(start)).toBe(true);
  });

  it('チャットのパネルは、これまでの見た目のまま', () => {
    const { host, root } = panel();
    expect(host.className).toBe('');
    expect(root.getElementById('voiceLabel')!.hidden).toBe(true);
    expect(root.getElementById('questionLabel')!.textContent).toBe('質問');
    expect(root.getElementById('articleControls')!.hidden).toBe(true);
  });
});
