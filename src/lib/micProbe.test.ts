import { describe, it, expect } from 'vitest';
import {
  MicProbe,
  DEAD_LEVEL,
  MAX_WORKABLE_FLOOR,
  PROBE_MIN_MS,
  PROBE_MIN_SAMPLES,
  PROBE_MAX_MS,
} from './micProbe';
import { SILENCE_RMS, VOICE_FLOOR_RATIO } from './vocalScoring';

// ─── Harness ──────────────────────────────────────────────────────────────────

/** Feeds `count` frames at `level`, 16ms apart (roughly one rAF tick). */
function feed(probe: MicProbe, level: number | (() => number), count: number, startT = 0) {
  let t = startT;
  let report = probe.update(typeof level === 'function' ? level() : level, t);
  for (let i = 1; i < count; i++) {
    t += 16;
    report = probe.update(typeof level === 'function' ? level() : level, t);
  }
  return { report, t };
}

/** Enough frames to cover both the sample count and the time minimum. */
const ENOUGH = Math.max(PROBE_MIN_SAMPLES, Math.ceil(PROBE_MIN_MS / 16) + 1);

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('MicProbe verdicts', () => {
  it('passes a quiet room — the Bluetooth-friendly capture stays', () => {
    // Room tone through a working mic, boosted 10x by the scoring graph: well
    // above silence detection, well below anything that would lift the floor.
    const probe = new MicProbe();
    const { report } = feed(probe, 0.004, ENOUGH);

    expect(report.verdict).toBe('ok');
    expect(probe.done).toBe(true);
  });

  it('calls a silent stream dead rather than letting it score zero', () => {
    // The failure that reads as "scoring has stopped completely": the capture
    // succeeds, the track is live, and nothing ever reaches the analyser.
    const probe = new MicProbe();
    const { report } = feed(probe, 0, ENOUGH);

    expect(report.verdict).toBe('dead');
  });

  it('treats a trickle below DEAD_LEVEL as dead too', () => {
    // Denormal noise off a disconnected graph is not zero, but it is not audio.
    const probe = new MicProbe();
    const { report } = feed(probe, DEAD_LEVEL / 2, ENOUGH);

    expect(report.verdict).toBe('dead');
  });

  it('accepts a level just above DEAD_LEVEL as a living mic', () => {
    const probe = new MicProbe();
    const { report } = feed(probe, DEAD_LEVEL * 2, ENOUGH);

    expect(report.verdict).toBe('ok');
  });

  it('flags a backing track loud enough to swamp the singer', () => {
    // A speaker loud enough that its quietest moments are above the level the
    // scorer calls silence. The voice threshold is floor x VOICE_FLOOR_RATIO,
    // so from here the singer is competing with their own speaker.
    const loud = MAX_WORKABLE_FLOOR * 3;
    const probe = new MicProbe();
    const { report } = feed(probe, loud, ENOUGH);

    expect(report.verdict).toBe('bleed');
    expect(report.impliedThreshold).toBeCloseTo(loud * VOICE_FLOOR_RATIO, 5);
  });

  it('passes a floor sitting exactly on the limit', () => {
    // At MAX_WORKABLE_FLOOR the implied threshold is still what a quiet room
    // produces, so there is nothing to fix. The comparison must not be >=.
    const probe = new MicProbe();
    const { report } = feed(probe, MAX_WORKABLE_FLOOR, ENOUGH);

    expect(report.verdict).toBe('ok');
  });

  it('judges on the quiet 5%, not the average, so a loud chorus alone is not bleed', () => {
    // Music is not a constant level. What matters for the noise floor is how
    // quiet it gets, not how loud — a track with real gaps leaves room for a
    // voice even when its peaks are high.
    const probe = new MicProbe();
    let i = 0;
    const { report } = feed(probe, () => (i++ % 5 === 0 ? 0.002 : 0.4), ENOUGH * 2);

    expect(report.verdict).toBe('ok');
    expect(report.peak).toBeGreaterThan(0.3);
  });

  it('derives its limit from the scorer, not from a number of its own', () => {
    // If the two drift apart the probe starts passing captures the scorer
    // cannot use, which is exactly the failure it exists to prevent.
    expect(MAX_WORKABLE_FLOOR).toBe(SILENCE_RMS);
  });
});

