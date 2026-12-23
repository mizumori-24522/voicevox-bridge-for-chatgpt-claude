import { extractSpeechText, type SanitizeOptions } from '../speech-sanitizer';
import type { ArticleSite } from './sites';

/** host は聞き手、guest は話し手、narration は前書きと見出し */
export type DialogueRole = 'host' | 'guest' | 'narration';

export type DialogueLine = {
  el: HTMLElement;
  role: DialogueRole;
  /** 画面に出す名前 */
  speaker: string;
  /** 読み上げない、名前の部分 */
  label: Element | null;
};

export const HOST_LABEL = '聞き手';
export const GUEST_LABEL = '話し手';
export const HEADING_LABEL = '見出し';
export const INTRO_LABEL = '前書き';

/** 名前らしい短い言葉。同じ見た目で強調しただけの文と区別する */
const NAME = /^[^「」『』。、！？!?]{1,20}$/;

/** 会話として読む要素。囲みや写真の説明（div など）は会話ではないので読まない */
const SPOKEN_TAGS = new Set(['P', 'UL', 'OL', 'BLOCKQUOTE']);

/** 名前の代わりに「――」で始まる段落は、聞き手の言葉 */
const LEADING_DASH = /^[\s　]*(?:[―—─–]+|ー{2,})[\s　]*/;

/**
 * 記事の段落を、話し手ごとに見分けて順に返す。
 * 名前も「――」も無い段落は、直前の人の言葉の続きとみなす。
 * ただし、質問の段落が丸ごと太字の記事では、答えに名前が付かないので、続きを話し手の言葉とみなす。
 */
export function readDialogue(site: ArticleSite, doc: Document = document): DialogueLine[] {
  const content = doc.querySelector(site.content);
  if (!content) return [];
  const narration = (el: HTMLElement, speaker: string): DialogueLine => ({ el, role: 'narration', speaker, label: null });

  const lines: DialogueLine[] = [];
  const intro = site.intro ? doc.querySelector<HTMLElement>(site.intro) : null;
  if (intro?.textContent?.trim()) lines.push(narration(intro, INTRO_LABEL));

  let current: Pick<DialogueLine, 'role' | 'speaker'> | null = null;
  for (const el of Array.from(content.children) as HTMLElement[]) {
    const text = el.textContent?.trim();
    if (!text) continue;
    if (/^H[1-6]$/.test(el.tagName)) {
      lines.push(narration(el, HEADING_LABEL));
      continue;
    }
    if (!SPOKEN_TAGS.has(el.tagName)) continue;

    const label = site.labelOf(el);
    const name = label?.textContent?.trim();
    if (name && LEADING_DASH.test(name)) {
      const host: Pick<DialogueLine, 'role' | 'speaker'> = { role: 'host', speaker: HOST_LABEL };
      lines.push({ el, ...host, label: null });
      current = name === text ? { role: 'guest', speaker: GUEST_LABEL } : host;
      continue;
    }
    if (name && NAME.test(name)) {
      current = site.hostNames.includes(name) ? { role: 'host', speaker: HOST_LABEL } : { role: 'guest', speaker: name };
    } else if (LEADING_DASH.test(text)) {
      current = { role: 'host', speaker: HOST_LABEL };
    }
    lines.push(current ? { el, ...current, label: name && NAME.test(name) ? label : null } : narration(el, INTRO_LABEL));
  }
  return lines;
}

/** 名前や「――」を除いた、読み上げる文章 */
export function speechOf(line: DialogueLine, options: SanitizeOptions): string {
  const copy = line.el.cloneNode(true) as HTMLElement;
  // 名前は必ず先頭にあるので、写しの側でも最初に中身のある要素がそれにあたる
  if (line.label) Array.from(copy.children).find((child) => child.textContent?.trim())?.remove();
  return extractSpeechText(copy, options).replace(LEADING_DASH, '');
}
