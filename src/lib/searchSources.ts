// =============================================================================
// searchSources.ts — searching JioSaavn and Gaana without waiting for both
// =============================================================================
// CHANGELOG
// v1 — NEW. Extracted from Index.tsx so the party screens can stop hanging.
//
// THE PROBLEM
// -----------
// The search-music edge function has two shapes. Called with a `tier`, it
// queries ONE source and returns as soon as that source answers. Called
// without one, it takes the legacy combined path, which does
// Promise.all([searchJioSaavn, searchGaana]) server-side — so the client sees
// nothing at all until BOTH have finished.
//
// Index.tsx was moved to the tiered calls. PartyQueue and PartyStage were not,
// and the function's own comment names them as the callers left behind. The
// consequence is not subtle: both sources run on Render's free tier, which
// spins down after 15 minutes idle and takes 30-50s to wake. One cold source
// freezes "add a song" for the length of its timeout even when the other
// answered in a second — which, at a party, reads as the app being broken.
//
// WHAT THIS DOES
// --------------
// Fires both tiers as independent calls, hands back each source's results the
// moment they land, and never rejects: a dead source costs its own results and
// nothing else. The same shape Index.tsx already uses, in one place so the
// three callers cannot drift apart again.
// =============================================================================

/** The least this needs to know about a track: enough to spot a duplicate. */
export interface IdentifiableTrack {
  id: string;
}

/** Sources queried, in the order their calls are made. */
export const SEARCH_TIERS = ['jiosaavn', 'gaana'] as const;
export type SearchTier = (typeof SEARCH_TIERS)[number];

export interface TierResponse<T> {
  data?: { tracks?: T[] } | null;
  error?: unknown;
}

export interface SearchAllOptions<T extends IdentifiableTrack> {
  query: string;
  /**
   * Calls the edge function. Injected rather than imported so this is
   * testable without a network or a Supabase client.
   */
  invoke: (tier: SearchTier, query: string) => Promise<TierResponse<T>>;
  /**
   * Called each time a source answers with something new, holding every
   * unique track seen so far, in arrival order.
   *
   * Accumulated rather than per-source so a caller can assign it straight to
   * state: results only ever grow during a search, so nothing already on
   * screen disappears when the second source lands.
   */
  onTracks: (tracksSoFar: T[]) => void;
}

export interface SearchAllResult {
  /** Tiers that answered, whether or not they had anything. */
  answered: SearchTier[];
  /** Tiers that failed or errored. */
  failed: SearchTier[];
  /** Unique tracks found across every source. */
  total: number;
}

/**
 * Searches every source in parallel, reporting results as they arrive.
 *
 * Resolves once all sources have settled. Never rejects — a caller that wants
 * to know what went wrong reads `failed`, and a caller that does not can
 * ignore the result entirely.
 */
export async function searchAllSources<T extends IdentifiableTrack>(
  { query, invoke, onTracks }: SearchAllOptions<T>,
): Promise<SearchAllResult> {
  const trimmed = query.trim();
  if (!trimmed) return { answered: [], failed: [], total: 0 };

  const seen = new Set<string>();
  const found: T[] = [];
  const answered: SearchTier[] = [];
  const failed: SearchTier[] = [];

  const absorb = (tracks: T[]) => {
    const fresh = tracks.filter(t => t && t.id && !seen.has(t.id));
    for (const t of fresh) seen.add(t.id);
    if (fresh.length === 0) return;
    found.push(...fresh);
    // A copy, so a caller holding it in state cannot be surprised by this
    // array growing underneath them on the next source's arrival.
    onTracks([...found]);
  };

  await Promise.all(SEARCH_TIERS.map(async tier => {
    try {
      const response = await invoke(tier, trimmed);
      if (response?.error) {
        console.warn(`[search] ${tier} failed (non-fatal):`, response.error);
        failed.push(tier);
        return;
      }
      answered.push(tier);
      absorb(response?.data?.tracks ?? []);
    } catch (e) {
      // One source being unreachable must never take the search down with
      // it — the other source's results are still worth having.
      console.warn(`[search] ${tier} failed (non-fatal):`, e);
      failed.push(tier);
    }
  }));

  return { answered, failed, total: found.length };
}
