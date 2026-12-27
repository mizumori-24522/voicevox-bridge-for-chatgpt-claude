/**
 * 本文の目印。どれか 1 つでも残っていれば見つけられるよう、複数を見る。
 * - data-reply-words: 2026-12-27 に通常チャットで確認した本文の枠
 * - data-transcript-engine-root: それより前の本文の枠（Claude Code の画面では同日も現役）
 * - Prose / data-perf-reply-text: 枠の中の本文そのもの
 */
const BODY_SEL = [
  '[data-reply-words]',
  '[data-transcript-engine-root]',
  '[data-cds="Prose"]',
  '[data-perf-reply-text]',
].join(', ');

/** 進行表示やツールの表示。中に文章があっても本文ではない */
const NOT_BODY_SEL = '[data-cds="TurnStatus"], [data-tool-anchor]';

/**
 * 回答の枠（turn）から、本文をすべて含む列を返す。本文がまだ無ければ null。
 *
 * 検索や思考が挟まると、本文の枠は 1 つの回答の中に何個も並ぶ。
 * 1 つ目の本文だけを返すと、検索より後ろが読まれない。そこで目印の要素そのものではなく、
 * turn のすぐ下にある列を返す。本文が複数の列に分かれていたら turn ごと返す
 * （見出し・進行表示・ボタン列は speech-sanitizer 側で読み飛ばす）。
 */
export function replyColumn(turn: HTMLElement): Element | null {
  const columns = new Set<Element>();
  for (const body of Array.from(turn.querySelectorAll(BODY_SEL))) {
    const chrome = body.closest(NOT_BODY_SEL);
    if (chrome && turn.contains(chrome)) continue;
    // 列の外に本文が直に置かれていたら、turn 全体を列とみなす
    if (body.parentElement === turn) return turn;
    let el: Element = body;
    while (el.parentElement && el.parentElement !== turn) el = el.parentElement;
    columns.add(el);
  }
  if (columns.size === 0) return null;
  return columns.size === 1 ? [...columns][0] : turn;
}
