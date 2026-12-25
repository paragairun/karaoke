import { Capacitor, registerPlugin } from '@capacitor/core';

// =============================================================================
// nativeMic.ts — the Android app's microphone, which keeps Bluetooth on A2DP
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHY THIS EXISTS
// ---------------
// Chrome's getUserMedia on Android captures through the platform's voice path.
// Android then treats input and output as one "communication device", and A2DP
// — the only Bluetooth profile carrying stereo music — has no microphone
// channel, so it cannot be that device. With a car head unit connected the car
// switches to its hands-free CALL profile, shows a phone-call interface, and
// since no call is in progress nothing plays from the car OR the phone. A
// streaming site plays fine on the same car because it never opens a mic.
//
// No web API avoids this. getUserMedia cannot choose a capture source, and the
// constraints that exist (echoCancellation and friends) are what request the
// voice path to begin with. It is a platform boundary.
//
// Native Android lets the app select the AudioRecord source. KaraokeMicPlugin
// prefers MIC for device-tuned capture and retains UNPROCESSED as a fallback,
// without requesting Bluetooth SCO. It sends 48 kHz capture to Live PA and
// independently decimated 16 kHz frames to the existing TypeScript scorer,
// preserving one pitch detector and one scoring model in the project.
//
// WEB / APK COMPATIBILITY
// -----------------------
// capacitor.config.ts points server.url at the live site, so JavaScript can
// be newer than the native code in an installed APK. This module reports
// native capability once and shares that result with every caller. Optional
// callers may choose a browser path when the plugin is absent; Android's
// required-native mode must reject that outcome rather than silently falling
// back to WebView capture.
// =============================================================================

/**
 * Matches the GainNode the web capture path puts in front of its analyser
 * (useVocalsComparison: gain.gain.value = 10).
 *
 * Every threshold in the scorer — SILENCE_RMS, VOICE_MIN_LEVEL, the noise
 * floor ratio — is calibrated against that boosted signal. Native frames have
 * to arrive on the same scale or none of those numbers mean what they say.
 * Deliberately NOT clamped: the web path does not clamp either, and matching
 * its behaviour matters more than tidiness.
 */
export const ANALYSIS_GAIN = 10;

export interface NativeMicInfo {
  /** Rate the frames arrive at — what to pass detectPitch as sampleRate. */
  sampleRate: number;
  /** Samples per frame. */
  hopSamples: number;
  /** Which AudioRecord source opened: 'unprocessed' or 'mic'. */
  source?: string;
  /** Rate the hardware captured at, before decimation. Diagnostics only. */
  captureRate?: number;
  /** Whether the device advertises genuine unprocessed capture. */
  unprocessedSupported?: boolean;
  /** Permission state the plugin reported, for the debug panel. */
  hasPermission?: string;
  /**
   * Whether any input device can actually hear the room.
   *
   * False on an Android TV whose only input is a loopback of its own output.
   * AudioRecord would initialise there and return silence forever, so this is
   * the difference between "no microphone on this device" and a song that
   * scores zero with no explanation.
   */
  hasUsableMic?: boolean;
  /** Input device types present, for diagnostics. */
  inputs?: string;
}

export interface NativeMicFrame {
  /** Gain-applied samples, ready for detectPitch. */
  samples: Float32Array;
  /** Level of the FULL-RATE block, before filtering, with the gain applied. */
  level: number;
  seq: number;
  sampleRate: number;
}

// ─── Frame decoding ──────────────────────────────────────────────────────────

/**
 * Decodes one base64 block of little-endian 16-bit PCM.
 *
 * Little-endian and /32768 both have to match MicFrames.encodeBase64LE on the
 * Java side exactly; the pair is covered by tests on both sides, against the
 * same byte sequence, because a mismatch here does not throw — it produces
 * plausible-looking noise that scores badly for reasons nobody can see.
 */
export function decodePcmFrame(base64: string, gain = ANALYSIS_GAIN): Float32Array {
  if (!base64) return new Float32Array(0);

  const binary = atob(base64);
  const count = binary.length >> 1;         // two bytes per sample
  const out = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const lo = binary.charCodeAt(i * 2);
    const hi = binary.charCodeAt(i * 2 + 1);
    // Reassemble, then sign-extend: 0x8000 and above is negative.
    const unsigned = (hi << 8) | lo;
    const signed = unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
    out[i] = (signed / 32768) * gain;
  }

  return out;
}

// ─── Plugin access ───────────────────────────────────────────────────────────

