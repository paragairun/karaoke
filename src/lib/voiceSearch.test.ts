import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  isVoiceSearchSupported,
  startVoiceSearch,
  DEFAULT_VOICE_LANG,
} from './voiceSearch';

// ─── Harness ──────────────────────────────────────────────────────────────────

class FakeRecognition {
  static last: FakeRecognition | null = null;
  static throwOnConstruct = false;
  static throwOnStart = false;

  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  started = false;
  aborted = false;
  stopCalled = false;

  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;

  constructor() {
    if (FakeRecognition.throwOnConstruct) throw new Error('nope');
    FakeRecognition.last = this;
  }

  start() {
    if (FakeRecognition.throwOnStart) throw new Error('already started');
    this.started = true;
  }
  stop() { this.stopCalled = true; }
  abort() { this.aborted = true; }

  /** Drives a result through, the way the browser would. */
  emit(chunks: Array<{ text: string; isFinal: boolean }>, resultIndex = 0) {
    const results = chunks.map(c => {
      const r = [{ transcript: c.text }] as unknown as ArrayLike<{ transcript: string }> & { isFinal: boolean };
      (r as { isFinal: boolean }).isFinal = c.isFinal;
      return r;
    });
    this.onresult?.({ resultIndex, results: Object.assign(results, { length: results.length }) });
  }
}

function scopeWith(ctor: unknown, key = 'SpeechRecognition') {
  return { [key]: ctor } as unknown as typeof globalThis;
}

beforeEach(() => {
  FakeRecognition.last = null;
  FakeRecognition.throwOnConstruct = false;
  FakeRecognition.throwOnStart = false;
});

// ─── Capability ───────────────────────────────────────────────────────────────

describe('isVoiceSearchSupported', () => {
  it('is false where the browser has no speech recognition', () => {
    // Firefox, and an Android WebView whose build lacks it. The caller hides
    // the button rather than showing one that does nothing on tap.
    expect(isVoiceSearchSupported({} as typeof globalThis)).toBe(false);
  });

  it('finds the unprefixed constructor', () => {
    expect(isVoiceSearchSupported(scopeWith(FakeRecognition))).toBe(true);
  });

  it('finds the webkit-prefixed one, which is what Chrome and Safari expose', () => {
    expect(isVoiceSearchSupported(scopeWith(FakeRecognition, 'webkitSpeechRecognition'))).toBe(true);
  });
});

// ─── Listening ────────────────────────────────────────────────────────────────

describe('startVoiceSearch', () => {
  const scope = () => scopeWith(FakeRecognition);

  it('returns null, rather than throwing, where recognition is unavailable', () => {
    const stop = startVoiceSearch({ onTranscript: () => {}, scope: {} as typeof globalThis });
    expect(stop).toBeNull();
  });

  it('listens for one short phrase, not continuously', () => {
    // A song name is one phrase. Continuous recognition would hold the
    // microphone open afterwards, and the scoring mic must be the only thing
    // holding it when a song starts.
    startVoiceSearch({ onTranscript: () => {}, scope: scope() });

    expect(FakeRecognition.last!.continuous).toBe(false);
    expect(FakeRecognition.last!.started).toBe(true);
  });

  it('asks for interim results, so the box fills in as you speak', () => {
    startVoiceSearch({ onTranscript: () => {}, scope: scope() });
    expect(FakeRecognition.last!.interimResults).toBe(true);
  });

  it('defaults to Indian English, which returns Roman text', () => {
    // These catalogues title Hindi songs in Roman — "Tum Hi Ho", not
    // "तुम ही हो" — so hi-IN would return a script the index does not match.
    startVoiceSearch({ onTranscript: () => {}, scope: scope() });
    expect(FakeRecognition.last!.lang).toBe(DEFAULT_VOICE_LANG);
    expect(DEFAULT_VOICE_LANG).toBe('en-IN');
  });

  it('honours an explicit language', () => {
    startVoiceSearch({ onTranscript: () => {}, lang: 'hi-IN', scope: scope() });
    expect(FakeRecognition.last!.lang).toBe('hi-IN');
  });

  it('reports interim text, then the final', () => {
    const seen: Array<[string, boolean]> = [];
    startVoiceSearch({ onTranscript: (t, f) => seen.push([t, f]), scope: scope() });

    FakeRecognition.last!.emit([{ text: 'tum hi', isFinal: false }]);
    FakeRecognition.last!.emit([{ text: 'tum hi ho', isFinal: true }]);

    expect(seen).toEqual([['tum hi', false], ['tum hi ho', true]]);
  });

  it('joins the chunks of one event', () => {
    const seen: string[] = [];
    startVoiceSearch({ onTranscript: t => seen.push(t), scope: scope() });

    FakeRecognition.last!.emit([
      { text: 'tum ', isFinal: true },
      { text: 'hi ho', isFinal: true },
    ]);

    expect(seen).toEqual(['tum hi ho']);
  });

  it('reads from resultIndex, so earlier phrases are not repeated', () => {
    const seen: string[] = [];
    startVoiceSearch({ onTranscript: t => seen.push(t), scope: scope() });

    FakeRecognition.last!.emit([
      { text: 'already sent', isFinal: true },
      { text: 'the new part', isFinal: true },
    ], 1);

    expect(seen).toEqual(['the new part']);
  });

  it('ignores an empty transcript', () => {
    const onTranscript = vi.fn();
    startVoiceSearch({ onTranscript, scope: scope() });

    FakeRecognition.last!.emit([{ text: '   ', isFinal: true }]);

    expect(onTranscript).not.toHaveBeenCalled();
  });
});

