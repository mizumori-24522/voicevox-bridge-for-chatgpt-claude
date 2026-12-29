import { describe, it, expect } from 'vitest';
import {
  sanitizeMarkdown,
  extractSpeechText,
  DEFAULT_SANITIZE_OPTIONS,
} from '../src/speech-sanitizer';

const opts = DEFAULT_SANITIZE_OPTIONS;

describe('sanitizeMarkdown', () => {
  it('reads fenced code without the language label when code reading is enabled', () => {
    expect(sanitizeMarkdown('説明\n```ts\nconst value = 1;\n```', { ...opts, codeMode: 'read' }))
      .toBe('説明\nconst value = 1;');
  });

  it('applies the selected Markdown table reading mode', () => {
    const answer = '前\n\n| 項目 | 値 |\n| --- | ---: |\n| 残り | 3 |\n\n後';
    expect(sanitizeMarkdown(answer, { ...opts, tableMode: 'announce' })).toBe('前\n表があります。\n後');
    expect(sanitizeMarkdown(answer, { ...opts, tableMode: 'skip' })).toBe('前\n後');
    expect(sanitizeMarkdown(answer, { ...opts, tableMode: 'read' })).toBe('前\n項目、値\n残り、3\n後');
  });

  it('strips bold markers', () => {
    expect(sanitizeMarkdown('**重要**', opts)).toBe('重要');
  });

  it('strips headings, quotes and list markers', () => {
    expect(sanitizeMarkdown('# 見出し\n> 引用\n- 項目', opts)).toBe('見出し\n引用\n項目');
  });

  it('announces code blocks instead of reading them', () => {
    const out = sanitizeMarkdown('説明です。\n```ts\nconst a = 1;\n```\n続きです。', opts);
    expect(out).toContain('ここにコードがあります。');
    expect(out).not.toContain('const a = 1');
  });

  it('handles an unclosed code fence mid-stream', () => {
    const out = sanitizeMarkdown('説明です。\n```ts\nconst a = 1;', opts);
    expect(out).not.toContain('const a = 1');
  });

  it('reads short inline code as-is', () => {
    expect(sanitizeMarkdown('`localhost` を使います', opts)).toBe('localhost を使います');
  });

  it('replaces long URLs', () => {
    expect(sanitizeMarkdown('詳細は https://example.com/very/long/url を見て', opts))
      .toContain('リンクがあります。');
  });

  it('can drop URLs entirely', () => {
    const out = sanitizeMarkdown('詳細は https://example.com/x を見て', { ...opts, urlMode: 'skip' });
    expect(out).not.toContain('example.com');
    expect(out).not.toContain('リンクがあります');
  });
});

