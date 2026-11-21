// @vitest-environment jsdom
// Needs localStorage and a navigator to stub getUserMedia onto.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  requestMicrophone,
  warmMicPermission,
  isBluetoothSpeakerMode,
  setBluetoothSpeakerMode,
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

describe('bluetooth speaker mode', () => {
  it('defaults to off, so scoring keeps its echo cancellation', async () => {
    expect(isBluetoothSpeakerMode()).toBe(false);

    await requestMicrophone();

    // AEC on is what stops the backing track bleeding into the mic and
    // inverting scores. It is also what costs the Bluetooth speaker, which is
    // why this is a choice rather than a default.
    expect(lastAudioConstraints()).toMatchObject({
      echoCancellation: true,
      noiseSuppression: true,
    });
  });

  it('turns off the voice DSP that costs Android its A2DP link', async () => {
    setBluetoothSpeakerMode(true);
    expect(isBluetoothSpeakerMode()).toBe(true);

    await requestMicrophone();

    // echoCancellation/noiseSuppression are what make Chrome capture through
    // VOICE_COMMUNICATION, which makes Android treat input and output as one
    // device — and A2DP, having no mic channel, cannot be it. Both must be
    // off or the music leaves the Bluetooth speaker.
    expect(lastAudioConstraints()).toMatchObject({
      echoCancellation: false,
      noiseSuppression: false,
    });
  });

  it('never enables auto gain, in either mode', async () => {
    // AGC lifts room noise during silence until the scorer reads it as
    // singing. Unrelated to routing, and must survive this change.
    await requestMicrophone();
    expect(lastAudioConstraints()).toMatchObject({ autoGainControl: false });

    setBluetoothSpeakerMode(true);
    releaseMicStream();
    await requestMicrophone();
    expect(lastAudioConstraints()).toMatchObject({ autoGainControl: false });
  });

  it('drops the warmed stream when the mode changes', async () => {
    // Constraints are fixed when the stream opens, so a stream warmed under
    // the old mode would keep the old routing however the toggle reads. The
    // warm path is what Sing.tsx uses before starting playback.
    await warmMicPermission();
    const warmed = await getUserMedia.mock.results[0].value;
    const stopSpy = warmed.getAudioTracks()[0].stop as ReturnType<typeof vi.fn>;

    setBluetoothSpeakerMode(true);
    expect(stopSpy).toHaveBeenCalled();

    // The next capture opens fresh, under the new constraints.
    await requestMicrophone();
    expect(lastAudioConstraints()).toMatchObject({ echoCancellation: false });
  });

  // ── Bluetooth microphone avoidance ──────────────────────────────────────
  // A Bluetooth speaker that can take calls advertises a mic. Opening it drags
  // the device from A2DP down to the HFP call profile, and A2DP is the only
  // profile carrying stereo music — so the music leaves the speaker. No
  // constraint prevents that; only choosing a different mic does.

  it('swaps a Bluetooth mic for the built-in one', async () => {
    setBluetoothSpeakerMode(true);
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
    setBluetoothSpeakerMode(true);
    getUserMedia.mockResolvedValueOnce(fakeStream('Built-in microphone'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    await requestMicrophone();

    // Nothing to fix, so no second capture and no needless mic restart.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('keeps the Bluetooth mic rather than losing audio when no built-in exists', async () => {
    setBluetoothSpeakerMode(true);
    getUserMedia.mockResolvedValueOnce(fakeStream('Pixel Buds Bluetooth'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'bt', label: 'Pixel Buds Bluetooth' },
    ]);

    const stream = await requestMicrophone();

    // A mic on the wrong route beats no mic at all.
    expect(stream.getAudioTracks()[0].label).toBe('Pixel Buds Bluetooth');
  });

  it('falls back to the original stream if the swap fails', async () => {
    setBluetoothSpeakerMode(true);
    getUserMedia
      .mockResolvedValueOnce(fakeStream('Bluetooth headset'))
      .mockRejectedValueOnce(new Error('OverconstrainedError'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    const stream = await requestMicrophone();
    expect(stream.getAudioTracks()[0].label).toBe('Bluetooth headset');
  });

  it('never touches the mic choice when the mode is off', async () => {
    getUserMedia.mockResolvedValueOnce(fakeStream('Bluetooth headset'));
    enumerateDevices.mockResolvedValue([
      { kind: 'audioinput', deviceId: 'builtin', label: 'Built-in microphone' },
    ]);

    await requestMicrophone();

    // Someone singing into a Bluetooth headset, by choice, keeps it.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('stops the running mic even after the warm cache was consumed', async () => {
    // requestMicrophone hands ownership to startAnalysis and nulls the cache,
    // so the cache is empty while a mic is live. Releasing has to reach that
    // stream too, or toggling the mode leaves the old routing running while
    // the pill claims otherwise.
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
    expect(isBluetoothSpeakerMode()).toBe(false);
    expect(() => setBluetoothSpeakerMode(true)).not.toThrow();
    await expect(requestMicrophone()).resolves.toBeDefined();

    getItem.mockRestore();
    setItem.mockRestore();
  });
});
