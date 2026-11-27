import { describe, it, expect } from 'vitest';
import {
  envelopeOf,
  estimateDelay,
  LiveEnvelope,
  DelayTracker,
  ENVELOPE_HZ,
  MIN_PEAK_CORRELATION,
  MIN_PEAK_RATIO,
  msToSteps,
  stepsToMs,
} from './latencyCalibration';

// ─── Harness ──────────────────────────────────────────────────────────────────

/**
 * An envelope with drum-like hits at the given step positions — the kind of
 * shape correlation actually locks onto. Flat music correlates with nothing.
 */
function hits(length: number, positions: number[], amp = 1): Float32Array {
  const env = new Float32Array(length);
  for (let i = 0; i < length; i++) env[i] = 0.05;        // a quiet bed
  for (const p of positions) {
    if (p >= 0 && p < length) {
      env[p] = amp;
      if (p + 1 < length) env[p + 1] = amp * 0.6;        // a short decay
    }
  }
  return env;
}

/** A pseudo-random but deterministic envelope, for "unrelated music". */
function noise(length: number, seed = 1): Float32Array {
  const env = new Float32Array(length);
  let s = seed;
  for (let i = 0; i < length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    env[i] = (s / 0x7fffffff) * 0.5;
  }
  return env;
}

// ─── Envelope extraction ──────────────────────────────────────────────────────

describe('envelopeOf', () => {
  it('reduces audio to one bucket per 10 ms', () => {
    const oneSecond = new Float32Array(16000);
    expect(envelopeOf(oneSecond, 16000)).toHaveLength(ENVELOPE_HZ);
  });

  it('measures RMS, so a loud passage reads louder', () => {
    const samples = new Float32Array(16000);
    // First half silent, second half a full-scale square.
    for (let i = 8000; i < 16000; i++) samples[i] = i % 2 ? 1 : -1;

    const env = envelopeOf(samples, 16000);

    expect(env[10]).toBeCloseTo(0, 5);
    expect(env[90]).toBeCloseTo(1, 2);
  });

  it('ignores a trailing partial bucket rather than reporting it as quiet', () => {
    // A half-full bucket would read as a sudden drop in level, which is a
    // shape correlation would try to match.
    const samples = new Float32Array(16000 + 80);
    samples.fill(0.5);
    expect(envelopeOf(samples, 16000)).toHaveLength(ENVELOPE_HZ);
  });

  it('handles a sample rate that is not a multiple of the envelope rate', () => {
    expect(envelopeOf(new Float32Array(44100), 44100).length).toBeGreaterThan(95);
  });
});

// ─── Delay estimation ─────────────────────────────────────────────────────────

