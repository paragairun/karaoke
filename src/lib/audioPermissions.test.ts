// @vitest-environment jsdom
// Needs localStorage and a navigator to stub getUserMedia onto.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  requestMicrophone,
  warmMicPermission,
  reopenMicPlain,
  reopenMicWithEchoCancellation,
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

    releaseMicStream();
    await reopenMicWithEchoCancellation();
    expect(lastAudioConstraints()).toMatchObject({ autoGainControl: false });
  });

  it('reopens on the Bluetooth-friendly path, with no device pinned', async () => {
    // The first answer to a silent capture. requestMicrophone pins an input
    // when it moves off a Bluetooth device's own mic, and that pinned device
    // is itself a suspect — so this lets Chrome choose again on the same
    // constraints, which costs the speaker nothing.
    await reopenMicPlain();

    expect(lastAudioConstraints()).toMatchObject({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
    expect(lastAudioConstraints()).not.toHaveProperty('deviceId');
  });

  it('asks for echo cancellation only on the deliberate fallback', async () => {
    // The remedy the probe reaches for when the A2DP-safe capture turns out to
    // be unscoreable in this room. It costs the Bluetooth speaker, which is
    // why nothing else may request it.
    await reopenMicWithEchoCancellation();

    expect(lastAudioConstraints()).toMatchObject({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
    });
  });

  it('stops the running mic before reopening it', async () => {
    // Two live captures on Android is how you end up recording from one device
    // and routing to another.
    await warmMicPermission();
    const first = await getUserMedia.mock.results[0].value;

    await reopenMicWithEchoCancellation();

    expect(first.getAudioTracks()[0].stop).toHaveBeenCalled();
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
