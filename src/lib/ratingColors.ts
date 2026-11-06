// =============================================================================
// ratingColors.ts — Single source of truth for rating → colour mappings.
// Rule 2: History.tsx and Leaderboard.tsx both need rating colours but in
// slightly different forms:
//   - RATING_BADGE_CLASSES  → full Tailwind badge (text + bg), used by History.tsx
//   - RATING_TEXT_CLASS     → text-only colour, used by Leaderboard.tsx
// Both are derived from one canonical RATINGS constant so they never drift.
// =============================================================================

// Canonical rating order: L (legendary) > S > A > B > C > D > F
const RATINGS: Array<{
  key: string;
  textClass: string;
  bgClass: string;
}> = [
  { key: 'L', textClass: 'text-score-perfect',  bgClass: 'bg-score-perfect/20' },
  { key: 'S', textClass: 'text-score-perfect',  bgClass: 'bg-score-perfect/20' },
  { key: 'A', textClass: 'text-score-great',    bgClass: 'bg-score-great/20'   },
  { key: 'B', textClass: 'text-score-good',     bgClass: 'bg-score-good/20'    },
  { key: 'C', textClass: 'text-score-ok',       bgClass: 'bg-score-ok/20'      },
  { key: 'D', textClass: 'text-score-ok',       bgClass: 'bg-score-ok/20'      },
  { key: 'F', textClass: 'text-score-miss',     bgClass: 'bg-score-miss/20'    },
];

/** Badge style: `${text} ${bg}` — for <span className={RATING_BADGE_CLASSES[r]}> */
export const RATING_BADGE_CLASSES: Record<string, string> = Object.fromEntries(
  RATINGS.map(r => [r.key, `${r.textClass} ${r.bgClass}`])
);

/** Text-only style — for inline coloured rating letters in Leaderboard.tsx */
export const RATING_TEXT_CLASS: Record<string, string> = Object.fromEntries(
  RATINGS.map(r => [r.key, r.textClass])
);
