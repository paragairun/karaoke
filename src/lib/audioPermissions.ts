/**
 * Unified audio permissions and iOS Safari audio session management.
 *
 * BUGS FIXED vs original:
 *
 * 1. latencyHint: 'playback' → 'interactive'
 *    'playback' optimises for large buffer/low CPU (music streaming).
 *    For real-time mic analysis you need 'interactive' which gives the
 *    smallest possible buffer and lowest latency. 'playback' was adding
 *    100–400ms of unnecessary latency to every analyser read.
 *
 * 2. AudioContext.close() was called without await.
 *    close() returns a Promise. Ignoring it means the context may not be
 *    fully torn down before a new one is created, leaking audio nodes
 *    and causing "AudioContext was already closed" errors on the next mount.
 *
 * 3. iOS resume() retry loop added.
 *    Known Safari bug: audioContext.resume() resolves but state stays
 *    'suspended'. The fix is to poll state after resume() and retry up
 *    to 3 times with a short delay before giving up.
 *
 * 4. OverconstrainedError fallback added.
 *    If the browser rejects our constraints (rare on some Android devices),
 *    we retry with audio: true (bare minimum) rather than throwing.
 *
 * 5. formatMicrophoneError covers all 7 getUserMedia error types.
 *    NotReadableError (mic in use by another app), SecurityError
 *    (non-HTTPS), AbortError, and OverconstrainedError all previously
 *    fell through to the generic "Microphone access denied" message.
 *
 * 6. Singleton AudioContext per caller via module-level ref.
 *    Multiple hooks (useVocalsComparison, useVocalAnalysis) were each
 *    creating their own AudioContext. On iOS, >1 active AudioContext
 *    causes audio routing failures and mic dropouts. We now reuse a
 *    single shared context and resume it if suspended rather than
 *    creating a new one.
 *
 * 7. Permissions API pre-check added.
 *    On browsers that support navigator.permissions.query, we check
 *    mic permission state before calling getUserMedia. This avoids
 *    re-triggering the permission prompt on iOS Safari when permission
 *    was already granted in a previous session.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

type AudioSessionType = 'auto' | 'playback' | 'play-and-record';

// ─── Singleton AudioContext ───────────────────────────────────────────────────
// Shared across all hooks. iOS Safari crashes or misbehaves with >1 active
// AudioContext. All callers get the same instance; it is only closed via
// cleanupAudio when the last caller is done.

let sharedAudioContext: AudioContext | null = null;
let sharedAudioContextRefCount = 0;

// ─── Singleton mic stream cache ───────────────────────────────────────────────
// Allows Sing.tsx to call warmMicPermission() before audio.play() so that
// getUserMedia runs before audio starts (Android call-routing fix). The cached
// stream is returned by requestMicrophone() on its next call, avoiding a
// redundant getUserMedia round-trip from the hook's startAnalysis().
// The cache is cleared when any track in the stream ends (mic released).

let cachedMicStream: MediaStream | null = null;

// The most recently opened mic, kept for diagnostics and for releasing the
// mic on a mode change. Separate from cachedMicStream because that one is
// CONSUMED (set to null) the moment startAnalysis takes ownership — so by the
// time anything wants to ask what mic is running, the cache is already empty.
let liveMicStream: MediaStream | null = null;

function clearMicCache() { cachedMicStream = null; }

export function warmMicPermission(): Promise<void> {
  // Already have a live stream — nothing to do.
  if (cachedMicStream && cachedMicStream.active) return Promise.resolve();
  // Fire requestMicrophone and cache the result; errors are non-fatal here
  // (they'll surface again when startAnalysis calls requestMicrophone).
  return requestMicrophone().then(stream => {
    cachedMicStream = stream;
    stream.getAudioTracks().forEach(t => { t.addEventListener('ended', clearMicCache); });
  }).catch(() => { /* permission denied or device error — startAnalysis will handle it */ });
}

