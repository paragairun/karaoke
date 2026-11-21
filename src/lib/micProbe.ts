// =============================================================================
// micProbe.ts — is this microphone capture usable for scoring?
// =============================================================================
// CHANGELOG
// v1 — NEW. Written when the manual "Play on Bluetooth" toggle was removed.
//
// WHY THIS EXISTS
// ---------------
// Android treats input and output as ONE device whenever a page captures audio
// in communication mode, and the only Bluetooth profile that carries stereo
// music — A2DP — has no microphone channel, so it cannot be that device. What
// puts Chrome in communication mode is asking for echoCancellation and
// noiseSuppression. Ask for them and the backing track leaves the Bluetooth
// speaker for the phone; don't ask, and it stays.
//
// So the app always captures without them, and music reaches a connected
// Bluetooth speaker the way it does in every other app — no setting, nothing
// to find. That was the whole point of removing the toggle: a person who has
// paired a speaker expects it to be used.
//
// The bill for that arrives at the microphone. Echo cancellation is what kept
// the backing track out of the capture, and without it two things can go
// wrong, both of which end with a score of zero and no explanation:
//
//   DEAD   Some devices hand back a stream that carries no signal at all once
//          the voice DSP is off, or once the capture has been moved off the
//          Bluetooth device's own microphone. Nothing is heard, ever.
//
//   BLEED  The backing track is loud enough in the capture that it becomes the
//          room's noise floor. Scoring derives its voice threshold from that
//          floor (NoiseFloorTracker.voiceThreshold = floor x VOICE_FLOOR_RATIO),
//          so a loud floor lifts the bar above the singer's own voice and
//          nothing ever registers as singing.
//
// Neither can be predicted from the device, the browser or the user agent, and
// neither can be read off any API: both depend on where the speaker is in the
// room and how loud it is. They CAN be measured, in the seconds between the
// song starting and the first lyric — the one stretch where the backing track
// is already playing and the singer is certainly not singing yet.
//
// That is this module. It watches that window and returns a verdict. A bad
// verdict re-opens the microphone with echo cancellation on, which costs the
// Bluetooth speaker but keeps scoring — chosen by the app, in the intro,
// rather than by the person in a settings pill they had no way to understand.
//
// Pure and synchronous on purpose: no audio APIs, no timers, no DOM. Every
// decision here is reachable from a unit test.
// =============================================================================

import { SILENCE_RMS, VOICE_FLOOR_RATIO } from './vocalScoring';

export type MicVerdict =
  /** Not enough of the window has been seen yet. Keep going. */
  | 'pending'
  /** Capture is usable as it is. Keep echo cancellation off, keep Bluetooth. */
  | 'ok'
  /** The stream carries no signal. Re-open it. */
  | 'dead'
  /** The backing track is loud enough in the capture to swamp the singer. */
  | 'bleed';

// ─── Thresholds ──────────────────────────────────────────────────────────────

/**
 * Shortest stretch worth judging. Below this a single quiet moment in the
 * backing track, or one buffer that arrived late, decides the verdict.
 */
export const PROBE_MIN_MS = 1200;

/** Frames needed as well as the time, so a stalled rAF cannot pass the probe. */
export const PROBE_MIN_SAMPLES = 20;

/**
 * Longest the probe will wait before answering with what it has. The window it
 * lives in is the song's intro, and some songs start singing almost at once.
 */
export const PROBE_MAX_MS = 6000;

/**
 * Below this, across the ENTIRE window, nothing is reaching the analyser. Room
 * tone through a working microphone — boosted 10x before the analyser, as the
 * scoring graph does — sits comfortably above it, so this catches a stream
 * that is genuinely producing nothing rather than a quiet room.
 */
export const DEAD_LEVEL = 0.001;

/**
 * The quietest 5% of the window, above which the backing track is loud enough
 * in the capture to break scoring.
 *
 * SILENCE_RMS is the level the scorer already treats as "no sound here" — it
 * is the gate below which a frame is not even given to pitch detection. A
 * noise floor at or under it leaves the voice threshold at VOICE_MIN_LEVEL,
 * exactly where it sits in a quiet room, so scoring behaves as it always has.
 * Above it the threshold starts climbing with the music (floor x
 * VOICE_FLOOR_RATIO) and the singer has to out-shout their own speaker.
 *
 * Deriving it from the scorer's own constant rather than picking a number
 * means the two cannot drift apart: if the scorer's idea of silence changes,
 * this moves with it.
 */
export const MAX_WORKABLE_FLOOR = SILENCE_RMS;

/** Fifth percentile, matching NoiseFloorTracker so the probe measures what scoring will see. */
const FLOOR_PERCENTILE = 0.05;

// ─── Probe ───────────────────────────────────────────────────────────────────

