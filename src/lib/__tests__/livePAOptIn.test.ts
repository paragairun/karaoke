import { describe, expect, it } from 'vitest';
import { captureLivePAOptIn, isLivePAOptIn } from '../livePAOptIn';

function makeSessionStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe('Live PA opt-in routing persistence', () => {
  it('captures the Android launch query before React Router starts', () => {
    const storage = makeSessionStorage();
    expect(captureLivePAOptIn('?utm_source=android_app&livePA=1', storage)).toBe(true);
    expect(isLivePAOptIn(storage)).toBe(true);
  });

  it('keeps opt-in after Home → Party Stage → Sing navigation removes the query string', () => {
    const storage = makeSessionStorage();
    captureLivePAOptIn('?livePA=1', storage);
    // React Router navigates to /sing/<id>, where the original query is gone.
    expect(captureLivePAOptIn('', storage)).toBe(true);
    expect(isLivePAOptIn(storage)).toBe(true);
  });

  it('leaves ordinary web sessions opted out', () => {
    const storage = makeSessionStorage();
    expect(captureLivePAOptIn('', storage)).toBe(false);
    expect(isLivePAOptIn(storage)).toBe(false);
  });

  it('does not opt in from unrelated query parameters', () => {
    const storage = makeSessionStorage();
    expect(captureLivePAOptIn('?utm_source=android_app', storage)).toBe(false);
    expect(isLivePAOptIn(storage)).toBe(false);
  });
});
