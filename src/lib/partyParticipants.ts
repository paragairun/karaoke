// =============================================================================
// partyParticipants.ts — party roster helpers
// =============================================================================
// CHANGELOG
// v1 — NEW. Shared between CreateParty (roster entry), PartyStage (host
//   management + assignment) and PartyQueue (claiming + auto-assignment).
//
// A "participant" is a named singer in a party, stored in stage_participants.
// The roster is what makes "assign this song to Rahul" mean a real person
// rather than a string somebody typed twice with different spellings.
// =============================================================================

import { supabase } from '@/integrations/supabase/client';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Participant {
  id: string;
  stage_id: string;
  name: string;
  user_id: string | null;
  device_id: string | null;
  color_index: number;
  is_host: boolean;
  created_at: string;
}

// ─── Avatar colours ───────────────────────────────────────────────────────────
// Eight fixed pairs (background + text) so a participant keeps the same colour
// on the host screen, on every joined phone and in the queue list. Written out
// in full because Tailwind only generates classes it can see in the source —
// a runtime-built `bg-${color}-500/20` is never emitted.

export const PARTICIPANT_COLORS: Array<{ bg: string; text: string; ring: string; dot: string }> = [
  { bg: 'bg-pink-500/20',    text: 'text-pink-500',    ring: 'ring-pink-500/40',    dot: 'bg-pink-500' },
  { bg: 'bg-violet-500/20',  text: 'text-violet-500',  ring: 'ring-violet-500/40',  dot: 'bg-violet-500' },
  { bg: 'bg-sky-500/20',     text: 'text-sky-500',     ring: 'ring-sky-500/40',     dot: 'bg-sky-500' },
  { bg: 'bg-emerald-500/20', text: 'text-emerald-500', ring: 'ring-emerald-500/40', dot: 'bg-emerald-500' },
  { bg: 'bg-amber-500/20',   text: 'text-amber-600',   ring: 'ring-amber-500/40',   dot: 'bg-amber-500' },
  { bg: 'bg-rose-500/20',    text: 'text-rose-500',    ring: 'ring-rose-500/40',    dot: 'bg-rose-500' },
  { bg: 'bg-teal-500/20',    text: 'text-teal-500',    ring: 'ring-teal-500/40',    dot: 'bg-teal-500' },
  { bg: 'bg-orange-500/20',  text: 'text-orange-600',  ring: 'ring-orange-500/40',  dot: 'bg-orange-500' },
];

export function colorFor(index: number | null | undefined) {
  return PARTICIPANT_COLORS[((index ?? 0) % PARTICIPANT_COLORS.length + PARTICIPANT_COLORS.length) % PARTICIPANT_COLORS.length];
}

/** First letter of the name, for the avatar chip. */
export function participantInitial(name: string): string {
  const t = name.trim();
  return t ? t.charAt(0).toUpperCase() : '?';
}

// ─── Claim persistence ────────────────────────────────────────────────────────
// Which roster entry THIS browser has claimed, per party. Kept in localStorage
// (not sessionStorage) so a participant who closes the tab and comes back to
// the same party is still themselves — the server row is the source of truth,
// this is only a fast path that avoids re-asking on every page load.

const claimKey = (code: string) => `kp_party_claim_${code.toUpperCase()}`;

export function getClaimedParticipantId(code: string): string | null {
  try { return localStorage.getItem(claimKey(code)); } catch { return null; }
}

export function setClaimedParticipantId(code: string, participantId: string): void {
  try { localStorage.setItem(claimKey(code), participantId); } catch { /* private mode */ }
}

export function clearClaimedParticipant(code: string): void {
  try { localStorage.removeItem(claimKey(code)); } catch { /* private mode */ }
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export async function fetchParticipants(stageId: string): Promise<Participant[]> {
  const { data, error } = await supabase
    .from('stage_participants')
    .select('id, stage_id, name, user_id, device_id, color_index, is_host, created_at')
    .eq('stage_id', stageId)
    .order('created_at', { ascending: true });

  if (error) { console.warn('[party] fetchParticipants failed:', error.message); return []; }
  return (data ?? []) as Participant[];
}

/**
 * Adds names to a party's roster. Colours are assigned by position so the
 * first eight singers each get a distinct one. Duplicate names (case-
 * insensitive) are rejected by a unique index, so they are filtered out here
 * first rather than failing the whole insert.
 */
export async function addParticipants(
  stageId: string,
  names: string[],
  opts: {
    startIndex?: number;
    hostUserId?: string | null;
    hostName?: string | null;
    /**
     * Insert the rows already claimed by this user/device instead of leaving
     * them open. Used when somebody adds THEMSELVES from a joined phone: the
     * "Participants can add themselves" RLS policy requires user_id =
     * auth.uid(), so inserting unclaimed and claiming afterwards was refused
     * outright. Claiming inline also closes the window where two people could
     * race for the same newly added name.
     */
    claimFor?: { userId: string; deviceId: string } | null;
  } = {},
): Promise<{ added: Participant[]; error: string | null }> {
  const startIndex = opts.startIndex ?? 0;
  const seen = new Set<string>();
  const rows = names
    .map(n => n.trim())
    .filter(n => {
      const key = n.toLowerCase();
      if (!n || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((name, i) => {
      // The entry matching the host's own display name is marked is_host and
      // pre-claimed, so the host device never has to claim a name.
      const isHost = !!opts.hostName && name.toLowerCase() === opts.hostName.trim().toLowerCase();
      return {
        stage_id: stageId,
        name,
        color_index: (startIndex + i) % PARTICIPANT_COLORS.length,
        is_host: isHost,
        user_id: isHost ? (opts.hostUserId ?? null) : (opts.claimFor?.userId ?? null),
        device_id: isHost ? null : (opts.claimFor?.deviceId ?? null),
      };
    });

  if (rows.length === 0) return { added: [], error: null };

  const { data, error } = await supabase
    .from('stage_participants')
    .insert(rows)
    .select('id, stage_id, name, user_id, device_id, color_index, is_host, created_at');

  if (error) {
    // 23505 = unique violation: that name is already on this party's roster.
    const msg = error.code === '23505'
      ? 'That name is already in this party'
      : 'Could not add participant';
    return { added: [], error: msg };
  }
  return { added: (data ?? []) as Participant[], error: null };
}

/**
 * Claims a roster entry for the signed-in user on this device.
 * The RLS policy allows this only when the row is unclaimed or already theirs,
 * so two people racing for the same name cannot both win — the loser gets an
 * error and picks another name.
 */
export async function claimParticipant(
  participantId: string,
  userId: string,
  deviceId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { data, error } = await supabase
    .from('stage_participants')
    .update({ user_id: userId, device_id: deviceId })
    .eq('id', participantId)
    .is('user_id', null)    // only an unclaimed row — guards the race
    .select('id');

  if (error) {
    return { ok: false, error: error.code === '23505'
      ? 'You have already claimed a name in this party'
      : 'Could not claim that name' };
  }
  // No error but no row updated = the `.is('user_id', null)` filter matched
  // nothing, i.e. somebody claimed this name between the roster loading and
  // the tap landing.
  if (!data || data.length === 0) {
    return { ok: false, error: 'Someone just took that name — pick another' };
  }
  return { ok: true, error: null };
}

/** Releases this device's claim so another person can take the name. */
export async function releaseParticipant(participantId: string, userId: string): Promise<void> {
  await supabase
    .from('stage_participants')
    .update({ user_id: null, device_id: null })
    .eq('id', participantId)
    .eq('user_id', userId);
}
