import { describe, it, expect } from 'vitest';
import {
  NoiseFloorTracker,
  VOICE_MIN_LEVEL,
  VOICE_FLOOR_RATIO,
  VOICE_MIN_CLARITY,
  BLEED_VOICE_RATIO,
  BLEED_MIN_CLARITY,
} from './vocalScoring';

// Fills the tracker's window with a steady level so `floor` settles there.
function settleAt(level: number): NoiseFloorTracker {
  const t = new NoiseFloorTracker();
  for (let i = 0; i <= 40; i++) t.update(level, i * 50);
  return t;
}

describe('voice threshold without bleed', () => {
  it('demands a clear margin over a quiet room', () => {
    // 4x (12 dB) is what separates a voice from room hiss. This is the normal
    // case and must not move.
    const t = settleAt(0.01);
    expect(t.voiceThreshold).toBeCloseTo(0.01 * VOICE_FLOOR_RATIO, 5);
  });

  it('never drops below the absolute minimum in a silent room', () => {
    const t = settleAt(0);
    expect(t.voiceThreshold).toBe(VOICE_MIN_LEVEL);
  });

  it('holds the full clarity bar', () => {
    expect(settleAt(0.01).minClarity).toBe(VOICE_MIN_CLARITY);
  });
});

describe('voice threshold with measured bleed', () => {
  it('stops demanding that the singer out-shout their own backing track', () => {
    // The failure this exists to prevent: with the music as the floor, 4x puts
    // the threshold above every note the singer produces and the score stays
    // at zero for the whole song.
    const musicFloor = 0.05;
    const t = settleAt(musicFloor);
    const strict = t.voiceThreshold;

    t.setBleeding(true);

    expect(t.voiceThreshold).toBeCloseTo(musicFloor * BLEED_VOICE_RATIO, 5);
    expect(t.voiceThreshold).toBeLessThan(strict);
  });

  it('still keeps the absolute minimum', () => {
    // A low measured floor must not drag the bar under the level that stops
    // room noise scoring as singing.
    const t = settleAt(0.001);
    t.setBleeding(true);
    expect(t.voiceThreshold).toBe(VOICE_MIN_LEVEL);
  });

  it('relaxes the clarity bar, because music makes a sung note measure less periodic', () => {
    const t = settleAt(0.05);
    t.setBleeding(true);
    expect(t.minClarity).toBe(BLEED_MIN_CLARITY);
    expect(BLEED_MIN_CLARITY).toBeLessThan(VOICE_MIN_CLARITY);
  });

  it('is off until something measures bleed', () => {
    // Both relaxations are unsafe in a quiet room — they would let room noise
    // through as singing — so neither may be the default.
    expect(new NoiseFloorTracker().isBleeding).toBe(false);
  });

  it('clears on reset, so the next song starts from the quiet-room rules', () => {
    const t = settleAt(0.05);
    t.setBleeding(true);
    t.reset();

    expect(t.isBleeding).toBe(false);
    expect(t.minClarity).toBe(VOICE_MIN_CLARITY);
  });

  it('keeps tracking the room while bleeding, so a quieting track lowers the bar', () => {
    const t = settleAt(0.05);
    t.setBleeding(true);
    const loud = t.voiceThreshold;

    for (let i = 41; i <= 300; i++) t.update(0.004, i * 50);

    expect(t.voiceThreshold).toBeLessThan(loud);
  });
});
