// =============================================================================
// exitGuard.ts — one back press should never close the app
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// THE PROBLEM
// -----------
// In the Android app the hardware back button is the WebView's history back.
// On an inner screen that is correct and wanted. On the home screen there is
// nothing left to go back to, so Android finishes the activity and the app
// disappears — mid-party, mid-queue, whatever was happening.
//
// HOW THIS STOPS IT WITHOUT A NATIVE PLUGIN
// -----------------------------------------
// @capacitor/app would give a proper backButton listener, but adding it means
// a new dependency and a rebuilt APK, and the plugins already written are
// still waiting for one. The WebView's own history is enough: Android only
// finishes the activity when the WebView reports it cannot go back, so
// keeping one spare history entry under the home screen means back always has
// somewhere to go, and the app stays open.
//
// WHAT A SECOND PRESS DOES
// ------------------------
// Blocking back forever is its own bug: an app nobody can leave through the
// button they expect to leave with is one people force-stop. So the guard
// arms on the first press — "Press back again to exit" — and stops replacing
// the spare entry if a second press follows quickly. From there the WebView
// runs out of history and Android closes the app as it normally would.
//
// This file is the decision only: no history, no DOM, no timers. The hook
// around it does that, and the rules below are what can actually be wrong.
// =============================================================================

/** How long the "press again" window stays open. */
export const EXIT_WINDOW_MS = 2000;

export type BackDecision =
  /** Stay open, and tell them pressing again will leave. */
  | 'block-and-arm'
  /** Stay open; they have already been told. */
  | 'block'
  /** Let the press through — the app may close. */
  | 'allow'
  /** Not ours to handle: ordinary in-app navigation. */
  | 'ignore';

export interface BackContext {
  /** Whether the app is at a screen with nothing behind it. */
  atRoot: boolean;
  /** When the guard was armed, or null if it is not. */
  armedAt: number | null;
  /** Monotonic now. */
  now: number;
  /** False in a browser, where back belongs to the browser. */
  isApp: boolean;
}

/**
 * What to do about a back press.
 *
 * The 'ignore' case matters as much as the rest: a guard that acted on every
 * popstate would break normal back navigation everywhere in the app, which is
 * a far worse bug than the one it is fixing.
 */
export function decideBack({ atRoot, armedAt, now, isApp }: BackContext): BackDecision {
  // On the web, back is the browser's. Intercepting it would trap people on
  // the page they arrived from a link on.
  if (!isApp) return 'ignore';

  // Anywhere but the root, back means "go back one screen" and the router
  // should handle it untouched.
  if (!atRoot) return 'ignore';

  if (armedAt !== null && now - armedAt <= EXIT_WINDOW_MS) return 'allow';

  // Either the first press, or one after the window closed — which is a fresh
  // first press, not a confirmation. Someone who pressed back a minute ago
  // did not mean to leave now.
  return armedAt === null || now - armedAt > EXIT_WINDOW_MS ? 'block-and-arm' : 'block';
}

/** Whether an armed guard has since expired. */
export function isExpired(armedAt: number | null, now: number): boolean {
  return armedAt !== null && now - armedAt > EXIT_WINDOW_MS;
}

/**
 * Routes with nothing behind them.
 *
 * Only the home screen: every other route was reached from somewhere, so back
 * has a real destination and the guard must stay out of the way.
 */
export function isRootRoute(pathname: string): boolean {
  return pathname === '/' || pathname === '';
}
