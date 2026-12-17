// @vitest-environment jsdom
// partyRecap draws to a canvas and reaches partyParticipants, which pulls in
// the Supabase client (it touches localStorage at import), so this file needs
// a browser environment rather than the project's default "node".
import { describe, it, expect } from 'vitest';
import { standingsFor, type RecapSong } from './partyRecap';
import { type Participant } from './partyParticipants';

function person(id: string, name: string, colorIndex = 0): Participant {
  return {
    id, name,
    stage_id: 'stage-1',
    user_id: null,
    device_id: null,
    color_index: colorIndex,
    is_host: false,
    created_at: '2026-11-12T18:00:00Z',
  };
}

function track(
  title: string,
  participant: string | null,
  score: number | null,
  opts: { second?: string | null; status?: string } = {},
): RecapSong {
  return {
    song_title: title,
    participant_id: participant,
    participant_id_2: opts.second ?? null,
    score,
    rating: null,
    status: opts.status ?? 'completed',
  };
}

const amit = person('a', 'Amit', 0);
const bina = person('b', 'Bina', 1);
const chip = person('c', 'Chip', 2);
const roster = [amit, bina, chip];

describe('standingsFor', () => {
  it('ranks by best single score, not by volume', () => {
    // Bina sang four forgettable songs; Amit nailed one. Amit wins — the
    // party is about the moment, not the word count.
    const songs = [
      track('Tum Hi Ho', 'a', 910),
      track('Filler 1', 'b', 540),
      track('Filler 2', 'b', 560),
      track('Filler 3', 'b', 520),
      track('Filler 4', 'b', 580),
    ];
    const result = standingsFor(songs, roster);
    expect(result.map(r => r.participant.name)).toEqual(['Amit', 'Bina']);
    expect(result[0].best).toBe(910);
    expect(result[0].bestTitle).toBe('Tum Hi Ho');
    expect(result[1].songs).toBe(4);
  });

  it('credits a duet to both singers', () => {
    const result = standingsFor([track('Duet', 'a', 800, { second: 'b' })], roster);
    expect(result.map(r => r.participant.name).sort()).toEqual(['Amit', 'Bina']);
    expect(result.every(r => r.best === 800 && r.songs === 1)).toBe(true);
  });

  it('ignores songs that were skipped or never scored', () => {
    const songs = [
      track('Scored', 'a', 700),
      track('Skipped', 'b', null, { status: 'skipped' }),
      track('Queued', 'c', null, { status: 'queued' }),
      track('Completed but unscored', 'c', null),
    ];
    const result = standingsFor(songs, roster);
    expect(result.map(r => r.participant.name)).toEqual(['Amit']);
  });

  it('breaks a tie on best score using the running total', () => {
    const songs = [
      track('One', 'a', 800),
      track('Two', 'b', 800),
      track('Three', 'b', 700),
    ];
    expect(standingsFor(songs, roster).map(r => r.participant.name)).toEqual(['Bina', 'Amit']);
  });

  it('drops singers who are no longer on the roster', () => {
    // participant_id survives a roster removal as a dangling id; the recap
    // must not invent a row for someone it cannot name.
    const result = standingsFor([track('Ghost', 'gone', 900)], roster);
    expect(result).toEqual([]);
  });

  it('returns nothing for a party where no one sang', () => {
    expect(standingsFor([], roster)).toEqual([]);
  });
});
