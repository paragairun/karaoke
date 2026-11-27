// =============================================================================
// latencyCalibration.ts — how late the room hears the song
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// THE PROBLEM
// -----------
// Scoring compares the singer's pitch against a melody contour indexed by
// audio.currentTime — the element's DECODE position. That is a good enough
// stand-in for when the sound reaches the room only while the sound comes out
// of the phone itself, where the gap is 20–50 ms.
//
// Put a Bluetooth speaker in the chain and it becomes 150–250 ms (SBC and AAC,
// which is what essentially every consumer speaker uses). A TV's audio path
// can be worse. The singer sings along to what they HEAR, so everything they
// sing arrives that late relative to the contour it is compared against — and
// melody notes last 200–500 ms, so they are frequently being scored against
// the next note. Rhythm and flow collapse; accuracy goes near random on
// anything fast.
//
// This module measures that delay instead of assuming it, so the contour can
// be read at (currentTime - delay).
//
// WHY ENVELOPES AND NOT WAVEFORMS
// -------------------------------
// The obvious approach is to cross-correlate the microphone's waveform against
// the track's. It does not survive contact with a real room: the speaker has
// its own frequency response, the room adds reflections, and both wreck the
// phase alignment that waveform correlation depends on. Two recordings of the
// same music through different speakers barely correlate sample-by-sample.
//
// Loudness over time survives all of it. A drum hit is a spike in the envelope
// whatever the speaker does to its timbre. So both sides are reduced to an
// energy envelope at 100 Hz and correlated there: 10 ms resolution, a few
// thousand multiplies instead of tens of millions, and robust to EQ, phase and
// reverb. Fixing a 200 ms error to within 10–20 ms is plenty — that is back
// inside the range phone-speaker playback already lives in.
//
// WHY CONFIDENCE MATTERS MORE THAN ACCURACY
// -----------------------------------------
// A wrong offset applied confidently is worse than no offset: it moves
// correctly-timed singing OFF the note. Quiet passages, a muted speaker, a
// phone in a pocket and a singer louder than the track all produce a
// correlation peak that means nothing. So a measurement is used only when its
// peak clearly beats the best unrelated lag, and the caller keeps the previous
// offset otherwise.
// =============================================================================

/** Envelope resolution. 100 Hz gives 10 ms per step. */
export const ENVELOPE_HZ = 100;

/** Longest delay searched. Covers A2DP comfortably and most TV audio chains. */
export const MAX_DELAY_MS = 500;

/** Window correlated. Long enough to hold several rhythmic events. */
export const WINDOW_MS = 2000;

/**
 * How far the best lag must beat the best unrelated lag to be believed.
 *
 * Music is repetitive, so a one-bar-later lag genuinely correlates well — at
 * 120 bpm that is a plausible 500 ms error. Requiring a clear margin is what
 * keeps the measurement from locking onto the beat instead of the delay.
 */
export const MIN_PEAK_RATIO = 1.3;

/** Absolute floor: below this the two signals are not the same music at all. */
export const MIN_PEAK_CORRELATION = 0.3;

/** Lags within this of the peak are the same peak, not rivals to it. */
const PEAK_NEIGHBOURHOOD_STEPS = 3;

export const msToSteps = (ms: number) => Math.round((ms / 1000) * ENVELOPE_HZ);
export const stepsToMs = (steps: number) => (steps / ENVELOPE_HZ) * 1000;

// ─── Envelope extraction ─────────────────────────────────────────────────────

/**
 * Reduces samples to an RMS envelope at ENVELOPE_HZ.
 *
 * Used once per song on the decoded backing track. Mono: a 4-minute track
 * becomes 24,000 floats, under 100 KB, and the decoded buffer is thrown away.
 */
export function envelopeOf(samples: Float32Array, sampleRate: number): Float32Array {
  const perStep = Math.max(1, Math.round(sampleRate / ENVELOPE_HZ));
  const steps = Math.floor(samples.length / perStep);
  const out = new Float32Array(steps);

  for (let s = 0; s < steps; s++) {
    const start = s * perStep;
    let sum = 0;
    for (let i = 0; i < perStep; i++) {
      const v = samples[start + i];
      sum += v * v;
    }
    out[s] = Math.sqrt(sum / perStep);
  }

  return out;
}

/**
 * The microphone's envelope as it arrives, one bucket per 10 ms.
 *
 * Fed the same per-frame level the scoring loop already computes, so it costs
 * nothing extra. Frames arrive at 30–60 Hz, faster than buckets fill, so a
 * bucket keeps the loudest frame that landed in it — a peak survives being
 * averaged away, which is what makes a drum hit findable.
 */
export class LiveEnvelope {
  private readonly buckets: Float32Array;
  private startedAt: number;
  private written = 0;

  constructor(seconds = WINDOW_MS / 1000, startMs = 0) {
    this.buckets = new Float32Array(Math.max(1, msToSteps(seconds * 1000)));
    this.startedAt = startMs;
  }

