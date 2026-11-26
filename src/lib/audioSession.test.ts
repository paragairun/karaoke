// @vitest-environment jsdom
// Needs a navigator to attach a fake audioSession to.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setMediaSession, setRecordingSessionIfRequired } from './audioPermissions';

// ─── Harness ──────────────────────────────────────────────────────────────────

let session: { type: string };
const realUserAgent = navigator.userAgent;

function pretendPlatform(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: ua });
}

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

beforeEach(() => {
  session = { type: 'auto' };
  Object.defineProperty(navigator, 'audioSession', { configurable: true, value: session });
});

afterEach(() => {
  pretendPlatform(realUserAgent);
  // @ts-expect-error — removing the stub again
  delete (navigator as unknown as { audioSession?: unknown }).audioSession;
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('setMediaSession', () => {
  it('declares a playback session, which is what keeps Bluetooth on A2DP', () => {
    // 'playback' is the type the Audio Session spec defines for music, and the
    // one HTMLMediaElement defaults to. A Bluetooth device in a playback
    // session is negotiated on A2DP, so a car head unit shows its media
    // player.
    pretendPlatform(ANDROID);
    setMediaSession();
    expect(session.type).toBe('playback');
  });

  it('never leaves the session on auto', () => {
    // Under 'auto' the user agent decides from what the page is doing, and the
    // spec is explicit that an active play-and-record element takes precedence
    // over a playback one — so 'auto' plus a live mic IS a recording session.
    // Pinning is the only way to stay a media app while listening.
    pretendPlatform(ANDROID);
    setMediaSession();
    expect(session.type).not.toBe('auto');
    expect(session.type).not.toBe('play-and-record');
  });

  it('does the same on every platform', () => {
    for (const ua of [ANDROID, IPHONE, DESKTOP]) {
      session.type = 'auto';
      pretendPlatform(ua);
      setMediaSession();
      expect(session.type, ua).toBe('playback');
    }
  });
});

describe('setRecordingSessionIfRequired', () => {
  it('refuses to escalate on Android, whatever the caller wants', () => {
    // THE CAR BUG. A recording session puts Android into a communication audio
    // session; a Bluetooth device in one is negotiated on HFP, the call
    // profile. The car opened its phone interface and played nothing at all,
    // from either the car or the phone, because no call was in progress.
    //
    // The refusal lives in the function rather than in its callers so that
    // reaching for a recording session cannot reintroduce this.
    pretendPlatform(ANDROID);
    setMediaSession();

    setRecordingSessionIfRequired();

    expect(session.type).toBe('playback');
  });

  it('refuses on desktop too', () => {
    pretendPlatform(DESKTOP);
    setMediaSession();

    setRecordingSessionIfRequired();

    expect(session.type).toBe('playback');
  });

  it('escalates on iOS, where a mic cannot be had without it', () => {
    // The one platform that genuinely requires it: iOS Safari will not hand a
    // page a microphone alongside media playback on a playback session. iOS
    // also routes Bluetooth to HFP while recording and offers no web API to
    // avoid it, so there is nothing being traded away here that was available.
    pretendPlatform(IPHONE);

    setRecordingSessionIfRequired();

    expect(session.type).toBe('play-and-record');
  });
});

describe('when the browser has no Audio Session API', () => {
  it('does nothing, rather than throwing on the way into a song', () => {
    // Most browsers do not implement it. Chrome on Android only recently
    // started to, which is how a line written for iOS came to break a car.
    delete (navigator as unknown as { audioSession?: unknown }).audioSession;

    pretendPlatform(ANDROID);
    expect(() => setMediaSession()).not.toThrow();
    expect(() => setRecordingSessionIfRequired()).not.toThrow();
  });

  it('survives a setter that throws', () => {
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { set type(_v: string) { throw new Error('not allowed here'); } },
    });

    pretendPlatform(IPHONE);
    expect(() => setMediaSession()).not.toThrow();
    expect(() => setRecordingSessionIfRequired()).not.toThrow();
  });
});

describe('the exported surface', () => {
  it('offers no way to set an arbitrary session type', async () => {
    // setAudioSessionType used to be exported, and Sing.tsx called it with
    // 'play-and-record' on mount — on every platform, before anything played.
    // Removing it from the surface is what makes that unrepeatable.
    const mod = await import('./audioPermissions');
    expect(mod).not.toHaveProperty('setAudioSessionType');
  });
});