export interface MicProbeReport {
  verdict: MicVerdict;
  /** Fifth-percentile level across the window — what the scorer's floor will become. */
  floor: number;
  /** Loudest frame seen. Separates "quiet room" from "no signal". */
  peak: number;
  /** Voice threshold this floor implies, for the debug panel. */
  impliedThreshold: number;
  samples: number;
  elapsedMs: number;
}

/**
 * Watches the pre-lyric window and reports whether capture is usable.
 *
 * Feed it the same `userVolume` the scoring loop computes, for frames where
 * the singer is not expected to be singing. Stop feeding it once the verdict
 * is anything other than 'pending'.
 */
export class MicProbe {
  private levels: number[] = [];
  private startedAt = -1;
  private settled: MicVerdict = 'pending';
  private deadOnly = false;

  /**
   * @param deadOnly  Only ever report 'dead' or 'ok', never 'bleed'.
   *
   * Set when re-judging a capture that was reopened after a silent one. By
   * then the singer may well be singing, which makes a bleed measurement
   * meaningless — a level reading cannot tell their voice from the speaker.
   * Silence can still be judged perfectly well: zero is zero whether or not
   * anyone is singing, which is what makes a second attempt possible at all.
   */
  reset(deadOnly = false): void {
    this.levels = [];
    this.startedAt = -1;
    this.settled = 'pending';
    this.deadOnly = deadOnly;
  }

  /** True when this probe is judging silence only and may run during singing. */
  get isDeadOnly(): boolean { return this.deadOnly; }

  /** True once a verdict is in and there is no reason to keep sampling. */
  get done(): boolean {
    return this.settled !== 'pending';
  }

  /**
   * The verdict so far, for display. 'pending' until the window has been
   * judged; reading it never advances the probe.
   */
  get verdictNow(): MicVerdict {
    return this.settled;
  }

  /**
   * Adds one frame and returns the current report.
   *
   * `t` is any monotonic millisecond clock (performance.now() in the app).
   */
  update(level: number, t: number): MicProbeReport {
    if (this.settled !== 'pending') return this.report(t);

    if (Number.isFinite(level)) {
      if (this.startedAt < 0) this.startedAt = t;
      this.levels.push(Math.max(0, level));
    }

    const elapsed = this.elapsed(t);
    const enough = this.levels.length >= PROBE_MIN_SAMPLES && elapsed >= PROBE_MIN_MS;
    const outOfTime = this.startedAt >= 0 && elapsed >= PROBE_MAX_MS;

    if (enough) {
      this.settled = this.decide();
    } else if (outOfTime) {
      // The clock ran out. If the window still holds too few frames to judge
      // — playback was paused mid-intro, or the animation frame was starved —
      // pass rather than act on two samples. Same safe default as close():
      // nothing has been shown to be broken, and reopening the mic on a guess
      // costs the singer their speaker for no reason.
      this.settled = this.levels.length >= PROBE_MIN_SAMPLES ? this.decide() : 'ok';
    }
    return this.report(t);
  }

  /**
   * Ends the window early — the first lyric has arrived, so anything measured
   * from here on could be the singer rather than the room.
   *
   * A window too short to judge settles as 'ok': the capture has not been shown
   * to be broken, and interrupting a song that might be scoring perfectly well
   * is worse than leaving it alone.
   */
  close(t: number): MicProbeReport {
    if (this.settled === 'pending') {
      this.settled = this.levels.length >= PROBE_MIN_SAMPLES ? this.decide() : 'ok';
    }
    return this.report(t);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private elapsed(t: number): number {
    return this.startedAt < 0 ? 0 : t - this.startedAt;
  }

  private decide(): MicVerdict {
    if (this.peak() <= DEAD_LEVEL) return 'dead';
    if (this.deadOnly) return 'ok';
    if (this.floor() > MAX_WORKABLE_FLOOR) return 'bleed';
    return 'ok';
  }

  private peak(): number {
    let max = 0;
    for (const l of this.levels) if (l > max) max = l;
    return max;
  }

  private floor(): number {
    if (!this.levels.length) return 0;
    const sorted = [...this.levels].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * FLOOR_PERCENTILE)];
  }

  private report(t: number): MicProbeReport {
    const floor = this.floor();
    return {
      verdict: this.settled,
      floor,
      peak: this.peak(),
      impliedThreshold: floor * VOICE_FLOOR_RATIO,
      samples: this.levels.length,
      elapsedMs: this.elapsed(t),
    };
  }
}

/** One line for the debug overlay and the console. */
export function describeVerdict(v: MicVerdict): string {
  switch (v) {
    case 'ok':      return 'capture usable — echo cancellation off, Bluetooth kept';
    case 'dead':    return 'no signal from the mic — reopening with echo cancellation';
    case 'bleed':   return 'backing track too loud in the mic — reopening with echo cancellation';
    case 'pending': return 'measuring…';
  }
}