// ─── Stopping ─────────────────────────────────────────────────────────────────

describe('stopping', () => {
  const scope = () => scopeWith(FakeRecognition);

  it('aborts rather than stops, so a second tap ends it at once', () => {
    // stop() waits to deliver a final result, which is not what someone
    // tapping the button again is asking for.
    const stop = startVoiceSearch({ onTranscript: () => {}, scope: scope() });
    stop!();

    expect(FakeRecognition.last!.aborted).toBe(true);
    expect(FakeRecognition.last!.stopCalled).toBe(false);
  });

  it('is safe to call twice', () => {
    const stop = startVoiceSearch({ onTranscript: () => {}, scope: scope() });
    stop!();
    expect(() => stop!()).not.toThrow();
  });

  it('does nothing once recognition has already ended', () => {
    const stop = startVoiceSearch({ onTranscript: () => {}, scope: scope() });
    FakeRecognition.last!.onend?.();

    stop!();

    expect(FakeRecognition.last!.aborted).toBe(false);
  });

  it('always calls onEnd, so the button cannot stay stuck listening', () => {
    const onEnd = vi.fn();
    startVoiceSearch({ onTranscript: () => {}, onEnd, scope: scope() });

    FakeRecognition.last!.onend?.();

    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

// ─── Errors ───────────────────────────────────────────────────────────────────

describe('errors', () => {
  const scope = () => scopeWith(FakeRecognition);

  it('explains a blocked microphone in words someone can act on', () => {
    const onError = vi.fn();
    startVoiceSearch({ onTranscript: () => {}, onError, scope: scope() });

    FakeRecognition.last!.onerror?.({ error: 'not-allowed' });

    expect(onError).toHaveBeenCalledWith(expect.stringContaining('Microphone access'));
  });

  it('says nothing when the user simply stops', () => {
    // 'aborted' is what stop() produces and 'no-speech' is someone changing
    // their mind. Neither deserves an error message.
    const onError = vi.fn();
    startVoiceSearch({ onTranscript: () => {}, onError, scope: scope() });

    FakeRecognition.last!.onerror?.({ error: 'aborted' });
    FakeRecognition.last!.onerror?.({ error: 'no-speech' });

    expect(onError).not.toHaveBeenCalled();
  });

  it('falls back to a plain message for an unknown code', () => {
    const onError = vi.fn();
    startVoiceSearch({ onTranscript: () => {}, onError, scope: scope() });

    FakeRecognition.last!.onerror?.({ error: 'something-new' });

    expect(onError).toHaveBeenCalledWith(expect.stringContaining('Try typing'));
  });

  it('ends cleanly when start() throws on a double tap', () => {
    const onEnd = vi.fn();
    FakeRecognition.throwOnStart = true;

    const stop = startVoiceSearch({ onTranscript: () => {}, onEnd, scope: scope() });

    expect(stop).toBeNull();
    expect(onEnd).toHaveBeenCalled();
  });

  it('ends cleanly when the constructor throws', () => {
    const onEnd = vi.fn();
    FakeRecognition.throwOnConstruct = true;

    const stop = startVoiceSearch({ onTranscript: () => {}, onEnd, scope: scope() });

    expect(stop).toBeNull();
    expect(onEnd).toHaveBeenCalled();
  });
});
