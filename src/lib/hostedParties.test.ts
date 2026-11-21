import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── Harness ──────────────────────────────────────────────────────────────────
// The query is a builder chain ending in a thenable, so each link returns the
// same object and the final `await` resolves to whatever `result` holds.

const result: { data: unknown; error: unknown } = { data: [], error: null };
const calls: { select?: string; eq?: [string, string]; order?: [string, unknown]; limit?: number } = {};

const builder = {
  select: vi.fn((cols: string) => { calls.select = cols; return builder; }),
  eq: vi.fn((col: string, val: string) => { calls.eq = [col, val]; return builder; }),
  order: vi.fn((col: string, opts: unknown) => { calls.order = [col, opts]; return builder; }),
  limit: vi.fn((n: number) => { calls.limit = n; return Promise.resolve(result); }),
};

vi.mock('@/integrations/supabase/client', () => ({
  supabase: { from: vi.fn(() => builder) },
}));

import { fetchHostedParties, SELECTED_COLUMNS } from './hostedParties';

beforeEach(() => {
  result.data = [];
  result.error = null;
  vi.clearAllMocks();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('the column list', () => {
  // Columns the live `stages` table demonstrably has, because a query asking
  // for them works in production today:
  //   code, is_active            JoinParty.tsx
  //   id, name, host_user_id,
  //   fair_order                 PartyStage.tsx
  //   num_participants           createParty.ts insert
  //   created_at                 ordering has always worked on this query
  //
  // The table itself was created outside this repo's migrations, so this list
  // — not a migration — is the only record of its real shape. `updated_at` was
  // in the profile's SELECT and in none of the above, which is what made the
  // whole query 400 and the parties list silently empty.
  const KNOWN_COLUMNS = new Set([
    'id', 'code', 'name', 'host_user_id', 'is_active',
    'fair_order', 'num_participants', 'created_at',
  ]);

  it('asks only for columns the table is known to have', () => {
    for (const col of SELECTED_COLUMNS.split(',').map(c => c.trim())) {
      // A column PostgREST does not recognise fails the REQUEST, not just that
      // column — one wrong name empties the entire list.
      expect(KNOWN_COLUMNS, `unknown column "${col}" in the profile query`).toContain(col);
    }
  });

  it('does not ask for updated_at', () => {
    // Named explicitly because this is the column that caused the bug, and
    // because it reads like a harmless thing to add back.
    expect(SELECTED_COLUMNS).not.toContain('updated_at');
  });
});

describe('fetchHostedParties', () => {
  it('queries this host, newest first', async () => {
    await fetchHostedParties('user-1');

    expect(calls.select).toBe(SELECTED_COLUMNS);
    expect(calls.eq).toEqual(['host_user_id', 'user-1']);
    expect(calls.order).toEqual(['created_at', { ascending: false }]);
    expect(calls.limit).toBe(100);
  });

  it('returns the rows it was given', async () => {
    result.data = [{ id: 'a', code: 'WXYZ', name: 'Musical Nights', created_at: '2026-11-20', is_active: true }];

    const { parties, error } = await fetchHostedParties('user-1');

    expect(error).toBeNull();
    expect(parties).toHaveLength(1);
    expect(parties[0].code).toBe('WXYZ');
  });

  it('reports a failure instead of looking like an empty profile', async () => {
    // This is the whole point of the module. A 400 used to be indistinguishable
    // from "you have never hosted a party", so a broken query looked like a new
    // account and nobody had any reason to go looking.
    result.error = { message: 'column stages.updated_at does not exist' };

    const { parties, error } = await fetchHostedParties('user-1');

    expect(parties).toEqual([]);
    expect(error).toBe('column stages.updated_at does not exist');
  });

  it('treats a genuinely empty result as empty, not broken', async () => {
    result.data = [];

    const { parties, error } = await fetchHostedParties('user-1');

    expect(parties).toEqual([]);
    expect(error).toBeNull();
  });

  it('survives a null data payload', async () => {
    result.data = null;

    const { parties, error } = await fetchHostedParties('user-1');

    expect(parties).toEqual([]);
    expect(error).toBeNull();
  });

  it('does not query at all without a user', async () => {
    const { parties, error } = await fetchHostedParties('');

    expect(builder.select).not.toHaveBeenCalled();
    expect(parties).toEqual([]);
    expect(error).toBeNull();
  });
});
