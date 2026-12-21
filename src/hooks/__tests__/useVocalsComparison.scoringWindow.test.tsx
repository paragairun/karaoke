// @vitest-environment jsdom
// Hook-level test of the scoring window and the real browser microphone path.
// The real useVocalsComparison analysis loop runs against mocked Web Audio.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act } from 'react';
import {
  installAudioMocks, setupHook, noise, tone, plus, audioPermissionsMock,
} from './audioHarness';

vi.mock('@/lib/audioPermissions', async () => (await import('./audioHarness')).audioPermissionsMock);
import { useVocalsComparison } from '@/hooks/useVocalsComparison';

const room = noise(0.005);
const singing = plus(tone(220, 0.3), room); // in tune with the 220 Hz reference

beforeEach(() => installAudioMocks());

describe('useVocalsComparison browser scoring path', () => {
  it('acquires the browser mic and scores live audio without opting into native capture', async () => {
    const h = await setupHook(useVocalsComparison, { scoringEnabled: true });

    // A normal web visit must use getUserMedia through requestMicrophone().
    // No native-mic preference is supplied by the browser harness.
    expect(audioPermissionsMock.requestMicrophone).toHaveBeenCalledTimes(1);
    expect(audioPermissionsMock.createAudioContext).toHaveBeenCalledTimes(1);

    // First let the noise-floor tracker learn the room, then feed an in-tune
    // singer signal through the browser analyser for the real scoring loop.
    await h.run(1, room);
    await h.run(4, singing);

    const metrics = h.get().metrics;
    const snapshot = h.snap();
    expect(metrics.nativeMic ?? null).toBeNull();
    expect(metrics.volume).toBeGreaterThan(0.01);
    expect(snapshot.refActiveFrames).toBeGreaterThan(0);
    expect(snapshot.scoredFrames).toBeGreaterThan(0);
    expect(snapshot.accuracy!).toBeGreaterThan(95);
    expect(snapshot.total).toBeGreaterThan(0);
  });
});
