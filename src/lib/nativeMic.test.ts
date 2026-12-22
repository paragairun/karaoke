// @vitest-environment jsdom
// Needs atob, which decodePcmFrame uses.
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  decodePcmFrame,
  probeNativeMic,
  startNativeMic,
  startNativeLivePA,
  stopNativeLivePA,
  setNativeLivePAVolume,
  isBluetoothSpeakerConnected,
  stopNativeMic,
  ANALYSIS_GAIN,
  __resetNativeMicForTest,
} from './nativeMic';

// ─── The cross-language contract ──────────────────────────────────────────────
//
// This exact base64 string is asserted on the Java side too, in
// android/app/src/test/java/in/karaokeparty/app/mic/MicFramesTest.java
// (packsLittleEndian). Samples 0x0102 and -2, little-endian, are the bytes
// 02 01 FE FF, which base64 to "AgH+/w==".
//
// Testing both halves against the same literal is the only thing that catches
// a byte-order mismatch, because one does not throw: it produces
// plausible-looking noise that scores badly for reasons nobody can see.

const CONTRACT_BASE64 = 'AgH+/w==';

describe('decodePcmFrame', () => {
  it('decodes the same bytes the Java encoder produces', () => {
    const frame = decodePcmFrame(CONTRACT_BASE64, 1);

    expect(frame).toHaveLength(2);
    expect(frame[0]).toBeCloseTo(0x0102 / 32768, 9);
    expect(frame[1]).toBeCloseTo(-2 / 32768, 9);
  });

  it('sign-extends, so loud negative samples are not read as huge positives', () => {
    // 0x8000 is -32768, the most negative sample there is. Read as unsigned it
    // becomes +32768 — a full-scale phase inversion on every negative peak,
    // which wrecks pitch detection without ever looking broken.
    const bytes = new Uint8Array([0x00, 0x80, 0xff, 0x7f]);   // -32768, +32767
    const base64 = btoa(String.fromCharCode(...bytes));

    const frame = decodePcmFrame(base64, 1);

    expect(frame[0]).toBeCloseTo(-1, 6);
    expect(frame[1]).toBeCloseTo(32767 / 32768, 6);
  });

  it('applies the same gain the web capture path uses', () => {
    // useVocalsComparison puts a GainNode of 10 in front of its analyser, and
    // every threshold in the scorer is calibrated against that boosted signal.
    // Native frames arriving unboosted would sit a factor of ten below the
    // voice gate and never register as singing.
    const plain = decodePcmFrame(CONTRACT_BASE64, 1);
    const boosted = decodePcmFrame(CONTRACT_BASE64);

    expect(ANALYSIS_GAIN).toBe(10);
    expect(boosted[0]).toBeCloseTo(plain[0] * ANALYSIS_GAIN, 9);
  });

  it('does not clamp, because the web path does not either', () => {
    // A GainNode produces values above 1.0 and the analyser sees them.
    // Clamping here would make native quieter than web at exactly the moments
    // that score highest.
    const bytes = new Uint8Array([0xff, 0x7f]);   // +32767
    const frame = decodePcmFrame(btoa(String.fromCharCode(...bytes)));

    expect(frame[0]).toBeGreaterThan(9);
  });

  it('returns an empty frame for an empty string', () => {
    expect(decodePcmFrame('')).toHaveLength(0);
  });

  it('ignores a trailing odd byte rather than inventing a sample', () => {
    // Three bytes is one and a half samples. Reading the half would append a
    // sample built from one byte and whatever charCodeAt returns past the end.
    const frame = decodePcmFrame(btoa(String.fromCharCode(0x01, 0x02, 0x03)), 1);
    expect(frame).toHaveLength(1);
  });
});

// ─── Availability ─────────────────────────────────────────────────────────────

const frameHandlers: Array<(e: { pcm: string; rms: number; seq: number; sampleRate: number }) => void> = [];
const traceHandlers: Array<(e: { phase: string; elapsedMs: number; detail?: string }) => void> = [];
let fakePlugin: Record<string, ReturnType<typeof vi.fn>>;
let isNative = true;
let removeSpy: ReturnType<typeof vi.fn>;
let registerPluginCalls = 0;

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => isNative },
  registerPlugin: () => {
    registerPluginCalls++;
    return fakePlugin;
  },
}));