// ─── Bluetooth speaker mode ───────────────────────────────────────────────────
// Android treats input and output as ONE "communication device" whenever an
// app captures audio in communication mode. A2DP — the stereo Bluetooth
// profile music plays over — carries no microphone channel, so it cannot be
// that device. The moment the page captures the mic in communication mode,
// Android drops A2DP and the backing track comes out of the phone's own
// speaker with the Bluetooth speaker sitting there silent.
//
// What puts Chrome in that mode is the VOICE_COMMUNICATION capture source,
// which is how Android engages its echo canceller and noise suppressor. So
// asking for echoCancellation/noiseSuppression is, on Android, also asking to
// lose the Bluetooth speaker.
//
// Both cannot be had at once; it is a platform constraint, not a setting we
// can out-clever. So it is the singer's choice, and the cost of each side is
// stated where the choice is made:
//
//   off (default)  AEC on. Scoring is protected from the backing track
//                  bleeding into the mic. Music plays from the phone.
//   on             AEC off. Music plays through the Bluetooth speaker. The
//                  mic now hears the room, so sing close to the phone.
//
// iOS is NOT covered by this. Safari needs the play-and-record audio session
// to open a mic at all, and that session forces Bluetooth to the HFP call
// profile. There is no web API to keep A2DP while recording on iOS.

const BT_SPEAKER_KEY = 'kp_bt_speaker';

export function isBluetoothSpeakerMode(): boolean {
  try { return localStorage.getItem(BT_SPEAKER_KEY) === '1'; } catch { return false; }
}

/**
 * Stores the choice and drops the cached mic stream, because constraints are
 * fixed at getUserMedia time — a live stream keeps whatever mode it was opened
 * in. The next acquisition picks up the new setting.
 */
