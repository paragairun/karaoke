// =============================================================================
// mostPlayed.ts — what the platform actually sings
// =============================================================================
// CHANGELOG
// v1 — NEW. Replaces the home page's "Trending" row.
//
// WHY THIS REPLACES TRENDING
// --------------------------
// The old Trending row was not trending anything. It picked three search
// queries at random from a hardcoded list ("top hindi songs <year>", "latest
// arijit singh songs"), ran them against JioSaavn and Gaana, sorted whatever
// came back by the CATALOGUE's play count, and showed four titles as chips.
// So it reflected what those catalogues are promoting, shuffled, and not one
// thing about this platform or the people on it.
//
// This reads the scores table instead: every row is somebody who actually
// sang a song here. Most played means most sung, which is the only
// interpretation the data supports.
//
// TWO WAYS TO GET IT, AND WHY
// ---------------------------
// Grouping and counting belongs in Postgres, so the preferred path is an RPC
// (see the matching migration) that aggregates server-side against an index
// and returns a handful of rows.
//
// But a migration has to be applied by hand, and nothing should wait on that,
// so there is a fallback: pull the most recent rows and group them in
// JavaScript. It is bounded (RECENT_ROW_LIMIT), it only reads the columns it
// needs, and it answers a slightly different question — most sung LATELY
// rather than ever — which for a home page is arguably the better one.
//
// The fallback is not a workaround to leave in place. It is what makes the
// feature shippable before the SQL lands, and it keeps working if the RPC is
// ever dropped.
// =============================================================================

export interface MostPlayedTrack {
  /** The track id the Sing route takes. */
  trackId: string;
  title: string;
  artist: string;
  thumbnail: string;
  /** Which catalogue it came from, when the score row recorded it. */
  source?: string;
  language?: string;
  /** How many times it has been sung here. */
  plays: number;
  /** Both separated stems are already available, so playback starts immediately. */
  ready?: boolean;
}

/** How many cards the home feed wants. */
export const MOST_PLAYED_LIMIT = 24;

/**
 * Rows the fallback reads before grouping.
 *
 * Enough that the counts mean something, small enough to stay a single quick
 * query on a phone. Without the RPC this is necessarily "most sung recently"
 * rather than all-time.
 */
export const RECENT_ROW_LIMIT = 1000;

/** The columns the fallback needs. Narrow on purpose — this runs on a phone. */
const SCORE_COLUMNS = 'track_id, song_title, song_artist, thumbnail_url, track_source, track_language';

interface ScoreRow {
  track_id: string | null;
  song_title: string | null;
  song_artist: string | null;
  thumbnail_url: string | null;
  track_source: string | null;
  track_language: string | null;
}

/**
 * The slice of the Supabase client this module uses.
 *
 * Injected so the aggregation can be tested without a network, a database, or
 * a signed-in user.
 */
export interface MostPlayedClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: unknown }>;
  from(table: string): {
    select(columns: string): {
      order(column: string, opts: { ascending: boolean }): {
        limit(n: number): Promise<{ data: ScoreRow[] | null; error: unknown }>;
      };
    };
  };
}

// ─── Aggregation ─────────────────────────────────────────────────────────────

/**
 * Groups score rows into a ranked list of tracks.
 *
 * Pure, and the part worth testing: ties, missing titles, rows whose track_id
 * is absent, and picking the best available artwork across a track's rows.
 */
export function rankRows(rows: ScoreRow[], limit = MOST_PLAYED_LIMIT): MostPlayedTrack[] {
  const byTrack = new Map<string, MostPlayedTrack>();

  for (const row of rows) {
    const id = row?.track_id;
    // A score with no track id cannot be turned into a card that opens
    // anything, so it is not a result — it would render as a dead tile.
    if (!id) continue;

    const existing = byTrack.get(id);
    if (existing) {
      existing.plays++;
      // Later rows fill gaps the first row left: the same track can be
      // recorded with artwork on one play and without on another.
      if (!existing.thumbnail && row.thumbnail_url) existing.thumbnail = row.thumbnail_url;
      if (!existing.artist && row.song_artist) existing.artist = row.song_artist;
      continue;
    }

    byTrack.set(id, {
      trackId: id,
      title: row.song_title ?? 'Unknown song',
      artist: row.song_artist ?? '',
      thumbnail: row.thumbnail_url ?? '',
      source: row.track_source ?? undefined,
      language: row.track_language ?? undefined,
      plays: 1,
    });
  }

  return [...byTrack.values()]
    // Play count first; title as the tiebreak, so the order is stable rather
    // than depending on whichever row the database happened to return first.
    .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title))
    .slice(0, limit);
}

/** Shapes a row from the RPC, which already did the counting. */
function fromRpcRow(row: Record<string, unknown>): MostPlayedTrack | null {
  const id = typeof row?.track_id === 'string' ? row.track_id : null;
  if (!id) return null;
  const plays = Number(row.plays ?? row.play_count ?? 0);
  return {
    trackId: id,
    title: typeof row.song_title === 'string' ? row.song_title : 'Unknown song',
    artist: typeof row.song_artist === 'string' ? row.song_artist : '',
    thumbnail: typeof row.thumbnail_url === 'string' ? row.thumbnail_url : '',
    source: typeof row.track_source === 'string' ? row.track_source : undefined,
    language: typeof row.track_language === 'string' ? row.track_language : undefined,
    plays: Number.isFinite(plays) ? plays : 0,
  };
}

// ─── Fetching ────────────────────────────────────────────────────────────────

export interface MostPlayedResult {
  tracks: MostPlayedTrack[];
  /** Which path produced them, for the console and for tests. */
  via: 'rpc' | 'recent-rows' | 'none';
}

/**
 * The platform's most-sung tracks.
 *
 * Never throws and never returns undefined: a failure comes back as an empty
 * list, and the caller shows its empty state rather than an error. This is a
 * home page feed, not something worth interrupting anyone over.
 */
export async function fetchMostPlayed(
  client: MostPlayedClient,
  limit = MOST_PLAYED_LIMIT,
): Promise<MostPlayedResult> {
  // Preferred: Postgres does the grouping, against an index.
  try {
    const { data, error } = await client.rpc('most_played_tracks', { row_limit: limit });
    if (!error && Array.isArray(data) && data.length > 0) {
      const tracks = data
        .map(row => fromRpcRow(row as Record<string, unknown>))
        .filter((t): t is MostPlayedTrack => t !== null);
      if (tracks.length > 0) return { tracks, via: 'rpc' };
    }
    if (error) {
      // Expected until the migration is applied: the function does not exist.
      console.info('[mostPlayed] RPC unavailable, aggregating recent rows instead:', error);
    }
  } catch (e) {
    console.info('[mostPlayed] RPC threw, aggregating recent rows instead:', e);
  }

  // Fallback: group recent rows here. Bounded, and narrow in its columns.
  try {
    const { data, error } = await client
      .from('scores')
      .select(SCORE_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(RECENT_ROW_LIMIT);

    if (error) {
      console.warn('[mostPlayed] Could not read scores:', error);
      return { tracks: [], via: 'none' };
    }
    const tracks = rankRows(data ?? [], limit);
    return { tracks, via: tracks.length > 0 ? 'recent-rows' : 'none' };
  } catch (e) {
    console.warn('[mostPlayed] Could not read scores:', e);
    return { tracks: [], via: 'none' };
  }
}
