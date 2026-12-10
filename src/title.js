/**
 * Agency-local copy of the title cutter (dsh-cortex-agency is a separate
 * package, so it cannot import dsh-cortex/src/memory/title.js).
 * Keep in sync with dsh-cortex-0414/src/memory/title.js.
 */
const SEGMENTER = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
  : null;

const BOUNDARY = /[\s，。；：！？、,.!?;:（()）\[\]【】「」『』《》〈〉—–\-]/;
const TRAILING = /[\s，。；：！？、,.!?;:（()）\[\]【】「」『』《》〈〉—–\-]+$/u;

function graphemesOf(value) {
  if (SEGMENTER) return [...SEGMENTER.segment(value)].map((part) => part.segment);
  return Array.from(value);
}

export function cutTitle(text, max = 40) {
  const limit = Math.max(4, Math.min(200, Number(max) || 40));
  const value = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/^#+\s*/, '');
  if (!value) return '';
  const graphemes = graphemesOf(value);
  if (graphemes.length <= limit) return value;

  const floor = Math.max(1, Math.floor(limit * 0.6));
  let cut = limit;
  for (let i = limit - 1; i >= floor; i -= 1) {
    if (BOUNDARY.test(graphemes[i])) {
      cut = i + 1;
      break;
    }
  }
  let kept = graphemes.slice(0, cut).join('').replace(TRAILING, '');
  if (!kept) kept = graphemes.slice(0, limit).join('');
  return `${kept}…`;
}