export function setBluetoothSpeakerMode(on: boolean): void {
  try { localStorage.setItem(BT_SPEAKER_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  releaseMicStream();
}

/** Stops and forgets the shared mic stream so the next request re-opens it. */
export function releaseMicStream(): void {
  // Both: the warm cache may already have been consumed by startAnalysis, in
  // which case the only handle on the running mic is liveMicStream.
  for (const s of [cachedMicStream, liveMicStream]) {
    s?.getTracks().forEach(t => { try { t.stop(); } catch { /* already gone */ } });
  }
  cachedMicStream = null;
  liveMicStream = null;
}

// ─── iOS Audio Session ────────────────────────────────────────────────────────

export function setAudioSessionType(type: AudioSessionType): void {
  if ('audioSession' in navigator && (navigator as any).audioSession) {
    try {
      (navigator as any).audioSession.type = type;
      console.log(`[audio] audioSession.type = ${type}`);
    } catch (e) {
      console.log(`[audio] Could not set audioSession.type to ${type}:`, e);
    }
  }
}

// ─── Routing diagnostics ──────────────────────────────────────────────────────
// Which microphone the browser actually chose, and which constraints actually
// took effect, decide whether Bluetooth survives — and neither is visible from
// the outside. Chrome picks a default input on its own, and if it picks the
// Bluetooth device's own mic, the headset leaves A2DP for the HFP call profile
// and the music lands on the phone speaker no matter what else is set.
// Surfaced through ?debugAudio=1 so a routing problem can be read off the
// screen instead of guessed at.

export interface AudioRoutingInfo {
  btSpeakerMode: boolean;
  /** Label of the mic the browser actually opened. */
  trackLabel: string | null;
  /** Constraints as APPLIED, which can differ from what was asked for. */
  applied: { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean } | null;
  inputs: string[];
  outputs: string[];
  /** True when the opened mic looks like a Bluetooth device rather than the phone's own. */
  micLooksBluetooth: boolean;
}

const BT_LABEL = /bluetooth|airpod|buds|headset|hands-?free|hfp|\bbt\b/i;

export async function getAudioRoutingInfo(): Promise<AudioRoutingInfo> {
  const track = (liveMicStream ?? cachedMicStream)?.getAudioTracks?.()[0] ?? null;
  const label = track?.label ?? null;

  let inputs: string[] = [];
  let outputs: string[] = [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    inputs = devices.filter(d => d.kind === 'audioinput').map(d => d.label || `(${d.deviceId.slice(0, 8)})`);
    outputs = devices.filter(d => d.kind === 'audiooutput').map(d => d.label || `(${d.deviceId.slice(0, 8)})`);
  } catch { /* enumeration blocked — leave the lists empty */ }

  let applied: AudioRoutingInfo['applied'] = null;
  try {
    const st = track?.getSettings?.();
    if (st) applied = {
      echoCancellation: st.echoCancellation,
      noiseSuppression: st.noiseSuppression,
      autoGainControl: st.autoGainControl,
    };
  } catch { /* not all engines implement getSettings */ }

  return {
    btSpeakerMode: isBluetoothSpeakerMode(),
    trackLabel: label,
    applied,
    inputs,
    outputs,
    micLooksBluetooth: !!label && BT_LABEL.test(label),
  };
}

/**
 * Swaps a Bluetooth microphone for the phone's own, so the Bluetooth link can
 * stay on A2DP and keep playing music.
 *
 * Returns the original stream unchanged when the opened mic is already a
 * built-in one, when no alternative can be identified, or when the swap fails
 * — never throws, because losing the mic entirely is worse than the routing
 * problem it is trying to solve.
 */
async function preferBuiltInMic(stream: MediaStream): Promise<MediaStream> {
  try {
    const current = stream.getAudioTracks()[0];
    const label = current?.label ?? '';
    if (!label || !BT_LABEL.test(label)) return stream;   // already on a local mic

    const devices = await navigator.mediaDevices.enumerateDevices();
    const builtIn = devices.find(
      d => d.kind === 'audioinput' && d.label && !BT_LABEL.test(d.label) && d.deviceId !== 'communications',
    );
    if (!builtIn) {
      console.warn('[audio] Bluetooth mic in use and no built-in mic found; music may stay on the phone');
      return stream;
    }

    console.log(`[audio] Switching mic off Bluetooth: "${label}" -> "${builtIn.label}" (keeps A2DP)`);
    const replacement = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: builtIn.deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    stream.getTracks().forEach(t => { try { t.stop(); } catch { /* already stopped */ } });
    return replacement;
  } catch (e) {
    console.warn('[audio] Could not switch off the Bluetooth mic, keeping the original:', e);
    return stream;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function getAudioContextClass(): typeof AudioContext | null {
  return window.AudioContext || (window as any).webkitAudioContext || null;
}

function isIOS(): boolean {
  const ua = navigator.userAgent || '';
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator as any).maxTouchPoints > 1)
  );
}

function getErrorName(err: unknown): string {
  if (err instanceof Error) return err.name || err.constructor?.name || '';
  if (typeof err === 'object' && err !== null && 'name' in err) return String((err as any).name);
  return '';
}

// ─── AudioContext ──────────────────────────────────────────────────────────────

/**
 * Returns the shared AudioContext, creating it if necessary.
 * If the context is suspended, resumes it (with iOS retry logic).
 *
 * FIX 1: latencyHint changed from 'playback' to 'interactive'.
 * FIX 3: iOS resume() retry loop — polls state up to 3× after resume().
 * FIX 6: Singleton — all callers share one context; refcount tracks usage.
 */
export async function createAudioContext(): Promise<AudioContext> {
  const AudioContextClass = getAudioContextClass();
  if (!AudioContextClass) {
    throw new Error('AudioContext not supported on this browser');
  }

  // Reuse existing context if it's still open
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    sharedAudioContextRefCount++;
    if (sharedAudioContext.state === 'suspended') {
      await resumeAudioContext(sharedAudioContext);
    }
    console.log(
      `[audio] Reusing shared AudioContext (refCount=${sharedAudioContextRefCount}, state=${sharedAudioContext.state})`
    );
    return sharedAudioContext;
  }

  // Create new context
  // FIX 1: 'interactive' gives smallest buffer → lowest latency for real-time analysis.
  // 'playback' (original) was optimised for streaming, adding 100–400ms of unnecessary
  // analyser latency that made pitch detection feel sluggish.
  sharedAudioContext = new AudioContextClass({ latencyHint: 'interactive' });
  sharedAudioContextRefCount = 1;

  if (sharedAudioContext.state === 'suspended') {
    await resumeAudioContext(sharedAudioContext);
  }

  console.log(
    `[audio] Created AudioContext (state=${sharedAudioContext.state}, ` +
    `sampleRate=${sharedAudioContext.sampleRate}, ` +
    `baseLatency=${(sharedAudioContext as any).baseLatency?.toFixed(4) ?? 'n/a'}s)`
  );

  return sharedAudioContext;
}

/**
 * Resume an AudioContext with iOS retry logic.
 * FIX 3: iOS Safari bug — resume() resolves but state stays 'suspended'.
 * We poll the state after each resume() call and retry up to 3 times.
 */
async function resumeAudioContext(ctx: AudioContext, maxRetries = 3): Promise<void> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await ctx.resume();
    } catch (e) {
      console.warn(`[audio] resume() threw on attempt ${attempt}:`, e);
    }

    if (ctx.state === 'running') {
      console.log(`[audio] AudioContext running after ${attempt} attempt(s)`);
      return;
    }

    if (attempt < maxRetries) {
      // Brief delay before retry — gives Safari time to process the resume
      await new Promise(r => setTimeout(r, 150 * attempt));
    }
  }

  // Non-fatal: log warning but don't throw.
  // The analyser may still work even in 'suspended' on some browsers.
  console.warn(
    `[audio] AudioContext still '${ctx.state}' after ${maxRetries} resume attempts. ` +
    'Analysis may not work until user interaction.'
  );
}