describe('estimateDelay', () => {
  it('finds a 200 ms delay — the Bluetooth case', () => {
    // Non-repeating music, so there is exactly one alignment that fits. The
    // mic hears everything 200 ms late, so the window the player thinks is
    // "now" actually matches audio it decoded 200 ms ago.
    const track = noise(1000, 5);
    const delaySteps = msToSteps(200);
    const windowLen = msToSteps(2000);
    const trackEnd = 500;

    // What the mic heard over the last 2 s: the track, shifted late.
    const mic = track.slice(trackEnd - windowLen - delaySteps, trackEnd - delaySteps);

    const est = estimateDelay(mic, track, trackEnd);

    expect(est.accepted).toBe(true);
    expect(est.delayMs).toBeCloseTo(200, 0);
  });

  it('reports no delay when the room is in step with the player', () => {
    const track = noise(1000, 5);
    const windowLen = msToSteps(2000);
    const trackEnd = 500;
    const mic = track.slice(trackEnd - windowLen, trackEnd);

    const est = estimateDelay(mic, track, trackEnd);

    expect(est.accepted).toBe(true);
    expect(est.delayMs).toBe(0);
  });

  it('finds a 400 ms delay, which a TV audio chain can reach', () => {
    const track = noise(1200, 11);
    const delaySteps = msToSteps(400);
    const windowLen = msToSteps(2000);
    const trackEnd = 700;
    const mic = track.slice(trackEnd - windowLen - delaySteps, trackEnd - delaySteps);

    const est = estimateDelay(mic, track, trackEnd);

    expect(est.accepted).toBe(true);
    expect(est.delayMs).toBeCloseTo(400, 0);
  });

  it('survives the speaker and room changing the levels', () => {
    // A real speaker has its own response and the room adds reflections, so
    // the mic never sees the same numbers — only the same SHAPE. Correlation
    // is computed after removing the mean and normalising, so a gain change
    // and an offset must not move the answer.
    const track = noise(1000, 5);
    const delaySteps = msToSteps(150);
    const windowLen = msToSteps(2000);
    const trackEnd = 500;

    const heard = track.slice(trackEnd - windowLen - delaySteps, trackEnd - delaySteps);
    const coloured = new Float32Array(heard.length);
    for (let i = 0; i < heard.length; i++) coloured[i] = heard[i] * 0.3 + 0.12;

    const est = estimateDelay(coloured, track, trackEnd);

    expect(est.accepted).toBe(true);
    expect(est.delayMs).toBeCloseTo(150, 0);
  });

  it('refuses when the mic heard something unrelated', () => {
    // Phone in a pocket, speaker muted, a conversation over the top. A
    // confident wrong offset is worse than none: it moves correctly-timed
    // singing OFF the note.
    const track = noise(1000, 5);
    const mic = noise(msToSteps(2000), 7777);

    expect(estimateDelay(mic, track, 500).accepted).toBe(false);
  });

  it('refuses on silence, where there is no shape to match', () => {
    const track = noise(1000, 5);
    const mic = new Float32Array(msToSteps(2000));   // all zeroes

    const est = estimateDelay(mic, track, 500);

    expect(est.peak).toBe(0);
    expect(est.accepted).toBe(false);
  });

  it('refuses a flat window even if it is not silent', () => {
    // A steady hiss has no events to align. Pearson correlation is undefined
    // on zero variance, and must come back 0 rather than NaN.
    const track = noise(1000, 5);
    const mic = new Float32Array(msToSteps(2000)).fill(0.2);

    const est = estimateDelay(mic, track, 500);

    expect(Number.isFinite(est.peak)).toBe(true);
    expect(est.accepted).toBe(false);
  });

  it('reports a ratio so a beat-locked match can be rejected', () => {
    // Music repeats. At 120 bpm a one-beat-later alignment correlates well,
    // and taking it would mean a confident 500 ms error. The ratio against
    // the best unrelated lag is what distinguishes the two.
    const period = msToSteps(500);
    const positions: number[] = [];
    for (let p = 0; p < 1000; p += period) positions.push(p);
    const track = hits(1000, positions);

    const windowLen = msToSteps(2000);
    const trackEnd = 600;
    const mic = track.slice(trackEnd - windowLen, trackEnd);

    const est = estimateDelay(mic, track, trackEnd);

    // Perfectly periodic music genuinely cannot be aligned unambiguously, so
    // the honest outcome is a low ratio — not a confident answer.
    expect(est.ratio).toBeLessThan(MIN_PEAK_RATIO * 2);
  });

  it('needs the thresholds it documents', () => {
    expect(MIN_PEAK_CORRELATION).toBeGreaterThan(0);
    expect(MIN_PEAK_RATIO).toBeGreaterThan(1);
  });

  it('refuses rather than reading outside the track', () => {
    // Early in a song there is not yet enough track behind the window to
    // search a full 500 ms of lag. Reading past index 0 would correlate
    // against zeroes and invent a delay.
    const track = hits(100, [10, 20, 30]);
    const mic = new Float32Array(msToSteps(2000));

    expect(estimateDelay(mic, track, 50).accepted).toBe(false);
  });

  it('refuses a window too short to mean anything', () => {
    const track = hits(1000, [200, 250, 300]);
    expect(estimateDelay(new Float32Array(2), track, 500).accepted).toBe(false);
  });
});

// ─── Live envelope ────────────────────────────────────────────────────────────

