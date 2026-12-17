// =============================================================================
// hostedParties.ts — the parties this user has hosted
// =============================================================================
// CHANGELOG
// v1 — NEW. Extracted from Profile.tsx while fixing "a party I create never
//   appears in my profile".
//
// WHY THIS EXISTS
// ---------------
// Two bugs lived in the inline version, and both were invisible.
//
// 1. THE COLUMN LIST. The query asked for `updated_at`, and nothing in the app
//    ever rendered it — it was selected, stored in state, and dropped. Every
//    other read of `stages` in the app asks only for columns created by a
//    migration in this repo (code, name, host_user_id, is_active, fair_order,
//    num_participants, created_at); `updated_at` is created by none of them.
//    The `stages` table predates this repo's migrations — it was created
//    through the Lovable UI, so its real column set cannot be read from here —
//    which makes "this one query asks for a column no other query asks for and
//    no migration creates" the first thing to remove, not the last.
//
//    PostgREST answers a request for a column the table does not have with
//    42703 and an HTTP 400. No rows, and an error object.
//
// 2. THE DISCARDED ERROR. That error object went into `.then(({ data }) => …)`,
//    which destructures `data` and nothing else. So a 400, an RLS denial and a
//    genuinely empty account all rendered the same empty state, with the same
//    "No parties hosted yet" and the same button. There was nothing on screen,
//    and nothing in the console, that could tell them apart — which is why this
//    survived as long as it did.
//
// The fix for the second is the one that matters long-term: this function
// returns the error instead of swallowing it, the caller shows it, and the
// next thing that breaks here says so out loud rather than looking like an
// empty profile.
// =============================================================================

import { supabase } from '@/integrations/supabase/client';

/**
 * A hosted party, as the profile needs it.
 *
 * Deliberately NOT the full `stages` row. Adding a field here means adding a
 * column to SELECTED_COLUMNS, and that is the line that has to be checked
 * against a migration — see the note above.
 */
export interface HostedParty {
  id: string;
  code: string;
  name: string;
  created_at: string;
  is_active: boolean;
}

/**
 * Every column this query asks for, and no more.
 *
 * Exported so the test can assert it against the columns the migrations
 * actually create. A column added here without a migration behind it takes the
 * whole list down with it — PostgREST rejects the request, it does not skip
 * the unknown column.
 */
export const SELECTED_COLUMNS = 'id, code, name, created_at, is_active';

/** How many parties the profile lists. A host with more has a different problem. */
const MAX_PARTIES = 100;

export interface HostedPartiesResult {
  parties: HostedParty[];
  /** Human-readable reason the list is empty, or null when it genuinely is. */
  error: string | null;
}

/**
 * Parties hosted by `userId`, newest first.
 *
 * Never throws and never returns undefined: a failure comes back as an empty
 * list plus a reason, so the caller can show the reason instead of an empty
 * state that lies.
 */
export async function fetchHostedParties(userId: string): Promise<HostedPartiesResult> {
  if (!userId) return { parties: [], error: null };

  const { data, error } = await supabase
    .from('stages')
    .select(SELECTED_COLUMNS)
    .eq('host_user_id', userId)
    .order('created_at', { ascending: false })
    .limit(MAX_PARTIES);

  if (error) {
    console.warn('[hostedParties] query failed:', error);
    return { parties: [], error: error.message || 'Could not load your parties' };
  }

  return { parties: (data ?? []) as unknown as HostedParty[], error: null };
}
