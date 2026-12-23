import { afterEach, describe, expect, it } from 'vitest';
import { readDialogue, speechOf } from '../../src/article/dialogue';
import { detectArticle } from '../../src/article/sites';
import { DEFAULT_SANITIZE_OPTIONS } from '../../src/speech-sanitizer';

const site = detectArticle({ hostname: 'www.minnanokaigo.com', pathname: '/news/special/someone/' })!;
const named = (name: string, text: string) => `<p><span style="color:#ff6600;"><b>${name}</b></span>　${text}</p>`;

function page(content: string): void {
  document.body.innerHTML = `<p class="sub-catch">紹介文です。</p><p class="editor">文責／みんなの介護</p>
    <div class="kenjin-content-wrap">${content}</div><p class="editor">撮影：だれか</p>`;
}
const read = () => readDialogue(site).map((line) => [line.role, line.speaker, speechOf(line, DEFAULT_SANITIZE_OPTIONS)]);

describe('対談記事の話し手の見分け', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('段落の先頭の名前で分け、名前の無い段落は直前の人の続きにする', () => {
    page(`<h2>最初の見出し</h2>${named('みんなの介護', '質問です。')}${named('山田', '答えです。')}
      <p>答えの続きです。</p><style>.x{}</style><p> </p><h2>次の見出し</h2>${named('みんなの介護', '次の質問です。')}`);
    expect(read()).toEqual([
      ['narration', '前書き', '紹介文です。'],
      ['narration', '見出し', '最初の見出し'],
      ['host', '聞き手', '質問です。'],
      ['guest', '山田', '答えです。'],
      ['guest', '山田', '答えの続きです。'],
      ['narration', '見出し', '次の見出し'],
      ['host', '聞き手', '次の質問です。'],
    ]);
  });

  it('「――」で始まる段落を聞き手にする', () => {
    page(`<p>―― 質問です。</p>${named('山田', '答えです。')}<p>――　次の質問です。</p>`);
    expect(read().slice(1)).toEqual([
      ['host', '聞き手', '質問です。'],
      ['guest', '山田', '答えです。'],
      ['host', '聞き手', '次の質問です。'],
    ]);
  });

  it('質問が丸ごと太字で、答えに名前が無い記事も分ける', () => {
    page(`<p><span><b>ーー最初の質問です。</b></span></p><p>答えです。</p><p>続きです。</p><p><span><b>ーー次の質問です。</b></span></p><p>ーを含む答えです。</p>`);
    expect(read().slice(1)).toEqual([
      ['host', '聞き手', '最初の質問です。'],
      ['guest', '話し手', '答えです。'],
      ['guest', '話し手', '続きです。'],
      ['host', '聞き手', '次の質問です。'],
      ['guest', '話し手', 'ーを含む答えです。'],
    ]);
  });

  it('本文の途中の太字や、差し込んだボタンを名前や本文と取り違えない', () => {
    page(`${named('山田', '答えです。')}<p>ここは<span><b>大事</b></span>です。</p>
      <p><span><b>強調</b>から始まる文</span>です。</p><p>最後。<button>▶ ここから読む</button></p>`);
    expect(read().slice(1)).toEqual([
      ['guest', '山田', '答えです。'],
      ['guest', '山田', 'ここは大事です。'],
      ['guest', '山田', '強調から始まる文です。'],
      ['guest', '山田', '最後。'],
    ]);
  });

  it('名前と同じ見た目で強調した文は、名前とみなさずに読む', () => {
    page(`${named('山田', '答えです。')}<p><span style="color:#ff6600;"><b>「大事な言葉」</b></span>と言われました。</p>`);
    expect(read().slice(1)).toEqual([
      ['guest', '山田', '答えです。'],
      ['guest', '山田', '「大事な言葉」と言われました。'],
    ]);
  });

  it('箇条書きは直前の人の続きとして読み、囲みの中は読まない', () => {
    page(`${named('山田', '二つあります。')}<ol><li>一つ目</li><li>二つ目</li></ol><div class="box">宣伝です。</div><p>以上です。</p>`);
    expect(read().slice(1)).toEqual([
      ['guest', '山田', '二つあります。'],
      ['guest', '山田', '一つ目\n二つ目'],
      ['guest', '山田', '以上です。'],
    ]);
  });

  it('記事のページだけを対象にする', () => {
    const at = (pathname: string, hostname = 'www.minnanokaigo.com') => detectArticle({ hostname, pathname });
    expect(at('/news/special/daigoumehara/')).not.toBeNull();
    expect(at('/news/special/')).toBeNull();
    expect(at('/news/')).toBeNull();
    expect(at('/news/special/x/', 'example.com')).toBeNull();
  });
});
