// =============================================================================
// createParty.ts — start a party, with its roster
// =============================================================================
// CHANGELOG
// v1 — NEW. Extracted when "host again with the same roster" became the second
//   caller: creating a stage means generating a collision-free code, inserting
//   the row, and seeding the roster, and having two copies of that drift apart
//   is how the host ends up in a party with no singers on one path and a full
//   roster on the other.
// =============================================================================

import { supabase } from '@/integrations/supabase/client';
import { addParticipants } from './partyParticipants';

// I and O are left out: on a code read aloud across a room or squinted at on a
// screen they are indistinguishable from 1 and 0.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;
const MAX_CODE_ATTEMPTS = 5;

export function generatePartyCode(): string {
  return Array.from(
    { length: CODE_LENGTH },
    () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)],
  ).join('');
}

export interface CreatePartyInput {
  name: string;
  hostUserId: string;
  /** The host's display name — seeded as singer #1 and pre-claimed. */
  hostName: string;
  /** Everyone else, in the order they should appear. The host is added here. */
  participantNames: string[];
}

/**
 * Deliberately one shape with optional fields rather than a
 * `{ok:true,data} | {ok:false,error}` union. This project compiles with
 * `strict: false`, and without strictNullChecks TypeScript will not narrow a
 * union on a boolean literal discriminant — callers got "Property 'error'
 * does not exist" on the success arm. Check `ok` and `data` together.
 */
export interface CreatePartyOutcome {
  ok: boolean;
  data?: CreatePartyResult;
  error?: string;
}

export interface CreatePartyResult {
  code: string;
  stageId: string;
  /** Set when the stage was created but seeding its roster failed. */
  rosterWarning?: string;
}

/**
 * Creates a stage and seeds its roster.
 *
 * A roster failure is deliberately non-fatal: the party exists and the host can
 * add names from the stage screen, so returning an error here would throw away
 * a working party over a recoverable problem. The caller gets `rosterWarning`
 * instead and can mention it.
 */
export async function createParty(input: CreatePartyInput): Promise<CreatePartyOutcome> {
  const { name, hostUserId, hostName, participantNames } = input;

  const trimmedName = name.trim();
  if (!trimmedName) return { ok: false, error: 'A party needs a name' };

  // Host is always singer #1. Dedupe case-insensitively so re-hosting a roster
  // that already contains the host does not try to insert them twice.
  const roster: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [hostName, ...participantNames]) {
    const n = candidate.trim();
    const key = n.toLowerCase();
    if (!n || seen.has(key)) continue;
    seen.add(key);
    roster.push(n);
  }

  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
    const code = generatePartyCode();
    const { data, error } = await supabase
      .from('stages')
      .insert({
        code,
        name: trimmedName,
        host_user_id: hostUserId,
        num_participants: roster.length >= 2 ? roster.length : null,
      })
      .select('id')
      .single();

    if (!error && data) {
      const { error: rosterError } = await addParticipants(data.id, roster, {
        hostUserId,
        hostName,
      });
      if (rosterError) console.warn('[createParty] roster seed failed:', rosterError);
      return {
        ok: true,
        data: { code, stageId: data.id, rosterWarning: rosterError ?? undefined },
      };
    }

    // 23505 = unique violation on `code`; any other error is real, so stop.
    if (error?.code !== '23505') {
      console.error('[createParty] insert failed:', error);
      return { ok: false, error: 'Could not start party' };
    }
  }

  return { ok: false, error: 'Could not find a free party code — please try again' };
}

/** The roster names of an existing party, for re-hosting it with the same group. */
export async function rosterNamesOf(stageId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('stage_participants')
    .select('name, created_at')
    .eq('stage_id', stageId)
    .order('created_at', { ascending: true });

  if (error) { console.warn('[createParty] rosterNamesOf failed:', error.message); return []; }
  return (data ?? []).map(r => r.name as string);
}