beforeEach(() => {
  __resetNativeMicForTest();
  frameHandlers.length = 0;
  traceHandlers.length = 0;
  isNative = true;
  registerPluginCalls = 0;
  removeSpy = vi.fn().mockResolvedValue(undefined);
  fakePlugin = {
    ping: vi.fn().mockResolvedValue({ pong: true, plugin: 'KaraokeMic', version: 1 }),
    diagnostics: vi.fn().mockResolvedValue({ manufacturer: 'test', sdkInt: 35, recordAudioGranted: true }),
    isAvailable: vi.fn().mockResolvedValue({ available: true, sampleRate: 16000, hopSamples: 512, unprocessedSupported: true }),
    start: vi.fn().mockResolvedValue({ source: 'unprocessed', captureRate: 16000, sampleRate: 16000, hopSamples: 512 }),
    stop: vi.fn().mockResolvedValue(undefined),
    startLivePA: vi.fn().mockResolvedValue({ enabled: true, sampleRate: 16000 }),
    getLivePAStatus: vi.fn().mockResolvedValue({ enabled: true, sampleRate: 16000, mixedFrames: 8192, availableBluetoothDeviceType: 8, availableBluetoothDeviceName: 'Bluetooth A2DP' }),
    isBluetoothSpeakerConnected: vi.fn().mockResolvedValue({ connected: true }),
    stopLivePA: vi.fn().mockResolvedValue({ enabled: false, sampleRate: 16000 }),
    setLivePAVolume: vi.fn().mockResolvedValue({ volume: 0.5 }),
    addListener: vi.fn(async (event: string, handler: never) => {
      if (event === 'frame') frameHandlers.push(handler as never);
      if (event === 'probeTrace') traceHandlers.push(handler as never);
      return { remove: removeSpy };
    }),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('probeNativeMic', () => {
  it('registers the Capacitor plugin synchronously without a dynamic module load', async () => {
    const probing = probeNativeMic();

    // loadPlugin must complete its registration step in the same JS turn;
    // only the native availability bridge call is asynchronous.
    expect(registerPluginCalls).toBe(1);
    expect(fakePlugin.ping).not.toHaveBeenCalled();
    expect(fakePlugin.isAvailable).not.toHaveBeenCalled();

    await expect(probing).resolves.toMatchObject({ sampleRate: 16000 });
    expect(fakePlugin.ping).toHaveBeenCalledTimes(1);
    expect(fakePlugin.diagnostics).toHaveBeenCalledTimes(1);
    expect(fakePlugin.diagnostics.mock.invocationCallOrder[0]).toBeLessThan(fakePlugin.isAvailable.mock.invocationCallOrder[0]);
    expect(fakePlugin.ping.mock.invocationCallOrder[0]).toBeLessThan(fakePlugin.diagnostics.mock.invocationCallOrder[0]);
    expect(fakePlugin.isAvailable).toHaveBeenCalledTimes(1);
  });

  it('does not assimilate the Capacitor plugin proxy as a Promise thenable', async () => {
    let thenReads = 0;
    fakePlugin = new Proxy(fakePlugin, {
      get(target, property, receiver) {
        if (property === 'then') {
          thenReads++;
          return vi.fn();
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(probeNativeMic()).resolves.toMatchObject({ sampleRate: 16000 });
    expect(thenReads).toBe(0);
    expect(fakePlugin.ping).toHaveBeenCalledTimes(1);
  });

  it('stops before availability when the installed APK does not implement ping', async () => {
    fakePlugin.ping.mockRejectedValue(new Error('not implemented'));
    expect(await probeNativeMic()).toBeNull();
    expect(fakePlugin.ping).toHaveBeenCalledTimes(1);
    expect(fakePlugin.isAvailable).not.toHaveBeenCalled();
    const { getNativeMicDiagnostics } = await import('./nativeMic');
    expect(getNativeMicDiagnostics()).toMatchObject({ stage: 'availability probe failed', error: expect.stringContaining('not implemented') });
  });

  it('reports what the plugin supports', async () => {
    const info = await probeNativeMic();
    expect(info).toMatchObject({ sampleRate: 16000, hopSamples: 512 });
  });

  it('returns null on the web, so the caller uses getUserMedia', async () => {
    isNative = false;
    expect(await probeNativeMic()).toBeNull();
  });

  it('returns null on an APK older than the plugin', async () => {
    // server.url means this JavaScript ships independently of the APK and can
    // be newer than it. The probe reports the missing native implementation;
    // the caller decides whether browser capture is permitted for its mode.
    fakePlugin.isAvailable.mockRejectedValue(new Error('not implemented'));
    expect(await probeNativeMic()).toBeNull();
  });

  it('returns null when the plugin says it is unavailable', async () => {
    fakePlugin.isAvailable.mockResolvedValue({ available: false });
    expect(await probeNativeMic()).toBeNull();
  });

  it('registers and removes the native probe trace listener', async () => {
    const info = await probeNativeMic();
    expect(info).toMatchObject({ sampleRate: 16000 });
    expect(fakePlugin.addListener).toHaveBeenCalledWith('probeTrace', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('asks only once after the first probe has completed', async () => {
    await probeNativeMic();
    await probeNativeMic();
    expect(fakePlugin.isAvailable).toHaveBeenCalledTimes(1);
  });

  it('shares a single in-flight plugin load and availability probe', async () => {
    let resolveAvailability!: (value: { available: boolean; sampleRate: number; hopSamples: number }) => void;
    fakePlugin.isAvailable.mockReturnValue(new Promise(resolve => {
      resolveAvailability = resolve;
    }));

    const first = probeNativeMic();
    const second = probeNativeMic();
    await vi.waitFor(() => {
      expect(registerPluginCalls).toBe(1);
      expect(fakePlugin.isAvailable).toHaveBeenCalledTimes(1);
    });

    const available = { available: true, sampleRate: 16000, hopSamples: 512 };
    resolveAvailability(available);
    await expect(Promise.all([first, second])).resolves.toEqual([available, available]);
    expect(registerPluginCalls).toBe(1);
  });
});

// ─── Capture ──────────────────────────────────────────────────────────────────

describe('Bluetooth speaker detection', () => {
  it('reports a connected Bluetooth media output', async () => {
    await probeNativeMic();
    await expect(isBluetoothSpeakerConnected()).resolves.toBe(true);
    expect(fakePlugin.isBluetoothSpeakerConnected).toHaveBeenCalledTimes(1);
  });

  it('reports disconnected when no Bluetooth media output is present', async () => {
    await probeNativeMic();
    fakePlugin.isBluetoothSpeakerConnected.mockResolvedValue({ connected: false });
    await expect(isBluetoothSpeakerConnected()).resolves.toBe(false);
  });

  it('remains compatible with older APKs without the route method', async () => {
    await probeNativeMic();
    delete (fakePlugin as Record<string, unknown>).isBluetoothSpeakerConnected;
    await expect(isBluetoothSpeakerConnected()).resolves.toBe(false);
  });
});

describe('startNativeMic', () => {
  it('does not await the Capacitor proxy between availability and AudioRecord startup', async () => {
    let thenReads = 0;
    fakePlugin = new Proxy(fakePlugin, {
      get(target, property, receiver) {
        if (property === 'then') {
          thenReads++;
          return (resolve: (value: unknown) => void) => resolve(undefined);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(startNativeMic(() => {})).resolves.toMatchObject({ source: 'unprocessed' });
    expect(thenReads).toBe(0);
    expect(fakePlugin.addListener).toHaveBeenCalledWith('frame', expect.any(Function));
    expect(fakePlugin.start).toHaveBeenCalledTimes(1);
  });

  it('does not await the Capacitor proxy in any Live PA operation', async () => {
    let thenReads = 0;
    fakePlugin = new Proxy(fakePlugin, {
      get(target, property, receiver) {
        if (property === 'then') {
          thenReads++;
          return (resolve: (value: unknown) => void) => resolve(undefined);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(startNativeLivePA()).resolves.toMatchObject({ enabled: true });
    await expect(stopNativeLivePA()).resolves.toBeUndefined();
    await expect(setNativeLivePAVolume(0.5)).resolves.toBeUndefined();
    expect(thenReads).toBe(0);
    expect(fakePlugin.startLivePA).toHaveBeenCalledTimes(1);
    expect(fakePlugin.getLivePAStatus).toHaveBeenCalledTimes(1);
    expect(fakePlugin.stopLivePA).toHaveBeenCalledTimes(1);
    expect(fakePlugin.setLivePAVolume).toHaveBeenCalledWith({ volume: 0.5 });
  });

  it('delivers decoded frames with the level already scaled', async () => {
    const frames: unknown[] = [];
    const info = await startNativeMic(f => frames.push(f));

    expect(info).toMatchObject({ source: 'unprocessed' });

    frameHandlers[0]({ pcm: CONTRACT_BASE64, rms: 0.02, seq: 7, sampleRate: 16000 });

    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ seq: 7, sampleRate: 16000 });
    // The level is scaled the same way the samples are, or the voice gate and
    // the samples it gates on would disagree.
    expect((frames[0] as { level: number }).level).toBeCloseTo(0.02 * ANALYSIS_GAIN, 9);
    expect((frames[0] as { samples: Float32Array }).samples).toHaveLength(2);
  });

  it('returns null on the web without starting anything', async () => {
    isNative = false;
    expect(await startNativeMic(() => {})).toBeNull();
    expect(fakePlugin.start).not.toHaveBeenCalled();
  });

  it('stops any previous capture first', async () => {
    // Two AudioRecords on one device is how you end up recording silence.
    await startNativeMic(() => {});
    await startNativeMic(() => {});
    expect(fakePlugin.stop).toHaveBeenCalled();
  });

  it('detaches the listener if start fails', async () => {
    // A listener left on a capture that never started makes the next start
    // believe one is already running.
    fakePlugin.start.mockRejectedValue(new Error('mic busy'));

    await expect(startNativeMic(() => {})).rejects.toThrow('mic busy');
    expect(removeSpy).toHaveBeenCalled();
  });

  it('falls back to the reported rate when an event omits it', async () => {
    const frames: Array<{ sampleRate: number }> = [];
    await startNativeMic(f => frames.push(f));

    frameHandlers[0]({ pcm: CONTRACT_BASE64, rms: 0.01, seq: 1, sampleRate: 0 });

    // Passing 0 to detectPitch would make every lag NaN and silently score
    // nothing at all.
    expect(frames[0].sampleRate).toBe(16000);
  });

  it('reports a native capture stall when PCM frames stop arriving', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    await startNativeMic(() => {}, onError);

    await vi.advanceTimersByTimeAsync(3001);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toContain('stopped delivering audio frames');
    const { getNativeMicDiagnostics } = await import('./nativeMic');
    expect(getNativeMicDiagnostics().stage).toBe('capture stalled');
  });

  it('resets the stall watchdog across Android pause and resume', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    await startNativeMic(() => {}, onError);

    traceHandlers.forEach(handler => handler({ phase: 'capture-paused', elapsedMs: 0 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(onError).not.toHaveBeenCalled();

    traceHandlers.forEach(handler => handler({ phase: 'capture-resuming', elapsedMs: 0 }));
    await vi.advanceTimersByTimeAsync(3001);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('stopNativeMic', () => {
  it('is safe when nothing is running', async () => {
    await expect(stopNativeMic()).resolves.toBeUndefined();
  });

  it('cancels an in-flight native start before completing shutdown', async () => {
    let resolveStart!: (value: { source: string; sampleRate: number; hopSamples: number }) => void;
    fakePlugin.start.mockReturnValue(new Promise(resolve => {
      resolveStart = resolve;
    }));

    const starting = startNativeMic(() => {});
    const startupRejection = expect(starting).rejects.toThrow('cancelled by shutdown');
    await vi.waitFor(() => expect(fakePlugin.start).toHaveBeenCalledTimes(1));
    const stopping = stopNativeMic();

    // Shutdown invalidates the pending startup; when the bridge eventually
    // resolves, startup must clean up rather than report an active capture.
    resolveStart({ source: 'unprocessed', sampleRate: 16000, hopSamples: 512 });

    await Promise.all([startupRejection, stopping]);
    expect(fakePlugin.stop).toHaveBeenCalled();
  });

  it('cancels a start queued behind shutdown when a second stop is requested', async () => {
    await probeNativeMic();

    let resolveFirstStop!: () => void;
    fakePlugin.stop.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveFirstStop = () => resolve();
    }));

    const firstStop = stopNativeMic();
    await vi.waitFor(() => expect(fakePlugin.stop).toHaveBeenCalledTimes(1));

    const queuedStart = startNativeMic(() => {});
    const startupRejection = expect(queuedStart).rejects.toThrow('cancelled by shutdown');
    const secondStop = stopNativeMic();
    resolveFirstStop();

    await Promise.all([firstStop, startupRejection, secondStop]);
    // A queued start invalidated by the second stop must never reach AudioRecord.start().
    expect(fakePlugin.start).not.toHaveBeenCalled();
    expect(fakePlugin.stop).toHaveBeenCalledTimes(2);
  });

  it('survives a plugin that throws on stop', async () => {
    await startNativeMic(() => {});
    fakePlugin.stop.mockRejectedValue(new Error('already stopped'));
    await expect(stopNativeMic()).resolves.toBeUndefined();
  });

  it('cleans up a native start that resolves after shutdown was requested', async () => {
    let resolveStart!: (value: { source: string; sampleRate: number; hopSamples: number }) => void;
    fakePlugin.start.mockReturnValue(new Promise(resolve => {
      resolveStart = resolve;
    }));

    const starting = startNativeMic(() => {});
    const startupRejection = expect(starting).rejects.toThrow('cancelled by shutdown');
    await vi.waitFor(() => expect(fakePlugin.start).toHaveBeenCalledTimes(1));

    const stopping = stopNativeMic();
    resolveStart({ source: 'unprocessed', sampleRate: 16000, hopSamples: 512 });

    await Promise.all([startupRejection, stopping]);
    // Startup's cancellation cleanup and the explicit stop both make a
    // best-effort stop, so a late AudioRecord start cannot remain active.
    expect(fakePlugin.stop.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('settles failed startup when native cleanup never responds', async () => {
    vi.useFakeTimers();
    fakePlugin.start.mockRejectedValue(new Error('mic busy'));
    fakePlugin.stop.mockImplementation(() => new Promise<void>(() => {}));

    const starting = startNativeMic(() => {});
    // Attach the rejection assertion before advancing timers; the startup
    // intentionally rejects as soon as bounded cleanup completes.
    const startupRejection = expect(starting).rejects.toThrow('mic busy');
    await vi.runAllTimersAsync();

    await startupRejection;
  });

  it('bounds a native shutdown bridge call that never responds', async () => {
    vi.useFakeTimers();
    fakePlugin.stop.mockImplementation(() => new Promise<void>(() => {}));

    const stopping = stopNativeMic();
    await vi.runAllTimersAsync();

    await expect(stopping).resolves.toBeUndefined();
  });
});

// ─── Frame window ─────────────────────────────────────────────────────────────

describe('FrameWindow', () => {
  it('withholds the window until it is full', async () => {
    // A half-filled buffer is half audio and half zeros, which reads as a
    // signal that cuts to silence mid-frame: aperiodic, so it fails the
    // clarity gate and scores nothing while looking like a working mic.
    const { FrameWindow } = await import('./nativeMic');
    const w = new FrameWindow(4);

    expect(w.latest()).toBeNull();
    w.push(new Float32Array([1, 2]));
    expect(w.latest()).toBeNull();
    w.push(new Float32Array([3, 4]));
    expect(w.latest()).not.toBeNull();
  });

  it('keeps samples in order, oldest first', async () => {
    const { FrameWindow } = await import('./nativeMic');
    const w = new FrameWindow(4);
    w.push(new Float32Array([1, 2]));
    w.push(new Float32Array([3, 4]));

    expect(Array.from(w.latest()!)).toEqual([1, 2, 3, 4]);
  });

  it('slides, discarding the oldest samples', async () => {
    const { FrameWindow } = await import('./nativeMic');
    const w = new FrameWindow(4);
    w.push(new Float32Array([1, 2]));
    w.push(new Float32Array([3, 4]));
    w.push(new Float32Array([5, 6]));

    expect(Array.from(w.latest()!)).toEqual([3, 4, 5, 6]);
  });

  it('keeps only the newest samples of an oversized frame', async () => {
    const { FrameWindow } = await import('./nativeMic');
    const w = new FrameWindow(3);
    w.push(new Float32Array([1, 2, 3, 4, 5]));

    expect(Array.from(w.latest()!)).toEqual([3, 4, 5]);
  });

  it('holds exactly 1024 samples by default, enough for the lowest lag', async () => {
    // detectPitch searches up to sampleRate/60 — 266 lags at 16 kHz — and
    // needs well over that many samples for its CMNDF to be meaningful.
    const { FrameWindow } = await import('./nativeMic');
    expect(new FrameWindow().size).toBe(1024);
  });

  it('empties on reset, so a new song does not start with the last one', async () => {
    const { FrameWindow } = await import('./nativeMic');
    const w = new FrameWindow(2);
    w.push(new Float32Array([1, 2]));
    expect(w.latest()).not.toBeNull();

    w.reset();
    expect(w.latest()).toBeNull();
  });

  it('rejects a non-positive size instead of never producing a window', async () => {
    const { FrameWindow } = await import('./nativeMic');
    expect(() => new FrameWindow(0)).toThrow();
  });
});