  /** Adds one frame's level, at monotonic time `tMs`. */
  push(level: number, tMs: number): void {
    if (!Number.isFinite(level) || level < 0) return;

    const step = msToSteps(tMs - this.startedAt);
    if (step < 0) return;

    const size = this.buckets.length;
    if (step < size) {
      this.buckets[step] = Math.max(this.buckets[step], level);
      this.written = Math.max(this.written, step + 1);
      return;
    }

    // Past the end: slide the window so the newest bucket is the last one.
    const shift = step - size + 1;
    if (shift >= size) {
      this.buckets.fill(0);
      this.buckets[size - 1] = level;
      this.written = size;
    } else {
      this.buckets.copyWithin(0, shift);
      this.buckets.fill(0, size - shift);
      this.buckets[size - 1] = level;
      this.written = size;
    }
    this.startedAt += stepsToMs(shift);
  }

  /** The window, or null until it has filled. */
  window(): Float32Array | null {
    return this.written < this.buckets.length ? null : this.buckets;
  }

  /** Monotonic time the last bucket ends at — the mic's "now". */
  endMs(): number {
    return this.startedAt + stepsToMs(this.buckets.length);
  }

  reset(startMs: number): void {
    this.buckets.fill(0);
    this.written = 0;
    this.startedAt = startMs;
  }
}

// ─── Correlation ─────────────────────────────────────────────────────────────

export interface DelayEstimate {
  delayMs: number;
  /** Correlation at the chosen lag, 0..1. */
  peak: number;
  /** How far the peak beat the best unrelated lag. */
  ratio: number;
  /** Whether this is worth acting on. */
  accepted: boolean;
}

/** Pearson correlation of two equal-length slices, mean removed. */
function correlate(
  a: Float32Array, aFrom: number,
  b: Float32Array, bFrom: number,
  length: number,
): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < length; i++) {
    meanA += a[aFrom + i];
    meanB += b[bFrom + i];
  }
  meanA /= length;
  meanB /= length;

  let num = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < length; i++) {
    const da = a[aFrom + i] - meanA;
    const db = b[bFrom + i] - meanB;
    num += da * db;
    varA += da * da;
    varB += db * db;
  }

  // A flat slice has no shape to match — silence, or a muted speaker.
  if (varA <= 1e-12 || varB <= 1e-12) return 0;
  return num / Math.sqrt(varA * varB);
}

/**
 * Finds how far behind the track the microphone is.
 *
 * @param mic       the microphone envelope window, oldest bucket first
 * @param track     the whole backing track's envelope
 * @param trackEnd  index in `track` matching the END of the mic window, from
 *                  the player's own clock — i.e. where the audio element
 *                  thinks it is
 * @param maxDelayMs  how far back to search
 *
 * A positive delay means the room is hearing audio the player decoded that
 * many milliseconds ago.
 */
export function estimateDelay(
  mic: Float32Array,
  track: Float32Array,
  trackEnd: number,
  maxDelayMs = MAX_DELAY_MS,
): DelayEstimate {
  const length = mic.length;
  const maxLag = msToSteps(maxDelayMs);
  const none: DelayEstimate = { delayMs: 0, peak: 0, ratio: 0, accepted: false };

  // Every candidate slice has to sit inside the track.
  if (length < 4 || trackEnd - length - maxLag < 0 || trackEnd > track.length) return none;

  const scores = new Float32Array(maxLag + 1);
  let bestLag = 0;
  let bestScore = -Infinity;

  for (let lag = 0; lag <= maxLag; lag++) {
    const score = correlate(mic, 0, track, trackEnd - length - lag, length);
    scores[lag] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // The best lag that is not part of the winning peak. Music repeats, so a
  // bar-later alignment scores well and must not be mistaken for the delay.
  let runnerUp = -Infinity;
  for (let lag = 0; lag <= maxLag; lag++) {
    if (Math.abs(lag - bestLag) <= PEAK_NEIGHBOURHOOD_STEPS) continue;
    if (scores[lag] > runnerUp) runnerUp = scores[lag];
  }

  const ratio = runnerUp > 0 ? bestScore / runnerUp : (bestScore > 0 ? Infinity : 0);
  const accepted = bestScore >= MIN_PEAK_CORRELATION && ratio >= MIN_PEAK_RATIO;

  return { delayMs: stepsToMs(bestLag), peak: bestScore, ratio, accepted };
}

// ─── Holding the answer ──────────────────────────────────────────────────────

/**
 * The accepted delay, smoothed.
 *
 * A single measurement is noisy and the real delay drifts, so accepted
 * estimates are blended rather than replacing each other outright: one odd
 * reading cannot jerk the timing mid-verse, and a genuine change still arrives
 * over a few measurements.
 */
export class DelayTracker {
  private current = 0;
  private accepted = 0;

  /** Blend weight for a new accepted reading. */
  constructor(private readonly weight = 0.35) {}

  offer(estimate: DelayEstimate): number {
    if (!estimate.accepted) return this.current;

    // The first accepted reading is taken whole: starting from zero and easing
    // in would leave the first part of every song mis-timed.
    this.current = this.accepted === 0
      ? estimate.delayMs
      : this.current + (estimate.delayMs - this.current) * this.weight;
    this.accepted++;
    return this.current;
  }

  /** Milliseconds to subtract from the player's clock. 0 until measured. */
  get delayMs(): number {
    return this.current;
  }

  get measurements(): number {
    return this.accepted;
  }

  reset(): void {
    this.current = 0;
    this.accepted = 0;
  }
}
