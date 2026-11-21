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
function fakeStream(): MediaStream {
  const track = {
    kind: 'audio',
    label: 'Fake mic',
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

/** The audio constraints object passed to the most recent getUserMedia call. */
function lastAudioConstraints(): MediaTrackConstraints {
  const call = getUserMedia.mock.calls.at(-1);
  return (call?.[0] as MediaStreamConstraints).audio as MediaTrackConstraints;
}

beforeEach(() => {
  localStorage.clear();
  releaseMicStream();

  getUserMedia = vi.fn().mockResolvedValue(fakeStream());
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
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