interface KaraokeMicPlugin {
  ping(): Promise<{ pong: boolean; plugin: string; version: number }>;
  diagnostics(): Promise<Record<string, string | number | boolean>>;
  isAvailable(): Promise<NativeMicInfo & { available: boolean }>;
  start(): Promise<NativeMicInfo>;
  stop(): Promise<void>;
  startLivePA(): Promise<LivePAStatus>;
  getLivePAStatus?(): Promise<LivePAStatus>;
  isBluetoothSpeakerConnected?(): Promise<{ connected: boolean }>;
  stopLivePA(): Promise<LivePAStatus>;
  setLivePAVolume(options: { volume: number }): Promise<{ volume: number }>;
  addListener(
    event: 'frame',
    handler: (e: { pcm: string; rms: number; seq: number; sampleRate: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(event: 'probeTrace', handler: (e: { phase: string; elapsedMs: number; detail?: string }) => void): Promise<{ remove: () => Promise<void> }>;
}

export interface LivePAStatus {
  enabled: boolean;
  sampleRate: number;
  bufferedSamples?: number;
  mixedFrames?: number;
  droppedSamples?: number;
  droppedScoringBlocks?: number;
  droppedScoringFrames?: number;
  mixerUnderrunSamples?: number;
  bufferedMs?: number;
  processorCallbacks?: number;
  processorAverageNanos?: number;
  processorMaxNanos?: number;
  processorOverBudgetCallbacks?: number;
  lastOutputRate?: number;
  lastOutputFrames?: number;
  audioTrackUnderruns?: number;
  lastAudioTrackUnderrunBufferBytes?: number;
  lastAudioTrackUnderrunBufferMs?: number;
  lastAudioTrackUnderrunElapsedSinceFeedMs?: number;
  availableBluetoothDeviceType?: number;
  availableBluetoothDeviceName?: string;
}

let plugin: KaraokeMicPlugin | null = null;
let listener: { remove: () => Promise<void> } | null = null;
let nativeTraceListener: { remove: () => Promise<void> } | null = null;

// These module-level values are the sole authority for native capability and
// lifecycle coordination. React components subscribe to the diagnostic
// snapshot; they never keep their own competing availability result.
let probeInFlight: Promise<NativeMicInfo | null> | null = null;
let nativeStartInFlight: Promise<NativeMicInfo | null> | null = null;
let nativeStopInFlight: Promise<void> | null = null;
// Invalidates any startup that is still crossing the native bridge when stop is requested.
let nativeMicLifecycleGeneration = 0;
const NATIVE_MIC_FRAME_STALL_TIMEOUT_MS = 3000;
let nativeMicWatchdog: ReturnType<typeof setTimeout> | null = null;
let livePAStatusInterval: ReturnType<typeof setInterval> | null = null;
let nativeMicWatchdogPaused = false;
let nativeMicStallHandler: ((error: Error) => void) | null = null;

function clearNativeMicWatchdog(): void {
  if (nativeMicWatchdog !== null) clearTimeout(nativeMicWatchdog);
  nativeMicWatchdog = null;
}
function clearLivePAStatusPolling(): void {
  if (livePAStatusInterval !== null) clearInterval(livePAStatusInterval);
  livePAStatusInterval = null;
}

function publishLivePAStatus(status: LivePAStatus): void {
  updateNativeMicDiagnostics({
    nativeRuntime: { ...nativeMicDiagnostics.nativeRuntime, livePA: JSON.stringify(status) },
  });
}


function armNativeMicWatchdog(): void {
  clearNativeMicWatchdog();
  if (nativeMicWatchdogPaused || !nativeMicStallHandler) return;
  const lastFrameAt = nativeMicDiagnostics.lastFrameAt;
  const remaining = lastFrameAt === null
    ? NATIVE_MIC_FRAME_STALL_TIMEOUT_MS
    : Math.max(0, NATIVE_MIC_FRAME_STALL_TIMEOUT_MS - (Date.now() - lastFrameAt));
  nativeMicWatchdog = setTimeout(() => {
    if (nativeMicWatchdogPaused || !nativeMicStallHandler) return;
    const latestFrameAt = nativeMicDiagnostics.lastFrameAt;
    const staleFor = latestFrameAt === null ? NATIVE_MIC_FRAME_STALL_TIMEOUT_MS : Date.now() - latestFrameAt;
    if (staleFor < NATIVE_MIC_FRAME_STALL_TIMEOUT_MS) {
      armNativeMicWatchdog();
      return;
    }
    const error = new Error('Native Android microphone stopped delivering audio frames for ' + Math.round(staleFor) + 'ms.');
    updateNativeMicDiagnostics({
      stage: 'capture stalled',
      detail: 'AudioRecord had started, but no PCM frames arrived within the 3-second watchdog window.',
      error: error.message,
    });
    clearNativeMicWatchdog();
    nativeMicStallHandler?.(error);
  }, remaining);
}

export interface NativeMicDiagnostics {
  stage: string;
  detail: string;
  updatedAt: number;
  frames: number;
  lastFrameLevel: number | null;
  lastFrameAt: number | null;
  info: NativeMicInfo | null;
  available: boolean | null;
  error: string | null;
  probeId: string | null;
  elapsedMs: number | null;
  nativeTrace: string | null;
  runtime: Record<string, string>;
  nativeRuntime: Record<string, string | number | boolean>;
  events: string[];
}

const NATIVE_MIC_DIAGNOSTIC_BUILD = 'kp-native-mic-e2e-2026-12-21-r1';

function collectWebRuntimeDiagnostics(): Record<string, string> {
  const w = window as Window & {
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string; Plugins?: unknown };
    Android?: unknown;
    androidBridge?: unknown;
  };
  const cap = w.Capacitor;
  const bridgeKeys = Object.keys(w).filter(k => /capacitor|androidbridge|webkitmessage/i.test(k)).slice(0, 20);
  return {
    diagnosticBuild: NATIVE_MIC_DIAGNOSTIC_BUILD,
    capturedAt: new Date().toISOString(),
    href: window.location.origin + window.location.pathname,
    queryKeys: Array.from(new URLSearchParams(window.location.search).keys()).join(',') || '-',
    readyState: document.readyState,
    visibility: document.visibilityState,
    secureContext: String(window.isSecureContext),
    online: String(navigator.onLine),
    userAgent: navigator.userAgent,
    platform: navigator.platform || '-',
    language: navigator.language || '-',
    capacitorObject: String(!!Capacitor),
    capacitorPlatform: (() => { try { return typeof Capacitor.getPlatform === 'function' ? Capacitor.getPlatform() : (cap?.getPlatform?.() ?? 'unavailable'); } catch (e) { return 'error: ' + String(e); } })(),
    capacitorNative: (() => { try { return String(Capacitor.isNativePlatform()); } catch (e) { try { return String(cap?.isNativePlatform?.() ?? 'unavailable'); } catch (nested) { return 'error: ' + String(nested); } } })(),
    capacitorPluginsObject: String(!!cap?.Plugins),
    nativeBridgeGlobals: bridgeKeys.join(',') || '-',
    mediaDevices: String(!!navigator.mediaDevices),
    getUserMedia: String(!!navigator.mediaDevices?.getUserMedia),
    audioContext: String(!!(window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)),
    permissionsApi: String(!!navigator.permissions?.query),
    mediaSession: String(!!navigator.mediaSession),
    webkitAudioContext: String(!!(window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext),
    documentHasFocus: String(document.hasFocus()),
    serviceWorkerSupported: String('serviceWorker' in navigator),
    serviceWorkerController: String(!!navigator.serviceWorker?.controller),
    cacheStorage: String(!!window.caches),
  };
}

let nativeMicDiagnostics: NativeMicDiagnostics = {
  stage: 'idle', detail: 'Microphone has not been started in this page session.',
  updatedAt: Date.now(), frames: 0, lastFrameLevel: null, lastFrameAt: null,
  info: null, available: null, error: null,
  probeId: null, elapsedMs: null, nativeTrace: null,
  runtime: collectWebRuntimeDiagnostics(), nativeRuntime: {},
  events: ['module-init @ ' + new Date().toISOString() + ' | ' + NATIVE_MIC_DIAGNOSTIC_BUILD],
};
const nativeMicDiagnosticListeners = new Set<(value: NativeMicDiagnostics) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('error', event => {
    updateNativeMicDiagnostics({ events: [...nativeMicDiagnostics.events, new Date().toISOString() + ' | window.error | ' + event.message].slice(-100) });
  });
  window.addEventListener('unhandledrejection', event => {
    updateNativeMicDiagnostics({ events: [...nativeMicDiagnostics.events, new Date().toISOString() + ' | unhandledrejection | ' + String(event.reason)].slice(-100) });
  });
  document.addEventListener('visibilitychange', () => {
    updateNativeMicDiagnostics({ events: [...nativeMicDiagnostics.events, new Date().toISOString() + ' | visibility | ' + document.visibilityState].slice(-100) });
  });
}

function updateNativeMicDiagnostics(patch: Partial<NativeMicDiagnostics>, notify = true) {
  const now = Date.now();
  const nextStage = patch.stage;
  const nextEvents = nextStage && nextStage !== nativeMicDiagnostics.stage
    ? [...nativeMicDiagnostics.events, new Date(now).toISOString() + ' | ' + nextStage + ' | ' + (patch.detail ?? '')].slice(-100)
    : nativeMicDiagnostics.events;
  nativeMicDiagnostics = { ...nativeMicDiagnostics, ...patch, events: nextEvents, updatedAt: now };
  if (notify) nativeMicDiagnosticListeners.forEach(listener => listener({ ...nativeMicDiagnostics }));
}

export function getNativeMicDiagnostics(): NativeMicDiagnostics {
  return { ...nativeMicDiagnostics };
}

export function subscribeNativeMicDiagnostics(
  listener: (value: NativeMicDiagnostics) => void,
): () => void {
  nativeMicDiagnosticListeners.add(listener);
  listener(getNativeMicDiagnostics());
  return () => nativeMicDiagnosticListeners.delete(listener);
}

const NATIVE_MIC_STOP_STEP_TIMEOUT_MS = 2000;
const NATIVE_MIC_LIFECYCLE_WAIT_TIMEOUT_MS = 10000;

function withNativeMicTimeout<T>(stage: string, operation: Promise<T>, timeoutMs = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Native microphone ${stage} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

function loadPlugin(): KaraokeMicPlugin | null {
  if (plugin) return plugin;

  const loadStarted = performance.now();
  updateNativeMicDiagnostics({ stage: 'loading Capacitor plugin', detail: 'Resolving the native KaraokeMic bridge; diagnostic build=' + NATIVE_MIC_DIAGNOSTIC_BUILD });
  try {
    updateNativeMicDiagnostics({ stage: 'checking Capacitor platform', detail: 'Calling Capacitor.isNativePlatform().' });
    const nativePlatform = Capacitor.isNativePlatform();
    let capacitorPlatform = 'unavailable';
    try { capacitorPlatform = typeof Capacitor.getPlatform === 'function' ? Capacitor.getPlatform() : 'not-exposed'; } catch (platformError) { capacitorPlatform = 'error: ' + String(platformError); }
    updateNativeMicDiagnostics({ stage: 'Capacitor platform checked', detail: 'isNativePlatform=' + nativePlatform + '; getPlatform=' + capacitorPlatform + '; elapsed=' + (performance.now() - loadStarted).toFixed(1) + 'ms' });
    if (!nativePlatform) {
      updateNativeMicDiagnostics({
        stage: 'not a native platform',
        detail: 'Capacitor reports this page is not running in a native app.',
        available: false,
      });
      return null;
    }
    // registerPlugin() returns a Proxy. Capacitor's proxy exposes arbitrary
    // property names as plugin methods, including "then". Returning it from
    // Promise.resolve()/an async function makes Promise resolution treat it as
    // a thenable and dispatch a nonexistent native then() call, which hangs.
    // Keep plugin registration synchronous and never put the proxy itself on
    // a Promise resolution path.
    updateNativeMicDiagnostics({ stage: 'registering plugin proxy', detail: 'Calling registerPlugin<KaraokeMicPlugin>("KaraokeMic").' });
    plugin = registerPlugin<KaraokeMicPlugin>('KaraokeMic');
    updateNativeMicDiagnostics({ stage: 'plugin registered', detail: 'JS proxy registered synchronously in ' + (performance.now() - loadStarted).toFixed(1) + 'ms.' });
    return plugin;
  } catch (error) {
    updateNativeMicDiagnostics({
      stage: 'plugin load failed',
      detail: 'Could not register the native KaraokeMic plugin.',
      available: false,
      error: String(error),
    });
    return null;
  }
}

/**
 * Asks whether this build can capture natively.
 *
 * Returns null on the web, and on an APK predating the plugin. The result is
 * cached in the authoritative diagnostics snapshot and shared with callers.
 */
let nativeProbeSequence = 0;

/** Runs a bounded capability probe and records native entry/completion events. */
export function probeNativeMic(): Promise<NativeMicInfo | null> {
  if (nativeMicDiagnostics.available !== null) return Promise.resolve(nativeMicDiagnostics.info);
  if (probeInFlight) return probeInFlight;

  const probing = (async (): Promise<NativeMicInfo | null> => {
    const startedAt = Date.now();
    const probeId = String(startedAt) + '-' + (++nativeProbeSequence);
    const elapsed = () => Date.now() - startedAt;
    let traceHandle: { remove: () => Promise<void> } | null = null;
    const mark = (stage: string, detail: string, patch: Partial<NativeMicDiagnostics> = {}) => {
      updateNativeMicDiagnostics({ stage, detail, probeId, elapsedMs: elapsed(), ...patch });
    };
    mark('loading Capacitor plugin', 'Resolving the native KaraokeMic bridge; 8-second bound active.', {
      available: null, info: null, error: null, nativeTrace: 'Waiting for Java trace.',
      runtime: collectWebRuntimeDiagnostics(),
    });
    try {
      const p = loadPlugin();
      if (!p) {
        if (nativeMicDiagnostics.stage !== 'plugin load failed') {
          mark('plugin unavailable', 'No native KaraokeMic plugin was registered.', { available: false, info: null });
        }
        return null;
      }
      if (navigator.permissions?.query) {
        try {
          const permission = await navigator.permissions.query({ name: 'microphone' as PermissionName });
          mark('web microphone permission queried', 'WebView Permissions API state=' + permission.state + '.');
          updateNativeMicDiagnostics({ runtime: { ...nativeMicDiagnostics.runtime, webMicPermission: permission.state } });
        } catch (permissionError) {
          mark('web microphone permission query unavailable', String(permissionError));
          updateNativeMicDiagnostics({ runtime: { ...nativeMicDiagnostics.runtime, webMicPermission: 'query failed: ' + String(permissionError) } });
        }
      } else {
        updateNativeMicDiagnostics({ runtime: { ...nativeMicDiagnostics.runtime, webMicPermission: 'Permissions API unavailable' } });
      }
      mark('plugin registered', 'JS plugin proxy created. Registering native trace listener.');
      try {
        traceHandle = await withNativeMicTimeout('native trace listener registration', p.addListener('probeTrace', event => {
          mark('native method ' + event.phase, event.detail || 'Native probe trace received.', {
            nativeTrace: event.phase + '; nativeElapsed=' + event.elapsedMs + 'ms',
          });
        }), 4000);
        mark('trace listener registered', 'Native event listener is ready; dispatching isAvailable().');
      } catch (traceError) {
        mark('trace listener unavailable', 'Could not attach native trace listener; still attempting isAvailable().', {
          nativeTrace: 'listener registration failed: ' + String(traceError),
        });
      }
      mark('dispatching native ping', 'Calling KaraokeMic.ping() to prove this installed APK can dispatch to this exact Java plugin.');
      console.info('[nativeMic] dispatching native ping', { probeId, diagnosticBuild: NATIVE_MIC_DIAGNOSTIC_BUILD, runtime: collectWebRuntimeDiagnostics() });
      const ping = await withNativeMicTimeout('native plugin ping', Promise.resolve().then(() => p.ping()), 4000);
      if (!ping?.pong || ping.plugin !== 'KaraokeMic' || ping.version !== 1) {
        throw new Error('Native KaraokeMic ping returned an unexpected response: ' + JSON.stringify(ping));
      }
      mark('native ping succeeded', 'Java plugin responded: ' + ping.plugin + ' v' + ping.version + '.', {
        nativeTrace: 'ping=ok; plugin=' + ping.plugin + '; version=' + ping.version,
      });
      mark('requesting native runtime diagnostics', 'Ping proved Java dispatch. Collecting Android version, permission, audio service and device inventory.');
      if (typeof p.diagnostics === 'function') {
        try {
          const nativeRuntime = await withNativeMicTimeout('native runtime diagnostics', Promise.resolve().then(() => p.diagnostics!()), 5000);
          updateNativeMicDiagnostics({ nativeRuntime });
          console.info('[nativeMic] native runtime diagnostics', nativeRuntime);
          mark('native runtime diagnostics received', 'Android diagnostic snapshot received (' + Object.keys(nativeRuntime).length + ' fields).');
        } catch (diagnosticError) {
          mark('native runtime diagnostics failed', 'Ping worked, but native diagnostics() failed: ' + String(diagnosticError));
        }
      } else {
        mark('native runtime diagnostics unsupported', 'This APK exposes ping() but not diagnostics(); rebuild the APK with the matching native source.');
      }
      mark('dispatching isAvailable', 'Ping succeeded. Calling the native KaraokeMic.isAvailable() bridge method.');
      console.info('[nativeMic] dispatching isAvailable', { probeId });
      const info = await withNativeMicTimeout('availability bridge response', Promise.resolve().then(() => p.isAvailable()), 8000);
      const availableInfo = info && info.available ? info : null;
      mark(availableInfo ? 'plugin available' : 'plugin reports unavailable',
        availableInfo
          ? 'Permission=' + (info.hasPermission || 'unknown') + '; usable input=' + (info.hasUsableMic ?? 'unknown') + '; inputs=' + (info.inputs || 'not reported') + '.'
          : 'KaraokeMic.isAvailable() returned available=false.',
        { info: availableInfo, available: !!availableInfo, error: null });
      return availableInfo;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      mark('availability probe failed', 'The last completed bridge step is shown above.', { available: false, info: null, error: message });
      console.warn('[nativeMic] availability probe failed', { probeId, elapsedMs: elapsed(), error });
      return null;
    } finally {
      if (traceHandle) {
        try { await withNativeMicTimeout('native trace listener cleanup', traceHandle.remove(), 2000); }
        catch (error) { console.warn('[nativeMic] trace listener cleanup failed', error); }
      }
    }
  })();
  probeInFlight = probing;
  return probing.finally(() => { if (probeInFlight === probing) probeInFlight = null; });
}

/**
 * Starts native capture and calls `onFrame` about 31 times a second.
 *
 * Returns null if native capture is not available. Optional callers may
 * choose a browser capture path; Android's required-native mode must surface
 * that outcome as an error instead of falling back. Throws when a registered
 * native plugin cannot open the microphone.
 */
export function startNativeMic(
  onFrame: (frame: NativeMicFrame) => void,
  onError?: (error: Error) => void,
): Promise<NativeMicInfo | null> {
  if (nativeStartInFlight) {
    console.info('[nativeMic] Joining in-flight native capture startup');
    return nativeStartInFlight;
  }

  const lifecycleGeneration = nativeMicLifecycleGeneration;
  updateNativeMicDiagnostics({ stage: 'starting', detail: 'Native microphone startup requested.', frames: 0, lastFrameLevel: null, lastFrameAt: null, error: null });
  const startup = (async () => {
    // A new capture cannot begin until a previously requested shutdown has
    // completed. This keeps start/stop ordering under this module's control.
    if (nativeStopInFlight) {
      // A shutdown bridge call must never be able to hold a new capture
      // startup forever. stopNativeMicInternal also bounds each native step.
      await withNativeMicTimeout('pending shutdown before startup', nativeStopInFlight, NATIVE_MIC_LIFECYCLE_WAIT_TIMEOUT_MS);
    }
    assertNativeMicStartupCurrent(lifecycleGeneration);
    return startNativeMicOnce(onFrame, lifecycleGeneration, onError);
  })().catch(error => {
    updateNativeMicDiagnostics({ stage: 'startup failed', detail: 'Native microphone startup rejected.', error: String(error) });
    throw error;
  });
  nativeStartInFlight = startup;
  return startup.finally(() => {
    if (nativeStartInFlight === startup) nativeStartInFlight = null;
  });
}

function assertNativeMicStartupCurrent(generation: number): void {
  if (generation !== nativeMicLifecycleGeneration) {
    throw new Error('Native microphone startup cancelled by shutdown');
  }
}

async function startNativeMicOnce(
  onFrame: (frame: NativeMicFrame) => void,
  lifecycleGeneration: number,
  onError?: (error: Error) => void,
): Promise<NativeMicInfo | null> {
  updateNativeMicDiagnostics({ stage: 'probing plugin', detail: 'Checking whether this APK exposes native microphone capture.' });
  console.info('[nativeMic] stage: probe');
  const info = await probeNativeMic();
  assertNativeMicStartupCurrent(lifecycleGeneration);
  if (!info) {
    if (!nativeMicDiagnostics.error) updateNativeMicDiagnostics({ stage: 'native mic unavailable', detail: 'No usable native microphone plugin was reported.' });
    return null;
  }

  const p = loadPlugin();
  assertNativeMicStartupCurrent(lifecycleGeneration);
  if (!p) return null;

  updateNativeMicDiagnostics({ stage: 'stopping previous capture', detail: 'Waiting for any previous native capture to stop.', info });
  console.info('[nativeMic] stage: stop previous capture');
  await withNativeMicTimeout('stop previous capture', stopNativeMicInternal());
  assertNativeMicStartupCurrent(lifecycleGeneration);
  updateNativeMicDiagnostics({ stage: 'previous capture stopped', detail: 'Previous capture stop completed.', info });

  updateNativeMicDiagnostics({ stage: 'registering native trace listener', detail: 'Subscribing to Java-side lifecycle and AudioRecord events.', info });
  try {
    nativeTraceListener = await withNativeMicTimeout('persistent native trace listener registration',
      p.addListener('probeTrace', event => {
        if (event.phase === 'capture-paused') {
          nativeMicWatchdogPaused = true;
          clearNativeMicWatchdog();
          updateNativeMicDiagnostics({ stage: 'capture paused', detail: event.detail || 'Android Activity paused; native capture is intentionally suspended.' });
          return;
        }
        if (event.phase === 'capture-resuming' || event.phase === 'capture-started') {
          nativeMicWatchdogPaused = false;
          updateNativeMicDiagnostics({ stage: 'capture resuming', detail: event.detail || 'Android Activity resumed; waiting for fresh PCM frames.', lastFrameAt: null });
          armNativeMicWatchdog();
          return;
        }
        if (event.phase === 'capture-resume-failed' || event.phase === 'audio-read-failed') {
          const error = new Error(event.detail || 'Native Android microphone capture failed.');
          clearNativeMicWatchdog();
          updateNativeMicDiagnostics({ stage: 'capture failed', detail: error.message, error: error.message });
          onError?.(error);
          return;
        }
        updateNativeMicDiagnostics({
          stage: 'native ' + event.phase,
          detail: event.detail || 'Native lifecycle event received.',
          nativeTrace: event.phase + '; nativeElapsed=' + event.elapsedMs + 'ms',
        });
      }), 4000);
  } catch (traceError) {
    updateNativeMicDiagnostics({ stage: 'native trace listener registration failed', detail: String(traceError), error: String(traceError) });
  }

  updateNativeMicDiagnostics({ stage: 'registering frame listener', detail: 'Registering the native PCM frame event listener.', info });
  console.info('[nativeMic] stage: register frame listener');
  let firstFrameLogged = false;
  listener = await withNativeMicTimeout('frame listener registration', p.addListener('frame', e => {
    if (!firstFrameLogged) {
      firstFrameLogged = true;
      console.info('[nativeMic] first PCM frame received:', { seq: e.seq, sampleRate: e.sampleRate, bytesBase64: e.pcm?.length ?? 0 });
    }
    updateNativeMicDiagnostics({
      stage: 'receiving PCM frames',
      detail: `Native audio frames are arriving (latest sequence ${e.seq}).`,
      frames: nativeMicDiagnostics.frames + 1,
      lastFrameLevel: e.rms,
      lastFrameAt: Date.now(),
      info,
      error: null,
    }, nativeMicDiagnostics.frames === 1 || nativeMicDiagnostics.frames % 8 === 0);
    armNativeMicWatchdog();
    onFrame({
      samples: decodePcmFrame(e.pcm),
      level: e.rms * ANALYSIS_GAIN,
      seq: e.seq,
      sampleRate: e.sampleRate || info.sampleRate,
    });
  }));

  try {
    assertNativeMicStartupCurrent(lifecycleGeneration);
    updateNativeMicDiagnostics({ stage: 'dispatching AudioRecord start', detail: 'Calling native KaraokeMic.start(); waiting for Android AudioRecord.', info });
    console.info('[nativeMic] stage: AudioRecord start');
    const started = await withNativeMicTimeout('AudioRecord start', p.start());
    assertNativeMicStartupCurrent(lifecycleGeneration);
    const merged = { ...info, ...started };
    updateNativeMicDiagnostics(nativeMicDiagnostics.frames > 0 ? {
      stage: 'receiving PCM frames',
      detail: `Native audio frames are arriving (${nativeMicDiagnostics.frames} received so far).`,
      info: merged,
    } : {
      stage: 'AudioRecord started; waiting for PCM',
      detail: 'Native start() resolved. Waiting for the first PCM frame event.',
      info: merged,
    });
    nativeMicWatchdogPaused = false;
    nativeMicStallHandler = onError ?? null;
    armNativeMicWatchdog();
    console.log('[nativeMic] Capture started:', merged);
    return merged;
  } catch (e) {
    console.error('[nativeMic] startup failed:', e);
    // A rejected/timed-out AudioRecord.start() still needs best-effort cleanup,
    // but listener removal and plugin stop are bridge calls too. Never await
    // them without bounds or this catch can keep React's isStarting spinner
    // alive forever after the original startup timeout.
    try {
      await withNativeMicTimeout('failed-start cleanup', stopNativeMicInternal(), 7000);
    } catch (cleanupError) {
      console.warn('[nativeMic] bounded cleanup after failed startup did not finish:', cleanupError);
    }
    throw e;
  }
}

/** Starts the native PA output branch; requires an active native mic capture. */
export async function startNativeLivePA(): Promise<LivePAStatus> {
  const p = loadPlugin();
  if (!p) throw new Error('Native microphone/Live PA is not available in this app build');
  const started = await p.startLivePA();
  // Let AudioTrack establish its media route and the writer consume initial
  // microphone PCM before reading the route/counters. Older APKs may not yet
  // expose getLivePAStatus(), so retain their start response unchanged.
  if (typeof p.getLivePAStatus !== 'function') return started;
  await new Promise(resolve => setTimeout(resolve, 600));
  const status = await p.getLivePAStatus();
  publishLivePAStatus(status);
  clearLivePAStatusPolling();
  livePAStatusInterval = setInterval(() => {
    void p.getLivePAStatus!().then(publishLivePAStatus).catch(() => {
      // Diagnostics polling is best-effort and must never affect audio.
    });
  }, 1000);
  console.info('[nativeMic] Live PA output status', status);
  return status;
}

/** Reads current mixer, processor and AudioTrack underrun counters without changing playback. */
export async function getNativeLivePAStatus(): Promise<LivePAStatus | null> {
  const p = loadPlugin();
  if (!p || typeof p.getLivePAStatus !== 'function') return null;
  const status = await p.getLivePAStatus();
  publishLivePAStatus(status);
  return status;
}

/** Stops PA output only. Microphone capture and scoring continue. */
export async function stopNativeLivePA(): Promise<void> {
  clearLivePAStatusPolling();
  const p = loadPlugin();
  if (!p) return;
  const status = await p.stopLivePA();
  publishLivePAStatus(status);
}

/** Reports whether a Bluetooth media speaker/headset is currently connected. */
export async function isBluetoothSpeakerConnected(): Promise<boolean> {
  const p = loadPlugin();
  if (!p || typeof p.isBluetoothSpeakerConnected !== 'function') return false;
  const status = await p.isBluetoothSpeakerConnected();
  return Boolean(status.connected);
}

/** Sets the independent PA output gain (0..1). */
export async function setNativeLivePAVolume(volume: number): Promise<void> {
  const p = loadPlugin();
  if (!p) throw new Error('Native Live PA is not available in this app build');
  await p.setLivePAVolume({ volume: Math.max(0, Math.min(1, volume)) });
}

/** Stops capture and detaches the listener. Safe to call when not running. */
async function stopNativeMicInternal(): Promise<void> {
  clearLivePAStatusPolling();
  const existing = listener;
  listener = null;
  if (existing) {
    try {
      await withNativeMicTimeout('frame listener removal', Promise.resolve().then(() => existing.remove()), NATIVE_MIC_STOP_STEP_TIMEOUT_MS);
    } catch (error) {
      console.warn('[nativeMic] frame listener removal did not finish:', error);
    }
  }

  if (plugin) {
    // Each Capacitor bridge operation is independently bounded. A Promise.race
    // timeout does not cancel the native call, so continue with the remaining
    // cleanup steps and allow the caller to recover/retry.
    try {
      await withNativeMicTimeout('Live PA shutdown', Promise.resolve().then(() => plugin!.stopLivePA()), NATIVE_MIC_STOP_STEP_TIMEOUT_MS);
    } catch { /* PA not running, unsupported, or bridge did not respond */ }
    try {
      await withNativeMicTimeout('AudioRecord shutdown', Promise.resolve().then(() => plugin!.stop()), NATIVE_MIC_STOP_STEP_TIMEOUT_MS);
    } catch (error) {
      console.warn('[nativeMic] AudioRecord shutdown did not finish:', error);
    }
  }
  const trace = nativeTraceListener;
  nativeTraceListener = null;
  if (trace) {
    try {
      await withNativeMicTimeout('native trace listener removal', Promise.resolve().then(() => trace.remove()), NATIVE_MIC_STOP_STEP_TIMEOUT_MS);
    } catch (error) {
      console.warn('[nativeMic] native trace listener removal did not finish:', error);
    }
  }
}

/**
 * Stops the authoritative native capture session. If startup is in progress,
 * wait for that operation to settle first, then stop what it opened. This
 * prevents a late start() response from leaving capture running after a
 * component has requested shutdown.
 */
export function stopNativeMic(): Promise<void> {
  // Invalidate a startup immediately, before waiting for any bridge promise.
  nativeMicLifecycleGeneration++;
  if (nativeStopInFlight && !nativeStartInFlight) return nativeStopInFlight;

  const pendingStop = nativeStopInFlight;
  const pendingStart = nativeStartInFlight;
  const stopping = (async () => {
    if (pendingStop) {
      try {
        await withNativeMicTimeout('previous shutdown', pendingStop, NATIVE_MIC_LIFECYCLE_WAIT_TIMEOUT_MS);
      } catch (error) {
        console.warn('[nativeMic] previous shutdown did not settle; continuing with forced cleanup:', error);
      }
    }
    if (pendingStart) {
      try {
        await withNativeMicTimeout('in-flight startup before shutdown', pendingStart, NATIVE_MIC_LIFECYCLE_WAIT_TIMEOUT_MS);
      } catch (error) {
        // Startup has its own bounded bridge calls. If it still has not
        // settled, make a best-effort stop rather than preserving a deadlock.
        console.warn('[nativeMic] startup did not settle before shutdown:', error);
      }
    }
    await stopNativeMicInternal();
  })();

  nativeStopInFlight = stopping;
  return stopping.finally(() => {
    if (nativeStopInFlight === stopping) nativeStopInFlight = null;
  });
}

// ─── Frame window ────────────────────────────────────────────────────────────

/**
 * Keeps the most recent samples in one contiguous buffer for detectPitch.
 *
 * The plugin sends 512-sample hops, each exactly once. detectPitch searches
 * lags from sampleRate/1050 up to sampleRate/60 — at 16 kHz that is up to 266
 * samples — and its CMNDF needs comfortably more samples than its longest lag
 * to mean anything. A single 512-sample hop would leave only 246 differences
 * at the longest lag, so low notes would come out noisy. 1024 samples gives
 * every lag at least 758, and still only 64 ms of audio.
 *
 * Writes are O(n) copies of a small buffer rather than a ring with wrapped
 * reads, because detectPitch needs the samples contiguous and in order — a
 * ring would need to be flattened on every read anyway.
 */
export class FrameWindow {
  private readonly buffer: Float32Array;
  private filled = 0;

  constructor(size = 1024) {
    if (size <= 0) throw new Error('FrameWindow size must be positive');
    this.buffer = new Float32Array(size);
  }

  /** Appends a frame, discarding whatever falls off the front. */
  push(frame: Float32Array): void {
    const size = this.buffer.length;

    if (frame.length >= size) {
      // A frame longer than the window: keep only its newest samples.
      this.buffer.set(frame.subarray(frame.length - size));
      this.filled = size;
      return;
    }

    const keep = size - frame.length;
    this.buffer.copyWithin(0, frame.length);   // shift the old samples down
    this.buffer.set(frame, keep);
    this.filled = Math.min(size, this.filled + frame.length);
  }

  /**
   * The window, or null until enough has arrived to analyse.
   *
   * Returning a partly-filled buffer would hand detectPitch a block that is
   * half audio and half zeros, which reads as a signal that drops to silence
   * mid-frame — aperiodic, so it fails the clarity gate and scores nothing.
   */
  latest(): Float32Array | null {
    return this.filled < this.buffer.length ? null : this.buffer;
  }

  get size(): number { return this.buffer.length; }

  reset(): void {
    this.buffer.fill(0);
    this.filled = 0;
  }
}

/** Test seam: forgets the cached capability probe. */
export function __resetNativeMicForTest(): void {
  clearLivePAStatusPolling();
  plugin = null;
  listener = null;
  nativeTraceListener = null;
  probeInFlight = null;
  nativeStartInFlight = null;
  nativeStopInFlight = null;
  nativeMicLifecycleGeneration = 0;
  nativeMicDiagnostics = {
    stage: 'idle', detail: 'Microphone has not been started in this page session.',
    updatedAt: Date.now(), frames: 0, lastFrameLevel: null, lastFrameAt: null,
    info: null, available: null, error: null,
    probeId: null, elapsedMs: null, nativeTrace: null,
    runtime: collectWebRuntimeDiagnostics(), nativeRuntime: {},
    events: ['test-reset @ ' + new Date().toISOString() + ' | ' + NATIVE_MIC_DIAGNOSTIC_BUILD],
  };
}
