import { describe, it, expect, vi } from 'vitest';
import {
  rankRows,
  fetchMostPlayed,
  MOST_PLAYED_LIMIT,
  RECENT_ROW_LIMIT,
  type MostPlayedClient,
} from './mostPlayed';

// ─── Harness ──────────────────────────────────────────────────────────────────

const row = (over: Partial<Record<string, string | null>> = {}) => ({
  track_id: 'a',
  song_title: 'Tum Hi Ho',
  song_artist: 'Arijit Singh',
  thumbnail_url: 'https://art/a.jpg',
  track_source: 'saavn',
  track_language: 'hindi',
  ...over,
}) as never;

/** A client whose RPC and table reads are each controllable. */
function client(opts: {
  rpc?: { data?: unknown; error?: unknown } | (() => never);
  rows?: { data?: unknown[] | null; error?: unknown };
  capture?: { limit?: number; columns?: string; order?: string };
}): MostPlayedClient {
  return {
    rpc: async () => {
      if (typeof opts.rpc === 'function') opts.rpc();
      const spec = typeof opts.rpc === 'function' ? undefined : opts.rpc;
      return { data: spec?.data ?? null, error: spec?.error ?? null };
    },
    from: () => ({
      select: (columns: string) => {
        if (opts.capture) opts.capture.columns = columns;
        return {
          order: (column: string) => {
            if (opts.capture) opts.capture.order = column;
            return {
              limit: async (n: number) => {
                if (opts.capture) opts.capture.limit = n;
                return {
                  data: (opts.rows?.data ?? null) as never,
                  error: opts.rows?.error ?? null,
                };
              },
            };
          },
        };
      },
    }),
  } as MostPlayedClient;
}

// ─── Ranking ──────────────────────────────────────────────────────────────────

describe('rankRows', () => {
  it('counts a track once per time it was sung', () => {
    const ranked = rankRows([row(), row(), row({ track_id: 'b', song_title: 'Kesariya' })]);

    expect(ranked).toHaveLength(2);
    expect(ranked[0]).toMatchObject({ trackId: 'a', plays: 2 });
    expect(ranked[1]).toMatchObject({ trackId: 'b', plays: 1 });
  });

  it('breaks ties by title, so the order does not shuffle between loads', () => {
    // Without a tiebreak the order depends on whichever row Postgres returned
    // first, and the home page would reorder itself on every visit.
    const ranked = rankRows([
      row({ track_id: 'z', song_title: 'Zinda' }),
      row({ track_id: 'm', song_title: 'Malang' }),
    ]);

    expect(ranked.map(t => t.title)).toEqual(['Malang', 'Zinda']);
  });

  it('skips a row with no track id rather than rendering a dead tile', () => {
    // A card with nothing to open is worse than one fewer card.
    const ranked = rankRows([row({ track_id: null }), row({ track_id: 'b' })]);

    expect(ranked).toHaveLength(1);
    expect(ranked[0].trackId).toBe('b');
  });

  it('fills artwork from a later play when the first had none', () => {
    // The same track gets recorded with and without artwork depending on
    // which catalogue the singer found it through.
    const ranked = rankRows([
      row({ thumbnail_url: null }),
      row({ thumbnail_url: 'https://art/late.jpg' }),
    ]);

    expect(ranked[0].thumbnail).toBe('https://art/late.jpg');
  });

  it('fills a missing artist the same way', () => {
    const ranked = rankRows([row({ song_artist: null }), row({ song_artist: 'Arijit Singh' })]);
    expect(ranked[0].artist).toBe('Arijit Singh');
  });

  it('names an untitled song rather than showing a blank card', () => {
    expect(rankRows([row({ song_title: null })])[0].title).toBe('Unknown song');
  });

  it('honours the limit', () => {
    const many = Array.from({ length: 50 }, (_, i) => row({ track_id: `t${i}` }));
    expect(rankRows(many, 5)).toHaveLength(5);
  });

  it('returns nothing for no rows', () => {
    expect(rankRows([])).toEqual([]);
  });
});

// ─── Fetching ─────────────────────────────────────────────────────────────────

describe('fetchMostPlayed', () => {
  it('prefers the RPC, which counts in Postgres against an index', async () => {
    const result = await fetchMostPlayed(client({
      rpc: { data: [{ track_id: 'a', song_title: 'Tum Hi Ho', song_artist: 'Arijit Singh', plays: 42 }] },
    }));

    expect(result.via).toBe('rpc');
    expect(result.tracks[0]).toMatchObject({ trackId: 'a', plays: 42 });
  });

  it('falls back to recent rows when the RPC does not exist yet', async () => {
    // Expected until the migration is applied. The feature has to work before
    // then, or it cannot ship without a hand-applied database change.
    const result = await fetchMostPlayed(client({
      rpc: { error: { message: 'function most_played_tracks does not exist' } },
      rows: { data: [row(), row()] },
    }));

    expect(result.via).toBe('recent-rows');
    expect(result.tracks[0].plays).toBe(2);
  });

  it('falls back when the RPC throws rather than returning an error', async () => {
    const result = await fetchMostPlayed(client({
      rpc: () => { throw new Error('network'); },
      rows: { data: [row()] },
    }));

    expect(result.via).toBe('recent-rows');
  });

  it('falls back when the RPC answers with nothing', async () => {
    // An empty result is not an answer: a platform with plays in it should
    // not show an empty feed because the function returned [].
    const result = await fetchMostPlayed(client({
      rpc: { data: [] },
      rows: { data: [row()] },
    }));

    expect(result.via).toBe('recent-rows');
  });

  it('reads only the columns it needs, newest first, bounded', async () => {
    // This runs on a phone on mobile data. An unbounded select on scores
    // would be the most expensive thing on the home page.
    const capture: { limit?: number; columns?: string; order?: string } = {};
    await fetchMostPlayed(client({ rpc: { error: {} }, rows: { data: [] }, capture }));

    expect(capture.limit).toBe(RECENT_ROW_LIMIT);
    expect(capture.order).toBe('created_at');
    expect(capture.columns).not.toContain('*');
    expect(capture.columns).toContain('track_id');
    expect(capture.columns).not.toContain('user_id');
  });

  it('returns an empty feed rather than throwing when scores cannot be read', async () => {
    // An RLS denial, or offline. The home page shows its empty state; this is
    // a feed, not something worth an error dialog.
    const result = await fetchMostPlayed(client({
      rpc: { error: {} },
      rows: { error: { message: 'permission denied' } },
    }));

    expect(result).toEqual({ tracks: [], via: 'none' });
  });

  it('reports "none" when nobody has sung anything yet', async () => {
    const result = await fetchMostPlayed(client({ rpc: { error: {} }, rows: { data: [] } }));
    expect(result.via).toBe('none');
  });

  it('asks for as many as the feed shows', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    const c = { ...client({ rows: { data: [] } }), rpc } as MostPlayedClient;

    await fetchMostPlayed(c);

    expect(rpc).toHaveBeenCalledWith('most_played_tracks', { row_limit: MOST_PLAYED_LIMIT });
  });
});