// ─── Microphone ───────────────────────────────────────────────────────────────

/**
 * Check microphone permission state without triggering a prompt.
 * FIX 7: Avoids re-triggering the iOS permission dialog when permission
 * was already granted in a previous session.
 * Returns 'granted' | 'denied' | 'prompt' | 'unknown'.
 */
async function checkMicPermission(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  try {
    if (navigator.permissions?.query) {
      const result = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      return result.state as 'granted' | 'denied' | 'prompt';
    }
  } catch {
    // permissions API not available (iOS Safari <16, Firefox in some contexts)
  }
  return 'unknown';
}

/**
 * Request microphone access with iOS Safari and Windows optimisations.
 *
 * FIX 4: OverconstrainedError fallback — if constraints are rejected,
 *        retry with bare audio:true.
 * FIX 5: Permissions pre-check — avoids redundant permission prompts.
 *
 * Constraint strategy:
 * - iOS: use processed constraints (AEC/NS/AGC on). iOS hardware DSP is
 *   reliable; disabling these causes echo/noise problems on iPhone.
 * - Desktop: disable AEC/NS/AGC for raw signal. Windows laptop mic drivers
 *   with heavy DSP processing can produce near-silent WebAudio analysers
 *   when these are enabled.
 */
export async function requestMicrophone(): Promise<MediaStream> {
  // Return cached stream if warmMicPermission() already acquired one.
  // This lets Sing.tsx pre-warm the mic before audio.play() without causing
  // a redundant getUserMedia call when startAnalysis() calls us right after.
  if (cachedMicStream && cachedMicStream.active) {
    console.log('[audio] requestMicrophone — returning cached warm stream');
    const stream = cachedMicStream;
    cachedMicStream = null; // consume once — startAnalysis owns it now
    liveMicStream = stream;
    return stream;
  }

  // Pre-check: if already denied, fail fast with a clear message
  const permState = await checkMicPermission();
  if (permState === 'denied') {
    throw new Error(
      'NotAllowedError: Microphone permission was previously denied. ' +
      'Please reset it in your browser settings.'
    );
  }

  const ios = isIOS();

  // Step 1: reset audio session before acquiring mic (iOS routing dance)
  setAudioSessionType('auto');

  // Echo cancellation is enabled on ALL platforms.
  //
  // Why we changed from non-iOS=false to non-iOS=true:
  // The app plays reference vocals through speakers while recording the mic.
  // Without AEC, the mic picks up the speaker output, making the scoring
  // engine see the reference vocals as "user singing" — scores rise when
  // silent and fall when actually singing (inverted scores).
  //
  // AEC is a secondary safety net. The primary fix is that the hook's
  // internal reference element is routed only into an analyser (never to
  // the speakers) and is never played before that capture. Enabling AEC here
  // provides defence-in-depth for devices where speaker bleed still occurs
  // (e.g. phone propped next to laptop speaker, external speaker rigs).
  //
  // Note: disabling AEC was originally done to improve pitch detection
  // accuracy on Windows laptop mics with heavy DSP. That is a real concern,
  // but speaker bleed causing inverted scores is a worse problem. AEC is
  // the right tradeoff for a karaoke app.
  // autoGainControl is OFF: during silence the browser's AGC turns the gain
  // UP, lifting room noise into the range the scorer treats as a voice
  // (reproduced: auto-gain-level room noise was detected as singing). The
  // scorer boosts the mic x10 for analysis itself and compares against the
  // room's own noise floor, so it doesn't need AGC's level-chasing.
  // Bluetooth speaker mode drops echoCancellation and noiseSuppression, which
  // is what keeps Android out of communication mode and lets A2DP survive the
  // mic being opened. See the note above setBluetoothSpeakerMode.
  const btSpeaker = isBluetoothSpeakerMode();
  const preferredConstraints: MediaStreamConstraints = {
    audio: btSpeaker
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : { echoCancellation: true, noiseSuppression: true, autoGainControl: false }
  };
  if (btSpeaker) console.log('[audio] Bluetooth speaker mode: AEC/NS off to keep A2DP');

  let stream: MediaStream;

  try {
    stream = await navigator.mediaDevices.getUserMedia(preferredConstraints);
  } catch (err) {
    const name = getErrorName(err);

    // FIX 4: OverconstrainedError — our specific constraints can't be satisfied.
    // Retry with bare audio:true which lets the browser pick whatever works.
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      console.warn('[audio] Constraints not satisfiable, retrying with audio:true');
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (fallbackErr) {
        throw fallbackErr; // re-throw the fallback error for formatMicrophoneError
      }
    } else {
      throw err;
    }
  }

  // Step 1b: in Bluetooth speaker mode, make sure we did not open the
  // Bluetooth device's OWN microphone.
  //
  // Chrome chooses a default input by itself, and a Bluetooth speaker or
  // earbuds that can take calls advertise a mic. Opening it drags the whole
  // device from A2DP down to the HFP call profile — and A2DP is the only
  // profile that carries stereo music, so the track lands on the phone's
  // speaker and the Bluetooth device goes quiet. No constraint prevents this,
  // because the problem is WHICH device was opened, not how.
  //
  // Labels are blank until permission has been granted, which is why this runs
  // after the first capture rather than before it. One retry only: if no
  // built-in mic can be identified, the original stream is kept — a working
  // mic on the wrong route beats no mic at all.
  if (btSpeaker) {
    stream = await preferBuiltInMic(stream);
  }

  liveMicStream = stream;

  // Step 2: kick to play-and-record AFTER acquiring stream (iOS routing)
  setAudioSessionType('play-and-record');

  // Log track details for debugging
  try {
    const track = stream.getAudioTracks()[0];
    console.log('[audio] Mic acquired:', {
      label: track?.label,
      settings: track?.getSettings?.(),
    });
  } catch { /* ignore */ }

  return stream;
}

