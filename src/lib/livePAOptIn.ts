/**
 * Live PA is opted into by the Android app's initial server.url query string.
 * React Router navigation replaces that URL, so capture the opt-in before
 * routing starts and retain it for this WebView session.
 */
const LIVE_PA_OPT_IN_KEY = 'karaoke-live-pa-opt-in';

type SessionStore = Pick<Storage, 'getItem' | 'setItem'>;

export function captureLivePAOptIn(search: string, storage: SessionStore): boolean {
  const requested = new URLSearchParams(search).has('livePA');
  if (requested) storage.setItem(LIVE_PA_OPT_IN_KEY, '1');
  return requested || storage.getItem(LIVE_PA_OPT_IN_KEY) === '1';
}

export function isLivePAOptIn(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    const session = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined);
    return session?.getItem(LIVE_PA_OPT_IN_KEY) === '1';
  } catch {
    return false;
  }
}

/** Safe to call at app bootstrap; storage may be unavailable in restricted contexts. */
export function captureInitialLivePAOptIn(): void {
  if (typeof window === 'undefined') return;
  try {
    captureLivePAOptIn(window.location.search, window.sessionStorage);
  } catch {
    // Live PA remains opt-out if session storage is unavailable.
  }
}
