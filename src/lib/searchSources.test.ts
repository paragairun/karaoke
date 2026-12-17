import { describe, it, expect, vi } from 'vitest';
import { searchAllSources, SEARCH_TIERS, type SearchTier } from './searchSources';

interface T { id: string }
const track = (id: string): T => ({ id });

/** An invoke that answers each tier with the given tracks, after a delay. */
function responder(spec: Partial<Record<SearchTier, { tracks?: T[]; delayMs?: number; error?: unknown; throws?: boolean }>>) {
  return async (tier: SearchTier) => {
    const s = spec[tier] ?? { tracks: [] };
    if (s.delayMs) await new Promise(r => setTimeout(r, s.delayMs));
    if (s.throws) throw new Error(`${tier} unreachable`);
    if (s.error) return { error: s.error };
    return { data: { tracks: s.tracks ?? [] } };
  };
}

describe('searchAllSources', () => {
  it('queries every source', async () => {
    const invoke = vi.fn(responder({}));
    await searchAllSources<T>({ query: 'tum hi ho', invoke, onTracks: () => {} });

    expect(invoke).toHaveBeenCalledTimes(SEARCH_TIERS.length);
    for (const tier of SEARCH_TIERS) {
      expect(invoke).toHaveBeenCalledWith(tier, 'tum hi ho');
    }
  });

  it('reports results as each source lands, not after both', async () => {
    // THE WHOLE POINT. Both sources run on Render's free tier, which takes
    // 30-50s to wake from idle. Waiting for the slower one freezes "add a
    // song" even when the other answered in a second.
    const calls: number[] = [];
    await searchAllSources<T>({
      query: 'x',
      invoke: responder({
        jiosaavn: { tracks: [track('a')] },
        gaana: { tracks: [track('b')], delayMs: 30 },
      }),
      onTracks: ts => calls.push(ts.length),
    });

    expect(calls).toEqual([1, 2]);
  });

  it('keeps the fast source when the slow one dies', async () => {
    let last: T[] = [];
    const result = await searchAllSources<T>({
      query: 'x',
      invoke: responder({
        jiosaavn: { tracks: [track('a'), track('b')] },
        gaana: { throws: true },
      }),
      onTracks: ts => { last = ts; },
    });

    expect(last.map(t => t.id)).toEqual(['a', 'b']);
    expect(result.answered).toEqual(['jiosaavn']);
    expect(result.failed).toEqual(['gaana']);
  });

  it('treats an error field as a failure, not as empty results', async () => {
    // supabase.functions.invoke resolves with { error } rather than throwing,
    // so a search that only checked for exceptions would record a dead source
    // as one that answered with nothing.
    const result = await searchAllSources<T>({
      query: 'x',
      invoke: responder({ jiosaavn: { error: new Error('502') }, gaana: { tracks: [track('a')] } }),
      onTracks: () => {},
    });

    expect(result.failed).toEqual(['jiosaavn']);
    expect(result.answered).toEqual(['gaana']);
  });

  it('never rejects, even when every source is down', async () => {
    const result = await searchAllSources<T>({
      query: 'x',
      invoke: responder({ jiosaavn: { throws: true }, gaana: { throws: true } }),
      onTracks: () => {},
    });

    expect(result.total).toBe(0);
    expect(result.failed).toHaveLength(SEARCH_TIERS.length);
  });

  it('does not report the same song twice when both sources have it', async () => {
    let last: T[] = [];
    await searchAllSources<T>({
      query: 'x',
      invoke: responder({
        jiosaavn: { tracks: [track('a'), track('b')] },
        gaana: { tracks: [track('b'), track('c')], delayMs: 10 },
      }),
      onTracks: ts => { last = ts; },
    });

    expect(last.map(t => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('does not call back when a source adds nothing new', async () => {
    // An empty source, or one that only repeats what is already on screen,
    // must not cause a re-render that could reset scroll position.
    const onTracks = vi.fn();
    await searchAllSources<T>({
      query: 'x',
      invoke: responder({ jiosaavn: { tracks: [track('a')] }, gaana: { tracks: [track('a')], delayMs: 10 } }),
      onTracks,
    });

    expect(onTracks).toHaveBeenCalledTimes(1);
  });

  it('hands out a copy, so state cannot change underneath the caller', async () => {
    const snapshots: T[][] = [];
    await searchAllSources<T>({
      query: 'x',
      invoke: responder({
        jiosaavn: { tracks: [track('a')] },
        gaana: { tracks: [track('b')], delayMs: 10 },
      }),
      onTracks: ts => snapshots.push(ts),
    });

    // The first snapshot must still hold one track after the second arrived.
    expect(snapshots[0]).toHaveLength(1);
    expect(snapshots[1]).toHaveLength(2);
  });

  it('ignores a track with no id rather than letting it through twice', async () => {
    let last: T[] = [];
    await searchAllSources<T>({
      query: 'x',
      invoke: async () => ({ data: { tracks: [{ id: '' } as T, track('a')] } }),
      onTracks: ts => { last = ts; },
    });

    expect(last.map(t => t.id)).toEqual(['a']);
  });

  it('survives a response with no tracks field', async () => {
    const result = await searchAllSources<T>({
      query: 'x',
      invoke: async () => ({ data: null }),
      onTracks: () => {},
    });

    expect(result.total).toBe(0);
    expect(result.failed).toHaveLength(0);
  });

  it('does not search on an empty query', async () => {
    const invoke = vi.fn(responder({}));
    const result = await searchAllSources<T>({ query: '   ', invoke, onTracks: () => {} });

    expect(invoke).not.toHaveBeenCalled();
    expect(result.total).toBe(0);
  });

  it('trims the query, so a stray space is not a different search', async () => {
    const invoke = vi.fn(responder({}));
    await searchAllSources<T>({ query: '  tum hi ho  ', invoke, onTracks: () => {} });

    expect(invoke).toHaveBeenCalledWith('jiosaavn', 'tum hi ho');
  });
});