/**
 * Convenience: get mic stream + shared AudioContext together.
 */
export async function initializeMicrophoneWithContext(): Promise<{
  stream: MediaStream;
  audioContext: AudioContext;
}> {
  const stream = await requestMicrophone();
  const audioContext = await createAudioContext();
  return { stream, audioContext };
}

// ─── Cleanup ──────────────────────────────────────────────────────────────────

/**
 * Stop a MediaStream and release the shared AudioContext when no longer needed.
 *
 * FIX 2: AudioContext.close() is now awaited.
 * FIX 6: Ref-counted — only closes the shared context when refCount reaches 0.
 *
 * Pass stream=null if you only want to decrement the AudioContext refcount.
 */
export async function cleanupAudio(
  stream: MediaStream | null,
  audioContext: AudioContext | null,
): Promise<void> {
  // Stop all mic tracks
  if (stream) {
    stream.getTracks().forEach(track => {
      track.stop();
      console.log('[audio] Mic track stopped:', track.label);
    });
  }

  // Decrement refcount; only close when nobody is using the context
  if (audioContext) {
    sharedAudioContextRefCount = Math.max(0, sharedAudioContextRefCount - 1);

    if (sharedAudioContextRefCount === 0) {
      if (audioContext.state !== 'closed') {
        try {
          await audioContext.close(); // FIX 2: awaited
          console.log('[audio] Shared AudioContext closed');
        } catch (e) {
          console.warn('[audio] Error closing AudioContext:', e);
        }
      }
      sharedAudioContext = null;
    } else {
      console.log(`[audio] AudioContext refCount=${sharedAudioContextRefCount}, keeping open`);
    }
  }

  // Reset iOS audio session when fully done
  if (sharedAudioContextRefCount === 0) {
    setAudioSessionType('auto');
  }
}

// ─── Error Formatting ─────────────────────────────────────────────────────────

/**
 * FIX 5: All 7 getUserMedia error types now have specific messages.
 * Original only handled NotAllowedError and NotFoundError; everything
 * else (NotReadableError, SecurityError, AbortError, OverconstrainedError,
 * TypeError) fell through to a generic "Microphone access denied".
 */
export function formatMicrophoneError(error: unknown): string {
  const name = getErrorName(error);
  const message = error instanceof Error ? error.message : String(error);

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' ||
      message.includes('not allowed') || message.includes('Permission denied')) {
    return 'Microphone access blocked. Please allow microphone access in your browser settings and reload.';
  }

  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone found on this device. Please connect a microphone and try again.';
  }

  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is in use by another app. Please close other apps using the microphone and try again.';
  }

  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return 'Your microphone does not support the required settings. Trying with default settings…';
  }

  if (name === 'SecurityError') {
    return 'Microphone access requires a secure (HTTPS) connection.';
  }

  if (name === 'AbortError') {
    return 'Microphone access was interrupted. Please try again.';
  }

  if (name === 'TypeError') {
    return 'Microphone configuration error. Please reload and try again.';
  }

  // Catch-all
  return `Could not access microphone: ${message || 'Unknown error'}. Please check your browser settings.`;
}
