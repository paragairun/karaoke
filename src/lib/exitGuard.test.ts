import { describe, it, expect } from 'vitest';
import { decideBack, isExpired, isRootRoute, EXIT_WINDOW_MS } from './exitGuard';

const ctx = (over: Partial<Parameters<typeof decideBack>[0]> = {}) => ({
  atRoot: true,
  armedAt: null as number | null,
  now: 10_000,
  isApp: true,
  ...over,
});

describe('decideBack', () => {
  it('never closes the app on a single press', () => {
    // The whole point: one press on the home screen used to end the session,
    // mid-party, with nothing asked and nothing saved.
    expect(decideBack(ctx())).toBe('block-and-arm');
  });

  it('lets a second press through within the window', () => {
    // An app nobody can leave through the button they expect to leave with is
    // one people force-stop instead.
    expect(decideBack(ctx({ armedAt: 9_500 }))).toBe('allow');
  });

  it('allows at exactly the edge of the window', () => {
    expect(decideBack(ctx({ armedAt: 10_000 - EXIT_WINDOW_MS }))).toBe('allow');
  });

  it('treats a press after the window as a fresh first press', () => {
    // Somebody who pressed back a minute ago did not mean to leave now.
    expect(decideBack(ctx({ armedAt: 10_000 - EXIT_WINDOW_MS - 1 }))).toBe('block-and-arm');
  });

  it('stays out of the way anywhere but the root', () => {
    // A guard that acted on every popstate would break back navigation
    // across the whole app — a worse bug than the one it fixes.
    expect(decideBack(ctx({ atRoot: false }))).toBe('ignore');
    expect(decideBack(ctx({ atRoot: false, armedAt: 9_999 }))).toBe('ignore');
  });

  it('stays out of the way in a browser', () => {
    // On the web, back belongs to the browser. Intercepting it would trap
    // people on the page they arrived at from a link.
    expect(decideBack(ctx({ isApp: false }))).toBe('ignore');
    expect(decideBack(ctx({ isApp: false, armedAt: 9_999 }))).toBe('ignore');
  });
});

describe('isExpired', () => {
  it('is false when never armed', () => {
    expect(isExpired(null, 10_000)).toBe(false);
  });

  it('is false inside the window and true past it', () => {
    expect(isExpired(10_000 - EXIT_WINDOW_MS, 10_000)).toBe(false);
    expect(isExpired(10_000 - EXIT_WINDOW_MS - 1, 10_000)).toBe(true);
  });
});

describe('isRootRoute', () => {
  it('is only the home screen', () => {
    expect(isRootRoute('/')).toBe(true);
    expect(isRootRoute('')).toBe(true);
  });

  it('is not any screen reached from somewhere', () => {
    // These all have a real destination behind them, so back should just work.
    for (const path of ['/profile', '/sing/abc', '/party/host', '/leaderboard', '/history']) {
      expect(isRootRoute(path), path).toBe(false);
    }
  });
});
