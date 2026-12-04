// Most Played is ranked from persisted song_attempts click rows.

export interface MostPlayedTrack {
  trackId: string;
  title: string;
  artist: string;
  thumbnail: string;
  source?: string;
  language?: string;
  plays: number;
  ready?: boolean;
}

export const MOST_PLAYED_LIMIT = 24;

type ClickRow = {
  track_id: string | null;
  title: string | null;
  artist: string | null;
  thumbnail_url: string | null;
  source: string | null;
};

/** Pure aggregation used by tests and any future trusted server fallback. */
export function rankRows(rows: ClickRow[], limit = MOST_PLAYED_LIMIT): MostPlayedTrack[] {
  const byTrack = new Map<string, MostPlayedTrack>();
  for (const row of rows) {
    const id = row?.track_id;
    if (!id) continue;
    const existing = byTrack.get(id);
    if (existing) {
      existing.plays++;
      if (!existing.thumbnail && row.thumbnail_url) existing.thumbnail = row.thumbnail_url;
      if (!existing.artist && row.artist) existing.artist = row.artist;
      continue;
    }
    byTrack.set(id, {
      trackId: id,
      title: row.title ?? 'Unknown song',
      artist: row.artist ?? '',
      thumbnail: row.thumbnail_url ?? '',
      source: row.source ?? undefined,
      plays: 1,
    });
  }
  return [...byTrack.values()]
    .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title))
    .slice(0, limit);
}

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
    plays: Number.isFinite(plays) ? plays : 0,
  };
}

export interface MostPlayedClient {
  rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }>;
}

export interface MostPlayedResult {
  tracks: MostPlayedTrack[];
  via: 'rpc' | 'none';
}

/**
 * song_attempts is intentionally private under RLS. The SECURITY DEFINER RPC
 * returns only aggregate track metadata/counts, never visitor or user data.
 */
export async function fetchMostPlayed(
  client: MostPlayedClient,
  limit = MOST_PLAYED_LIMIT,
): Promise<MostPlayedResult> {
  try {
    const { data, error } = await client.rpc('most_played_tracks', { row_limit: limit });
    if (error || !Array.isArray(data)) {
      console.warn('[mostPlayed] Could not load click ranking:', error);
      return { tracks: [], via: 'none' };
    }
    const tracks = data
      .map(row => fromRpcRow(row as Record<string, unknown>))
      .filter((track): track is MostPlayedTrack => track !== null);
    return { tracks, via: tracks.length ? 'rpc' : 'none' };
  } catch (error) {
    console.warn('[mostPlayed] Could not load click ranking:', error);
    return { tracks: [], via: 'none' };
  }
}
