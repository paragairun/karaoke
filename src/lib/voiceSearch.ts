// =============================================================================
// voiceSearch.ts — saying a song name instead of typing it
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHERE THIS WORKS, AND WHERE IT DOES NOT
// ---------------------------------------
// The Web Speech API is a browser feature, not a web standard everyone
// implements. Chrome and Edge have it (desktop and Android), Safari has it
// from 14.1, Firefox does not. Inside an Android WebView — which is what the
// app is — it is missing or unreliable depending on the device's WebView
// build, because the recognition is a Chrome service rather than part of the
// WebView itself.
//
// So this is capability-gated rather than assumed: isVoiceSearchSupported()
// decides whether a microphone button appears at all. A button that does
// nothing on tap is worse than no button. The app can get this properly later
// through a native speech plugin, behind the same interface.
//
// WHY en-IN BY DEFAULT
// --------------------
// Song titles in the JioSaavn and Gaana catalogues are overwhelmingly Roman,
// including Hindi songs: "Tum Hi Ho", not "तुम ही हो". Recognising as hi-IN
// returns Devanagari, which then has to match a Roman index. Indian English
// returns Roman text and handles the accent, which is what the search
// actually wants. Overridable per call for anyone who needs otherwise.
//
// THE MICROPHONE
// --------------
// Recognition opens the microphone. That is harmless on the search screen,
// where nothing is playing — but it must be stopped before anything that
// opens the mic for scoring, which is why start() returns a stop function and
// the caller is expected to call it on unmount. Two things holding the
// microphone at once is how a device ends up capturing from one and routing
// to another.
// =============================================================================

/** The slice of SpeechRecognition this file uses. */
interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

interface SpeechResultEventLike {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

type RecognitionConstructor = new () => RecognitionLike;

/** Indian English: Roman output, which is how these catalogues title songs. */
export const DEFAULT_VOICE_LANG = 'en-IN';

function constructorFor(scope: typeof globalThis = globalThis): RecognitionConstructor | null {
  const w = scope as unknown as {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  };
  // webkit-prefixed is still the only spelling in Chrome and Safari.
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Whether a microphone button is worth showing. */
export function isVoiceSearchSupported(scope: typeof globalThis = globalThis): boolean {
  return constructorFor(scope) !== null;
}

export interface VoiceSearchHandlers {
  /**
   * Called as words are recognised. `isFinal` marks the point at which the
   * engine has committed — the moment to run the search.
   *
   * Interim results arrive too, so the input can fill in as someone speaks
   * rather than staying empty until they stop.
   */
  onTranscript: (text: string, isFinal: boolean) => void;
  /** Called with a short, human reason. Not called when the user simply stops. */
  onError?: (reason: string) => void;
  /** Called when recognition has finished, for any reason. Always called. */
  onEnd?: () => void;
  lang?: string;
  scope?: typeof globalThis;
}

/**
 * Human wording for the error codes the spec defines.
 *
 * 'aborted' and 'no-speech' are deliberately absent: the first is what stop()
 * produces, and the second is someone changing their mind. Neither is worth
 * an error message.
 */
const ERROR_TEXT: Record<string, string> = {
  'not-allowed': 'Microphone access was blocked. Allow it in your browser settings to search by voice.',
  'service-not-allowed': 'Your browser would not start speech recognition.',
  'audio-capture': 'No microphone was found.',
  'network': 'Speech recognition needs a connection, and the network did not respond.',
  'language-not-supported': 'That language is not available for speech recognition here.',
};

const SILENT_ERRORS = new Set(['aborted', 'no-speech']);

/**
 * Starts listening. Returns a function that stops it.
 *
 * Returns null when the browser has no speech recognition, so a caller that
 * skipped the capability check still cannot crash.
 */
export function startVoiceSearch(handlers: VoiceSearchHandlers): (() => void) | null {
  const Ctor = constructorFor(handlers.scope ?? globalThis);
  if (!Ctor) return null;

  let recognition: RecognitionLike;
  try {
    recognition = new Ctor();
  } catch (e) {
    handlers.onError?.('Speech recognition could not be started.');
    handlers.onEnd?.();
    return null;
  }

  recognition.lang = handlers.lang ?? DEFAULT_VOICE_LANG;
  // A song name is one short phrase: stop at the end of it rather than
  // listening on and holding the microphone open.
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let stopped = false;

  recognition.onresult = event => {
    // Only the results from this event onward are new; earlier indices have
    // already been reported.
    let text = '';
    let isFinal = false;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      text += result[0]?.transcript ?? '';
      if (result.isFinal) isFinal = true;
    }
    const trimmed = text.trim();
    if (trimmed) handlers.onTranscript(trimmed, isFinal);
  };

  recognition.onerror = event => {
    const code = event?.error ?? '';
    if (!SILENT_ERRORS.has(code)) {
      handlers.onError?.(ERROR_TEXT[code] ?? 'Speech recognition failed. Try typing instead.');
    }
  };

  recognition.onend = () => {
    stopped = true;
    handlers.onEnd?.();
  };

  try {
    recognition.start();
  } catch (e) {
    // start() throws if recognition is already running, which a double tap
    // can cause.
    handlers.onError?.('Speech recognition is already listening.');
    handlers.onEnd?.();
    return null;
  }

  return () => {
    if (stopped) return;
    stopped = true;
    // abort(), not stop(): stop() waits to deliver a final result, which is
    // not what someone tapping the button again is asking for.
    try { recognition.abort(); } catch { /* already gone */ }
  };
}
