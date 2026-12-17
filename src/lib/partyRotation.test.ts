import { describe, it, expect, beforeEach } from 'vitest';
import {
  fairOrder, positionUpdates, upcomingSingers,
  type RotatableSong, type SungSong,
} from './partyRotation';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const T0 = Date.parse('2026-11-12T18:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

let seq = 0;
function song(participant: string | null, minutes: number, second: string | null = null): RotatableSong {
  seq += 1;
  return {
    id: `q${seq}`,
    participant_id: participant,
    participant_id_2: second,
    position: seq,
    created_at: at(minutes),
  };
}
function sung(participant: string | null, minutes: number, second: string | null = null): SungSong {
  return { participant_id: participant, participant_id_2: second, created_at: at(minutes) };
}

/** Readable assertion target: who sings each song, in order. */
const singers = (rows: RotatableSong[]) =>
  rows.map(r => (r.participant_id_2 ? `${r.participant_id}+${r.participant_id_2}` : String(r.participant_id)));

beforeEach(() => { seq = 0; });

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('fairOrder', () => {
  it('stops one person monopolising the queue', () => {
    // The reason this module exists: Amit queues four songs before anyone else
    // has queued one. Insertion order would give him the first four slots.
    const queue = [
      song('amit', 1), song('amit', 2), song('amit', 3), song('amit', 4),
      song('bina', 5), song('chip', 6),
    ];
    expect(singers(fairOrder(queue, []))).toEqual([
      'amit', 'bina', 'chip', 'amit', 'amit', 'amit',
    ]);
  });

  it('counts songs already sung tonight rather than restarting', () => {
    // Amit has had two turns, Bina none. Bina is owed the next slot even
    // though Amit queued first.
    const queue = [song('amit', 10), song('bina', 11)];
    const history = [sung('amit', 1), sung('amit', 5)];
    expect(singers(fairOrder(queue, history))).toEqual(['bina', 'amit']);
  });

  it('credits a duet as a turn for both singers', () => {
    // Otherwise two people could duet repeatedly, keep their solo counts low,
    // and crowd out everyone else — the monopoly this prevents, wearing a hat.
    const queue = [
      song('amit', 1, 'bina'),
      song('amit', 2),
      song('bina', 3),
      song('chip', 4),
    ];
    expect(singers(fairOrder(queue, []))).toEqual(['amit+bina', 'chip', 'amit', 'bina']);
  });

  it('puts unrotatable songs last without reshuffling them', () => {
    const queue = [song(null, 1), song('amit', 2), song(null, 3), song('bina', 4)];
    const result = fairOrder(queue, []);
    expect(singers(result)).toEqual(['amit', 'bina', 'null', 'null']);
    // The two unassigned keep the order they were queued in.
    expect(result.slice(2).map(r => r.id)).toEqual(['q1', 'q3']);
  });

  it('breaks an equal-turns tie by who sang longest ago', () => {
    const queue = [song('amit', 20), song('bina', 21)];
    const history = [sung('bina', 1), sung('amit', 9)];
    expect(singers(fairOrder(queue, history))).toEqual(['bina', 'amit']);
  });

  it("preserves each singer's own running order", () => {
    const warmUp = song('amit', 1);
    const showstopper = song('amit', 2);
    const result = fairOrder([showstopper, warmUp, song('bina', 3)], []);
    expect(result.filter(r => r.participant_id === 'amit').map(r => r.id))
      .toEqual([warmUp.id, showstopper.id]);
  });

  it('handles empty and single-song queues', () => {
    expect(fairOrder([], [])).toEqual([]);
    const only = [song('amit', 1)];
    expect(fairOrder(only, [])).toEqual(only);
  });
});

describe('positionUpdates', () => {
  it('writes nothing when the order is already correct', () => {
    const rows = [song('amit', 1), song('bina', 2)];   // positions 1, 2
    expect(positionUpdates(rows)).toEqual([]);
  });

  it('writes only the rows whose position changed', () => {
    const a = song('amit', 1);   // position 1
    const b = song('bina', 2);   // position 2
    expect(positionUpdates([b, a])).toEqual([
      { id: b.id, position: 1 },
      { id: a.id, position: 2 },
    ]);
  });
});

describe('upcomingSingers', () => {
  it('lists each singer once, in turn order', () => {
    const ordered = fairOrder([song('amit', 1), song('amit', 2), song('bina', 3)], []);
    expect(upcomingSingers(ordered)).toEqual(['amit', 'bina']);
  });

  it('respects the limit', () => {
    const ordered = fairOrder(
      [song('a', 1), song('b', 2), song('c', 3), song('d', 4)], [],
    );
    expect(upcomingSingers(ordered, 2)).toEqual(['a', 'b']);
  });
});
