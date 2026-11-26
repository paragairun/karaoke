// @vitest-environment jsdom
// Needs localStorage and a navigator to stub getUserMedia onto.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  requestMicrophone,
  warmMicPermission,
  releaseMicStream,
} from './audioPermissions';

// ─── Harness ──────────────────────────────────────────────────────────────────

/** A MediaStream stand-in with just the surface requestMicrophone touches. */
function fakeStream(label = 'Fake mic'): MediaStream {
  const track = {
    kind: 'audio',
    label,
    enabled: true,
    readyState: 'live',
    stop: vi.fn(),
    addEventListener: vi.fn(),
    getSettings: () => ({ echoCancellation: true, noiseSuppression: true }),
    getCapabilities: () => ({}),
  };
  return {
    active: true,
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

let getUserMedia: ReturnType<typeof vi.fn>;
let enumerateDevices: ReturnType<typeof vi.fn>;

/** The audio constraints object passed to the most recent getUserMedia call. */
function lastAudioConstraints(): MediaTrackConstraints {
  const call = getUserMedia.mock.calls.at(-1);
  return (call?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
}

beforeEach(() => {
  localStorage.clear();
  releaseMicStream();

  getUserMedia = vi.fn().mockResolvedValue(fakeStream());
  enumerateDevices = vi.fn().mockResolvedValue([]);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, enumerateDevices },
  });
  // Keep the pre-check off the 'denied' path without asserting on it.
  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: { query: vi.fn().mockResolvedValue({ state: 'granted' }) },
  });
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('the capture path has no way to tear down a live mic', () => {
  it('exports nothing that reopens the microphone mid-song', async () => {
    // reopenMicPlain and reopenMicWithEchoCancellation existed to remedy a
    // capture the intro probe judged unusable. The probe declared a working
    // mic dead whenever the room was quiet or the track opened softly, and the
    // remedy then stopped that working mic and reopened it — twice, ending on
    // an echo-cancelled capture. A mic that works must stay untouched for the
    // length of the song.
    const mod = await import('./audioPermissions');
    expect(mod).not.toHaveProperty('reopenMicPlain');
    expect(mod).not.toHaveProperty('reopenMicWithEchoCancellation');
  });
});

describe('capture constraints', () => {
  it('always captures without the voice DSP, so a Bluetooth speaker keeps the music', async () => {
    // echoCancellation/noiseSuppression are what make Chrome capture through
    // VOICE_COMMUNICATION, which makes Android treat input and output as one
    // device — and A2DP, having no mic channel, cannot be it. Both off is the
    // only way the backing track stays on the speaker, and it is no longer a
    // choice the singer has to find and make.
    await requestMicrophone();

    expect(lastAudioConstraints()).toMatchObject({
      echoCancellation: false,
      noiseSuppression: false,
    });
  });

  it('never enables auto gain', async () => {
    // AGC lifts room noise during silence until the scorer reads it as
    // singing. Unrelated to routing, and must survive every change here.
    await requestMicrophone();
    expect(lastAudioConstraints()).toMatchObject({ autoGainControl: false });
  });



});

// ── Bluetooth microphone avoidance ──────────────────────────────────────────
// A Bluetooth speaker that can take calls advertises a mic. Opening it drags
// the device from A2DP down to the HFP call profile, and A2DP is the only
// profile carrying stereo music — so the music leaves the speaker. No
// constraint prevents that; only choosing a different mic does.

describe('microphone choice', () => {
  it('swaps a Bluetooth mic for the built-in one', async () => {
    getUserMedia.mockResolvedValueOnce(fakeStream('JBL Flip Bluetooth'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'bt', label: 'JBL Flip Bluetooth' },
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    const stream = await requestMicrophone();

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(lastAudioConstraints()).toMatchObject({ deviceId: { exact: 'builtin' } });
    expect(stream.getAudioTracks()[0].label).toBe('Fake mic');
  });

  it('leaves a built-in mic alone', async () => {
    getUserMedia.mockResolvedValueOnce(fakeStream('Built-in microphone'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    await requestMicrophone();

    // Nothing to fix, so no second capture and no needless mic restart.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('keeps the Bluetooth mic rather than losing audio when no built-in exists', async () => {
    getUserMedia.mockResolvedValueOnce(fakeStream('Pixel Buds Bluetooth'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'bt', label: 'Pixel Buds Bluetooth' },
    ]);

    const stream = await requestMicrophone();

    // A mic on the wrong route beats no mic at all.
    expect(stream.getAudioTracks()[0].label).toBe('Pixel Buds Bluetooth');
  });

  it('falls back to the original stream if the swap fails', async () => {
    getUserMedia
      .mockResolvedValueOnce(fakeStream('Bluetooth headset'))
      .mockRejectedValueOnce(new Error('OverconstrainedError'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    const stream = await requestMicrophone();
    expect(stream.getAudioTracks()[0].label).toBe('Bluetooth headset');
  });
});

describe('the audio session around a capture', () => {
  it('has the recording session in place BEFORE asking for the mic, on iOS', async () => {
    // iOS Safari — the only engine that implements navigator.audioSession —
    // will not hand out a microphone unless the session is already a recording
    // one at the moment getUserMedia is called. Setting it afterwards is too
    // late, and setting 'playback' immediately before, which this briefly did,
    // leaves Safari with no mic at all.
    const order: string[] = [];
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { set type(v: string) { order.push(`session:${v}`); } },
    });
    getUserMedia.mockImplementation(async () => { order.push('getUserMedia'); return fakeStream(); });

    await requestMicrophone();

    const sessionAt = order.indexOf('session:play-and-record');
    const captureAt = order.indexOf('getUserMedia');
    expect(sessionAt, 'no recording session was requested on iOS').toBeGreaterThanOrEqual(0);
    expect(sessionAt).toBeLessThan(captureAt);
  });

  it('leaves the session alone on Android, where asking for one costs A2DP', async () => {
    const seen: string[] = [];
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
    });
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { set type(v: string) { seen.push(v); } },
    });

    await requestMicrophone();

    // A recording session is what moves a Bluetooth device to the HFP call
    // profile. Nothing in the capture path may ask for one off iOS.
    expect(seen).not.toContain('play-and-record');
  });
});

describe('stream lifecycle', () => {
  it('stops the running mic even after the warm cache was consumed', async () => {
    // requestMicrophone hands ownership to startAnalysis and nulls the cache,
    // so the cache is empty while a mic is live. Releasing has to reach that
    // stream too, or a reopen leaves the old routing running alongside the new.
    await warmMicPermission();
    const warmed = await getUserMedia.mock.results[0].value;
    await requestMicrophone();            // consumes the cache

    releaseMicStream();

    expect(warmed.getAudioTracks()[0].stop).toHaveBeenCalled();
  });

  it('survives localStorage being unavailable', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('private mode');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('private mode');
    });

    // A blocked store must leave the singer with working audio, not an
    // exception on the way into a song.
    await expect(requestMicrophone()).resolves.toBeDefined();

    getItem.mockRestore();
    setItem.mockRestore();
  });
});