describe('LiveEnvelope', () => {
  it('withholds the window until it has filled', () => {
    const env = new LiveEnvelope(0.1, 0);     // 10 buckets
    for (let i = 0; i < 5; i++) env.push(0.5, i * 10);
    expect(env.window()).toBeNull();

    for (let i = 5; i < 10; i++) env.push(0.5, i * 10);
    expect(env.window()).not.toBeNull();
  });

  it('keeps the loudest frame in each bucket', () => {
    // Frames arrive faster than buckets fill, so averaging would smooth away
    // the transients that correlation depends on.
    const env = new LiveEnvelope(0.05, 0);    // 5 buckets of 10 ms
    env.push(0.1, 0);
    env.push(0.9, 3);
    env.push(0.2, 7);
    for (let i = 1; i < 5; i++) env.push(0.1, i * 10);

    expect(env.window()![0]).toBeCloseTo(0.9, 6);
  });

  it('slides once full, keeping the newest audio', () => {
    const env = new LiveEnvelope(0.05, 0);
    for (let i = 0; i < 5; i++) env.push(0.1, i * 10);
    env.push(0.8, 50);                        // one past the end

    const w = env.window()!;
    expect(w[w.length - 1]).toBeCloseTo(0.8, 6);
  });

  it('starts over when a frame arrives far past the end', () => {
    // A long pause, or the song being seeked. Shifting by more than the window
    // would leave stale buckets that no longer line up with anything.
    const env = new LiveEnvelope(0.05, 0);
    for (let i = 0; i < 5; i++) env.push(0.5, i * 10);

    env.push(0.3, 5000);
    const w = env.window()!;

    expect(w[w.length - 1]).toBeCloseTo(0.3, 6);
    expect(w[0]).toBe(0);
  });

  it('ignores frames from before it started, and bad values', () => {
    const env = new LiveEnvelope(0.05, 1000);
    expect(() => {
      env.push(0.5, 500);       // before the start
      env.push(NaN, 1010);
      env.push(-1, 1020);
    }).not.toThrow();
  });

  it('tracks where its window ends, so the track index can be matched', () => {
    const env = new LiveEnvelope(1, 2000);
    expect(env.endMs()).toBeCloseTo(3000, 6);
  });

  it('empties on reset', () => {
    const env = new LiveEnvelope(0.05, 0);
    for (let i = 0; i < 5; i++) env.push(0.5, i * 10);
    expect(env.window()).not.toBeNull();

    env.reset(9000);
    expect(env.window()).toBeNull();
  });
});

// ─── Holding the answer ───────────────────────────────────────────────────────

describe('DelayTracker', () => {
  const accept = (delayMs: number) => ({ delayMs, peak: 0.8, ratio: 2, accepted: true });
  const reject = (delayMs: number) => ({ delayMs, peak: 0.1, ratio: 1, accepted: false });

  it('reports no offset before anything has been measured', () => {
    expect(new DelayTracker().delayMs).toBe(0);
  });

  it('takes the first accepted reading whole', () => {
    // Easing in from zero would leave the start of every song mis-timed,
    // which is where singers are most likely to be paying attention.
    const t = new DelayTracker();
    expect(t.offer(accept(200))).toBeCloseTo(200, 6);
  });

  it('blends later readings, so one odd measurement cannot jerk the timing', () => {
    const t = new DelayTracker(0.35);
    t.offer(accept(200));
    const after = t.offer(accept(400));

    expect(after).toBeGreaterThan(200);
    expect(after).toBeLessThan(400);
  });

  it('converges on a genuine change over several readings', () => {
    const t = new DelayTracker(0.35);
    t.offer(accept(200));
    for (let i = 0; i < 20; i++) t.offer(accept(300));

    // Geometric convergence: deliberately not instant, so a single odd
    // reading cannot move the timing, which is why this takes a few seconds
    // of song rather than one measurement.
    expect(t.delayMs).toBeCloseTo(300, 1);
  });

  it('ignores rejected readings entirely', () => {
    const t = new DelayTracker();
    t.offer(accept(200));
    t.offer(reject(0));
    t.offer(reject(480));

    expect(t.delayMs).toBeCloseTo(200, 6);
    expect(t.measurements).toBe(1);
  });

  it('holds nothing before an accepted reading, even after rejections', () => {
    const t = new DelayTracker();
    t.offer(reject(300));
    expect(t.delayMs).toBe(0);
  });

  it('forgets everything on reset, for the next song', () => {
    const t = new DelayTracker();
    t.offer(accept(200));
    t.reset();

    expect(t.delayMs).toBe(0);
    expect(t.measurements).toBe(0);
  });
});

describe('step conversion', () => {
  it('round-trips', () => {
    expect(stepsToMs(msToSteps(250))).toBeCloseTo(250, 6);
  });

  it('resolves to 10 ms, which is finer than the error being corrected', () => {
    expect(stepsToMs(1)).toBeCloseTo(10, 6);
  });
});
