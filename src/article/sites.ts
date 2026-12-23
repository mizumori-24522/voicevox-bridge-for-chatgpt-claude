/**
 * 対談・インタビュー記事のページ。
 * ページの作りに頼る部分はすべてここへ集める。対応サイトを増やすときは ARTICLE_SITES に足し、
 * vite.config.ts の match にも URL を足す。
 */

export type ArticleSite = {
  /** ログに出す名前 */
  label: string;
  matches(url: { hostname: string; pathname: string }): boolean;
  /** 会話が並ぶ枠。直下の段落と見出しを順に読む */
  content: string;
  /** 前書き（本文の枠の外にある紹介文） */
  intro?: string;
  /** 聞き手として扱う名前 */
  hostNames: string[];
  /** 段落の先頭に付いた話し手の名前。無ければ null */
  labelOf(paragraph: Element): Element | null;
};

const minnanokaigo: ArticleSite = {
  label: 'みんなの介護 賢人論。',
  matches: ({ hostname, pathname }) =>
    hostname === 'www.minnanokaigo.com' && /^\/news\/special\/[^/]+\/?$/.test(pathname),
  content: '.kenjin-content-wrap',
  intro: '.sub-catch',
  hostNames: ['みんなの介護'],
  // <p><span style="color:…"><b>梅原</b></span>　本文…</p>
  labelOf(paragraph) {
    const first = Array.from(paragraph.childNodes).find((node) => node.textContent?.trim());
    if (!(first instanceof Element) || first.tagName !== 'SPAN') return null;
    const name = first.querySelector(':scope > b');
    return name && name.textContent?.trim() === first.textContent?.trim() ? first : null;
  },
};

export const ARTICLE_SITES: ArticleSite[] = [minnanokaigo];

export function detectArticle(url: { hostname: string; pathname: string }): ArticleSite | null {
  return ARTICLE_SITES.find((site) => site.matches(url)) ?? null;
}