describe('MicProbe timing', () => {
  it('stays pending until it has both enough frames and enough time', () => {
    const probe = new MicProbe();

    // Plenty of frames, far too little time.
    const { report } = feed(probe, 0.004, PROBE_MIN_SAMPLES + 5, 0);
    // 25 frames x 16ms = 400ms, short of PROBE_MIN_MS.
    expect(report.elapsedMs).toBeLessThan(PROBE_MIN_MS);
    expect(report.verdict).toBe('pending');
    expect(probe.done).toBe(false);
  });

  it('stays pending on enough time but too few frames', () => {
    // A stalled animation frame must not be mistaken for a measured window.
    const probe = new MicProbe();
    probe.update(0.004, 0);
    const report = probe.update(0.004, PROBE_MIN_MS + 100);

    expect(report.verdict).toBe('pending');
  });

  it('answers with what it has once PROBE_MAX_MS passes', () => {
    // Some songs never give a long quiet intro; waiting forever means never
    // correcting a capture that is already broken.
    const probe = new MicProbe();
    const { t } = feed(probe, 0, PROBE_MIN_SAMPLES + 2);
    const report = probe.update(0, t + PROBE_MAX_MS);

    expect(report.verdict).toBe('dead');
  });

  it('passes rather than judging two frames when the clock runs out', () => {
    // Playback paused mid-intro: wall-clock time keeps moving while no frames
    // arrive, so the timeout can fire on a window that was never measured.
    // Acting on it would cost a working Bluetooth speaker on a guess.
    const probe = new MicProbe();
    probe.update(0, 0);
    const report = probe.update(0, PROBE_MAX_MS + 1);

    expect(report.samples).toBe(2);
    expect(report.verdict).toBe('ok');
  });

  it('stops changing its mind once settled', () => {
    const probe = new MicProbe();
    feed(probe, 0, ENOUGH);
    expect(probe.done).toBe(true);

    // Loud frames arriving afterwards must not reopen the question.
    const report = probe.update(0.9, 99999);
    expect(report.verdict).toBe('dead');
  });
});

describe('MicProbe.close', () => {
  it('judges a window that gathered enough frames', () => {
    const probe = new MicProbe();
    feed(probe, 0, PROBE_MIN_SAMPLES + 2);

    expect(probe.close(300).verdict).toBe('dead');
  });

  it('passes a window too short to judge rather than interrupting the song', () => {
    // The first lyric arrived almost immediately. Nothing has been shown to be
    // wrong, and re-opening the mic mid-verse would cost more than it saves.
    const probe = new MicProbe();
    probe.update(0, 0);
    probe.update(0, 16);

    expect(probe.close(32).verdict).toBe('ok');
  });

  it('keeps an existing verdict', () => {
    const probe = new MicProbe();
    feed(probe, MAX_WORKABLE_FLOOR * 4, ENOUGH);

    expect(probe.close(99999).verdict).toBe('bleed');
  });
});

describe('MicProbe silence-only mode', () => {
  // Used when re-judging a capture that was reopened after a silent one. The
  // singer may have started by then, so a level reading cannot tell their
  // voice from the speaker — but silence is still unambiguous.

  it('still catches a dead stream', () => {
    const probe = new MicProbe();
    probe.reset(true);
    const { report } = feed(probe, 0, ENOUGH);

    expect(report.verdict).toBe('dead');
  });

  it('never reports bleed, however loud the capture', () => {
    // Without this, a singer in full voice measures as bleed and the app
    // "fixes" a capture that is working perfectly.
    const probe = new MicProbe();
    probe.reset(true);
    const { report } = feed(probe, MAX_WORKABLE_FLOOR * 20, ENOUGH);

    expect(report.verdict).toBe('ok');
  });

  it('announces itself so the caller can keep sampling past the first lyric', () => {
    const probe = new MicProbe();
    expect(probe.isDeadOnly).toBe(false);

    probe.reset(true);
    expect(probe.isDeadOnly).toBe(true);
  });

  it('goes back to full judgement on a plain reset', () => {
    const probe = new MicProbe();
    probe.reset(true);
    probe.reset();

    const { report } = feed(probe, MAX_WORKABLE_FLOOR * 3, ENOUGH);
    expect(probe.isDeadOnly).toBe(false);
    expect(report.verdict).toBe('bleed');
  });
});

describe('MicProbe hygiene', () => {
  it('ignores non-finite frames instead of poisoning the floor', () => {
    // getFloatTimeDomainData on a torn-down graph can produce NaN.
    const probe = new MicProbe();
    probe.update(NaN, 0);
    probe.update(Infinity, 16);
    const { report } = feed(probe, 0.004, ENOUGH, 32);

    expect(report.verdict).toBe('ok');
    expect(Number.isFinite(report.floor)).toBe(true);
  });

  it('clamps a negative level rather than reading it as the quietest frame', () => {
    const probe = new MicProbe();
    const { report } = feed(probe, -1, ENOUGH);

    expect(report.floor).toBe(0);
    expect(report.verdict).toBe('dead');
  });

  it('reports nothing measured before the first frame', () => {
    const probe = new MicProbe();
    const report = probe.close(0);

    expect(report.samples).toBe(0);
    expect(report.floor).toBe(0);
    expect(report.verdict).toBe('ok');
  });

  it('starts over on reset', () => {
    const probe = new MicProbe();
    feed(probe, 0, ENOUGH);
    expect(probe.done).toBe(true);

    probe.reset();
    expect(probe.done).toBe(false);
    expect(probe.close(0).samples).toBe(0);
  });
});
