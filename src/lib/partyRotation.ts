// =============================================================================
// partyRotation.ts — fair turn ordering for a party queue
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHY THIS EXISTS
// ---------------
// The queue was pure insertion order, so a party rewarded whoever queued
// fastest. One enthusiastic person with a phone could line up six songs while
// someone who came to listen-and-maybe-sing never got a turn. That is the
// usual way a karaoke night goes wrong, and it is not a scheduling detail —
// it decides who has a good evening.
//
// With a roster (stage_participants) the app knows who everyone is, so it can
// cycle turns instead. This module is the scheduler, kept pure — it takes
// plain data and returns an order, touching no Supabase client and no React
// state — so it can be reasoned about and tested on its own.
//
// THE RULE
// --------
// Everyone gets their 1st song before anyone gets their 2nd, counting songs
// already sung tonight. Within that, whoever sang longest ago goes first;
// then whoever queued earliest.
//
// A duet counts as a turn for BOTH singers. Without that, two people could
// duet repeatedly and keep their solo counts low, which is exactly the
// monopoly this is meant to prevent.
//
// Songs with no singer assigned cannot be rotated — there is nobody to rotate
// them against — so they keep their relative order and go last.
// =============================================================================

export interface RotatableSong {
  id: string;
  participant_id: string | null;
  participant_id_2: string | null;
  position: number;
  created_at: string;
}

export interface SungSong {
  participant_id: string | null;
  participant_id_2: string | null;
  created_at: string;
}

/** Everyone who sings on a song: one name, or two for a duet. */
function singersOf(song: { participant_id: string | null; participant_id_2: string | null }): string[] {
  const out: string[] = [];
  if (song.participant_id) out.push(song.participant_id);
  if (song.participant_id_2) out.push(song.participant_id_2);
  return out;
}

function timeOf(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Returns the queued songs in fair rotation order.
 *
 * @param queued    songs still to be sung, any order
 * @param sung      songs already performed tonight (status completed/skipped),
 *                  used so the rotation picks up where the evening left off
 *                  rather than restarting from zero every time it runs
 */
export function fairOrder(queued: RotatableSong[], sung: SungSong[]): RotatableSong[] {
  if (queued.length <= 1) return queued.slice();

  // ── Tally the evening so far ──────────────────────────────────────────────
  // turns:   how many songs each person has already had
  // lastAt:  when they last sang, so the person who sang longest ago is next
  const turns = new Map<string, number>();
  const lastAt = new Map<string, number>();

  for (const s of sung) {
    const t = timeOf(s.created_at);
    for (const p of singersOf(s)) {
      turns.set(p, (turns.get(p) ?? 0) + 1);
      lastAt.set(p, Math.max(lastAt.get(p) ?? 0, t));
    }
  }

  // ── Split assigned from unassigned ────────────────────────────────────────
  const assigned: RotatableSong[] = [];
  const unassigned: RotatableSong[] = [];
  for (const s of queued) {
    (s.participant_id ? assigned : unassigned).push(s);
  }

  // Each person's own songs stay in the order they queued them — a singer who
  // lined up a warm-up then a showstopper gets them in that order.
  const byQueueTime = (a: RotatableSong, b: RotatableSong) =>
    timeOf(a.created_at) - timeOf(b.created_at) || a.position - b.position || a.id.localeCompare(b.id);

  const lanes = new Map<string, RotatableSong[]>();
  for (const s of assigned.slice().sort(byQueueTime)) {
    const owner = s.participant_id!;      // non-null: it is in `assigned`
    const lane = lanes.get(owner);
    if (lane) lane.push(s); else lanes.set(owner, [s]);
  }

  // ── Emit round-robin ──────────────────────────────────────────────────────
  // `seq` stands in for "just sang" when scheduling: once someone is given a
  // slot in this pass, their lastAt jumps past every real timestamp so they
  // fall to the back of the tie-break. It only has to be monotonic.
  let seq = Date.now() + 1;
  const result: RotatableSong[] = [];

  while (lanes.size > 0) {
    let bestOwner: string | null = null;
    let bestKey: [number, number, number] | null = null;

    for (const [owner, lane] of lanes) {
      const key: [number, number, number] = [
        turns.get(owner) ?? 0,          // fewest turns so far wins
        lastAt.get(owner) ?? 0,         // then whoever sang longest ago
        timeOf(lane[0].created_at),     // then whoever queued earliest
      ];
      if (
        bestKey === null ||
        key[0] < bestKey[0] ||
        (key[0] === bestKey[0] && key[1] < bestKey[1]) ||
        (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] < bestKey[2])
      ) {
        bestKey = key;
        bestOwner = owner;
      }
    }

    const lane = lanes.get(bestOwner!)!;
    const song = lane.shift()!;
    if (lane.length === 0) lanes.delete(bestOwner!);
    result.push(song);

    // Credit the turn to everyone who sings it — both halves of a duet.
    for (const p of singersOf(song)) {
      turns.set(p, (turns.get(p) ?? 0) + 1);
      lastAt.set(p, seq);
    }
    seq += 1;
  }

  // Unassigned songs cannot be rotated; keep their order and put them last.
  return result.concat(unassigned.slice().sort(byQueueTime));
}

/**
 * Position values to write so every device renders the same fair order.
 * Returns only the songs whose position actually changes, so a no-op re-sort
 * costs no writes.
 */
export function positionUpdates(ordered: RotatableSong[]): Array<{ id: string; position: number }> {
  const updates: Array<{ id: string; position: number }> = [];
  ordered.forEach((song, i) => {
    const next = i + 1;
    if (song.position !== next) updates.push({ id: song.id, position: next });
  });
  return updates;
}

/**
 * Whose turn is coming, in order, for the "up next" strip. Skips repeats so a
 * singer with three queued songs is not listed three times in a row.
 */
export function upcomingSingers(ordered: RotatableSong[], limit = 5): string[] {
  const out: string[] = [];
  for (const song of ordered) {
    for (const p of singersOf(song)) {
      if (out[out.length - 1] !== p && !out.includes(p)) out.push(p);
      if (out.length >= limit) return out;
    }
  }
  return out;
}
