import { describe, it, expect, vi } from 'vitest';
import {
  rankRows,
  fetchMostPlayed,
  MOST_PLAYED_LIMIT,
  type MostPlayedClient,
} from './mostPlayed';

// ─── Harness ──────────────────────────────────────────────────────────────────

const row = (over: Partial<Record<string, string | null>> = {}) => ({
  track_id: 'a',
  title: 'Tum Hi Ho',
  artist: 'Arijit Singh',
  thumbnail_url: 'https://art/a.jpg',
  source: 'saavn',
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
  it('counts a track once per recorded click', () => {
    const ranked = rankRows([row(), row(), row({ track_id: 'b', title: 'Kesariya' })]);

    expect(ranked).toHaveLength(2);
    expect(ranked[0]).toMatchObject({ trackId: 'a', plays: 2 });
    expect(ranked[1]).toMatchObject({ trackId: 'b', plays: 1 });
  });

  it('breaks ties by title, so the order does not shuffle between loads', () => {
    // Without a tiebreak the order depends on whichever row Postgres returned
    // first, and the home page would reorder itself on every visit.
    const ranked = rankRows([
      row({ track_id: 'z', title: 'Zinda' }),
      row({ track_id: 'm', title: 'Malang' }),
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
    const ranked = rankRows([row({ artist: null }), row({ artist: 'Arijit Singh' })]);
    expect(ranked[0].artist).toBe('Arijit Singh');
  });

  it('names an untitled song rather than showing a blank card', () => {
    expect(rankRows([row({ title: null })])[0].title).toBe('Unknown song');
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
  it('uses the database RPC, which aggregates song_attempts clicks privately', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ track_id: 'a', song_title: 'Tum Hi Ho', song_artist: 'Arijit Singh', plays: 42 }],
      error: null,
    });
    const result = await fetchMostPlayed({ rpc } as unknown as MostPlayedClient);

    expect(rpc).toHaveBeenCalledWith('most_played_tracks', { row_limit: MOST_PLAYED_LIMIT });
    expect(result.via).toBe('rpc');
    expect(result.tracks[0]).toMatchObject({ trackId: 'a', plays: 42 });
  });

  it('returns an empty feed when the RPC is unavailable without exposing private attempt rows', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'function unavailable' } });
    const result = await fetchMostPlayed({ rpc } as unknown as MostPlayedClient);
    expect(result).toEqual({ tracks: [], via: 'none' });
  });

  it('returns an empty feed when the RPC throws', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('network'));
    const result = await fetchMostPlayed({ rpc } as unknown as MostPlayedClient);
    expect(result).toEqual({ tracks: [], via: 'none' });
  });

  it('returns an empty feed when there are no clicks yet', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    const result = await fetchMostPlayed({ rpc } as unknown as MostPlayedClient);
    expect(result).toEqual({ tracks: [], via: 'none' });
  });
});
