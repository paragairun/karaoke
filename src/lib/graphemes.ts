// =============================================================================
// graphemes.ts — user-perceived character segmentation
// =============================================================================
// CHANGELOG
// v1 — NEW. Extracted for the karaoke lyric highlight in Sing.tsx.
//
// WHY THIS EXISTS
// ---------------
// The lyric highlight wraps each "character" of a line in its own <span> so it
// can be coloured as the singer reaches it. Splitting with [...line.text] or
// .split('') splits by Unicode CODE POINT, which is wrong for most of the
// world's scripts and visibly broken for Indic ones.
//
// In Devanagari "की" is TWO code points — क (U+0915) + ी (U+0940, the ī
// mātrā). Split per code point, the second <span> contains a combining mark
// with no base character in its shaping run. The text shaper has to render
// that orphan mark somehow, so it substitutes the Unicode placeholder base
// U+25CC DOTTED CIRCLE — producing the ◌ी that appears between letters.
//
// Safari/CoreText does this strictly. Blink is more forgiving about marks that
// begin an inline box, which is why the bug only showed up in Safari and read
// like a font problem. It is not a font problem: no font can fix a mark that
// has been cut away from its base before shaping begins.
//
// Splitting by GRAPHEME CLUSTER keeps each base together with everything that
// binds to it, so every <span> holds a complete, shapeable unit:
//
//   [...'की']            -> ['क', 'ी']    ← second span renders ◌ी
//   splitGraphemes('की') -> ['की']         ← one span, shapes correctly
//
// This also fixes scripts where a mark REORDERS around its base — Devanagari
// "कि" displays the ि to the LEFT of the क it follows in memory — and ZWJ
// emoji sequences, which were being split into their component code points.
// =============================================================================

/**
 * Fallback for engines without Intl.Segmenter (Safari < 14.1, Firefox < 125).
 *
 * Matches a base character followed by everything that attaches to it:
 *   \p{M}     combining marks — mātrās, vowel signs, nukta, virama
 *   ‌    ZWNJ — suppresses a conjunct
 *   ‍\P{M}?  ZWJ plus the base it joins to (emoji sequences, conjuncts)
 *
 * Less thorough than UAX #29 — it does not join a virama to the consonant that
 * follows it, so "क्ष" may split as "क्" + "ष". That renders as a visible
 * halant, not a dotted circle, so the reported bug stays fixed either way.
 */
const FALLBACK_RE = /\P{M}(?:\p{M}|‌|‍\P{M}?)*/gu;

// Intl.Segmenter is ES2022 and this project compiles against lib ES2020, so
// TypeScript does not know the type exists. Declared here, narrowly, rather
// than widening the global lib: it keeps the dependency visible at the point
// of use and does not quietly make every other ES2022 API type-check against
// a browser baseline we have not verified.
interface GraphemeSegment { segment: string; index: number; input: string }
interface GraphemeSegmenter { segment(input: string): Iterable<GraphemeSegment> }
type SegmenterCtor = new (
  locales?: string | string[],
  options?: { granularity?: 'grapheme' | 'word' | 'sentence' },
) => GraphemeSegmenter;

// Constructed once — Intl.Segmenter is comparatively expensive to build, and
// this runs for every lyric line on every render while a song plays.
const segmenter: GraphemeSegmenter | null = (() => {
  try {
    const ctor = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter;
    if (typeof ctor === 'function') {
      return new ctor(undefined, { granularity: 'grapheme' });
    }
  } catch {
    // Some older engines expose Intl.Segmenter but throw on construction.
  }
  return null;
})();

/**
 * Splits a string into user-perceived characters (grapheme clusters).
 *
 * Use this anywhere text is broken into per-character elements. Never use
 * [...str] or str.split('') for that — see the header for what it does to
 * Indic scripts.
 */
export function splitGraphemes(input: string): string[] {
  if (!input) return [];

  if (segmenter) {
    const out: string[] = [];
    for (const { segment } of segmenter.segment(input)) out.push(segment);
    return out;
  }

  const matched = input.match(FALLBACK_RE);
  if (!matched) return [...input];

  // Safety net: the fallback regex requires each cluster to START with a
  // non-mark, so a string that opens with a stray combining mark would lose
  // it. Losing characters from a lyric line is worse than mis-splitting one,
  // so verify the round trip and fall back to code points if anything dropped.
  return matched.join('') === input ? matched : [...input];
}