function dom(html: string): Element {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

describe('コードブロックの知らせ方', () => {
  const art = [
    '┌──────────┐',
    '│ フォルダA │',
    '├──────────┤',
    '│ フォルダB │',
    '└──────────┘',
  ].join('\n');

  it('calls a line-art block a diagram, not code', () => {
    const out = extractSpeechText(dom(`<pre><code>${art}</code></pre>`), opts);
    expect(out.trim()).toBe('ここに図があります。');
  });

  it('still calls real code code', () => {
    const out = extractSpeechText(dom('<pre><code>const answer = 42;</code></pre>'), opts);
    expect(out.trim()).toBe('ここにコードがあります。');
  });

  it('announces only the first block when set to announce-once', () => {
    const once = { ...opts, codeMode: 'announce-once' as const };
    const html =
      '<p>まず。</p><pre><code>A</code></pre>' +
      '<p>つぎに。</p><pre><code>B</code></pre>' +
      '<p>さいごに。</p><pre><code>C</code></pre>';
    const out = extractSpeechText(dom(html), once);
    expect(out.match(/があります。/g)?.length).toBe(1);
    expect(out).toContain('さいごに。');
  });

  it('announces every block when set to announce', () => {
    const every = { ...opts, codeMode: 'announce' as const };
    const html = '<pre><code>A</code></pre><p>間。</p><pre><code>B</code></pre>';
    const out = extractSpeechText(dom(html), every);
    expect(out.match(/があります。/g)?.length).toBe(2);
  });

  it('counts blocks per message, not across calls', () => {
    const once = { ...opts, codeMode: 'announce-once' as const };
    const html = '<pre><code>A</code></pre>';
    expect(extractSpeechText(dom(html), once)).toContain('あります。');
    expect(extractSpeechText(dom(html), once)).toContain('あります。');
  });
});

describe('expandSymbols', () => {
  const on = { ...opts, readSymbols: true };

  it('reads the symbols inside a filename', () => {
    expect(sanitizeMarkdown('ChatGPT_VOICEVOX_PLAN.md を開く', on))
      .toBe('ChatGPT アンダーバー VOICEVOX アンダーバー PLAN ドット md を開く');
  });

  it('reads path separators', () => {
    expect(sanitizeMarkdown('src/main.ts', on)).toBe('src スラッシュ main ドット ts');
  });

  it('leaves ordinary prose alone', () => {
    expect(sanitizeMarkdown('これは普通の文章です。', on)).toBe('これは普通の文章です。');
  });

  it('does not touch number-only sequences like dates', () => {
    expect(sanitizeMarkdown('2026/09/18 の話', on)).toBe('2026/09/18 の話');
  });

  it('is off by default', () => {
    expect(sanitizeMarkdown('src/main.ts', opts)).toBe('src/main.ts');
  });

  it('applies to link text in rendered DOM', () => {
    const out = extractSpeechText(
      dom('<a href="/x">ChatGPT_VOICEVOX_Bridge_PLAN.md を開く</a>'),
      on,
    );
    expect(out.trim()).toContain('アンダーバー');
  });
});

describe('stripDecorations', () => {
  it('removes emoji that would make VOICEVOX pause', () => {
    expect(sanitizeMarkdown('根強い人気という印象です 🎭🔮', opts)).toBe('根強い人気という印象です');
  });

  it('keeps ordinary text and numbers intact', () => {
    expect(sanitizeMarkdown('2026年の話です。', opts)).toBe('2026年の話です。');
  });

  it('removes emoji from rendered DOM too', () => {
    const out = extractSpeechText(dom('<p>面白いです 📜✨</p>'), opts);
    expect(out.trim()).toBe('面白いです');
  });
});

describe('extractSpeechText', () => {
  it('reads Mermaid labels in order, joining wrapped lines and skipping SVG internals', () => {
    const root = dom(`<p>前</p><div data-mermaid-render-status="ready">
      <svg id="chatgpt-mermaid-example" role="img">
        <style>#example { font-family: sans-serif }</style>
        <title>説明</title><defs><text>定義</text></defs>
        <g class="node"><text><tspan><tspan>出発</tspan></tspan><tspan>する</tspan></text></g>
        <g aria-hidden="true"><text>非表示</text></g>
        <g class="node"><text>到着する</text></g>
        <g class="edgeLabel"><text></text></g>
      </svg></div><p>後</p>`);
    expect(extractSpeechText(root, opts)).toBe('前\n出発する\n到着する\n後');
  });

  it('reads HTML labels inside Mermaid and ignores hidden labels', () => {
    const root = dom(`<div data-mermaid-render-status="ready"><svg>
      <foreignObject><div><span>準備</span></div></foreignObject>
      <g style="display: none"><text>隠し文字</text></g>
      <text>完了</text>
    </svg></div>`);
    expect(extractSpeechText(root, opts)).toBe('準備\n完了');
  });

  it('ignores decorative SVG and reads no code from an unfinished diagram', () => {
    const root = dom(`先<svg><title>アイコン</title><style>css</style><text>飾り</text></svg>後
      <svg id="chatgpt-mermaid-test"><style>css</style></svg>`);
    expect(extractSpeechText(root, opts)).toBe('先後');
  });

  it('reads paragraph text', () => {
    expect(extractSpeechText(dom('<p>こんにちは。</p><p>元気ですか。</p>'), opts))
      .toBe('こんにちは。\n元気ですか。');
  });

  it('announces a code block instead of reading it', () => {
    const out = extractSpeechText(dom('<p>次のコードです。</p><pre><code>rm -rf /</code></pre>'), opts);
    expect(out).toContain('ここにコードがあります。');
    expect(out).not.toContain('rm -rf');
  });

  it('announces tables', () => {
    const out = extractSpeechText(dom('<table><tr><td>A</td></tr></table>'), opts);
    expect(out.trim()).toBe('表があります。');
  });

  it('replaces bare-URL links', () => {
    const out = extractSpeechText(dom('<a href="https://x.test/a">https://x.test/a</a>'), opts);
    expect(out.trim()).toBe('リンクがあります。');
  });

  it('keeps link text when it is not a URL', () => {
    const out = extractSpeechText(dom('<a href="https://x.test/a">公式サイト</a>'), opts);
    expect(out.trim()).toBe('公式サイト');
  });

  it('skips a web-search citation pill marked by data-testid', () => {
    const out = extractSpeechText(
      dom('<p>本文です。<span data-testid="webpage-citation-pill">example.com</span></p>'),
      opts,
    );
    expect(out.trim()).toBe('本文です。');
  });

  it('skips citation markers and hidden nodes', () => {
    const out = extractSpeechText(
      dom('<p>本文です。<sup>1</sup><span class="sr-only">隠し</span></p>'),
      opts,
    );
    expect(out.trim()).toBe('本文です。');
  });
});
