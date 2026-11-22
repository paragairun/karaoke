// =============================================================================
// appVersion.ts — noticing that a new build has been deployed
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHY THIS EXISTS
// ---------------
// index.html already carries no-cache meta tags, and the hashed asset
// filenames Vite emits are safe to cache forever. Neither helps the case that
// actually matters: a page that is ALREADY OPEN never re-fetches index.html at
// all. It keeps running the bundle it loaded, however many deploys land behind
// it, until something reloads it. No response header can reach it — and on
// GitHub Pages there are no response headers to set anyway.
//
// That is felt most by whoever is testing a fix: the deploy succeeds, the
// phone still shows yesterday's build, and the only way through is a manual
// reload — or, in the Android app, a WebView that has to be killed and
// reopened, since it is a WebView onto this same site.
//
// So the running bundle carries its own identity (__BUILD_ID__, injected by
// the buildVersion plugin in vite.config.ts) and the same value is published
// at /version.json. Fetching that file and comparing is the whole mechanism.
//
// WHAT THIS FILE DELIBERATELY DOES NOT DO
// ---------------------------------------
// Reload whenever it feels like it. A reload during a song would throw away
// the performance, the recording and the score, which is a far worse bug than
// a stale build. So a reload needs the app to be idle, and anything that must
// not be interrupted takes a hold (holdAutoReload) for as long as that is
// true. The decision itself is a pure function so both halves of it — and the
// loop guard below — are reachable from a test.
// =============================================================================

/** Identity of the bundle running right now. */
export const RUNNING_BUILD_ID: string =
  typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';

/** Where the deployed id is published. Fixed name, never hashed. */
export const VERSION_URL = '/version.json';

/**
 * Marks which build a reload has already been attempted for.
 *
 * sessionStorage, not localStorage: the guard should last as long as the tab
 * and no longer, so closing and reopening the app always gets a fresh try.
 */
const RELOAD_MARKER_KEY = 'kp_reloaded_for';

// ─── The decision ────────────────────────────────────────────────────────────

export type RefreshDecision =
  /** Nothing to do: same build, or the check did not come back. */
  | 'none'
  /** A newer build is live and the app is idle. Reload now. */
  | 'reload'
  /** A newer build is live but something must not be interrupted. Wait. */
  | 'defer'
  /** Already reloaded once for this build and still running the old one. Stop. */
  | 'stuck';

export interface RefreshInputs {
  running: string;
  /** Id published by the server, or null when the check failed. */
  deployed: string | null;
  /** True while anything is in progress that a reload would destroy. */
  busy: boolean;
  /** Build id a reload has already been attempted for, if any. */
  alreadyTried?: string | null;
}

/**
 * What to do about the ids we have.
 *
 * The 'stuck' case is the one worth spelling out. If a reload happens and the
 * page comes back still running the old bundle — a cached index.html served by
 * an intermediate proxy is the usual reason — then a naive check would reload
 * again, and again, with the app never usable. One attempt per build id, then
 * it gives up quietly and leaves the app working on the old code, which is
 * strictly better than an unusable one.
 */
export function decideRefresh({ running, deployed, busy, alreadyTried }: RefreshInputs): RefreshDecision {
  // A failed check is not news. Offline, or a deploy mid-flight; try later.
  if (!deployed) return 'none';
  if (deployed === running) return 'none';
  if (alreadyTried === deployed) return 'stuck';
  return busy ? 'defer' : 'reload';
}

// ─── Reading the deployed id ─────────────────────────────────────────────────

/**
 * Fetches the deployed build id, or null if it cannot be read.
 *
 * Both cache busters are needed, and for different caches: `cache: 'no-store'`
 * addresses the browser's own HTTP cache, and the query parameter addresses
 * everything in between that ignores it — GitHub Pages' CDN, and the
 * ISP-level caching this app has been bitten by before. Without the parameter
 * a stale version.json can report the old id indefinitely, which looks exactly
 * like "no new build".
 */
export async function fetchDeployedBuildId(signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(`${VERSION_URL}?t=${Date.now()}`, { cache: 'no-store', signal });
    if (!res.ok) return null;
    const body = await res.json();
    const id = typeof body?.buildId === 'string' ? body.buildId : null;
    return id || null;
  } catch {
    // Offline, aborted, or version.json not deployed yet (a build from before
    // this file existed). None of those are worth surfacing.
    return null;
  }
}

// ─── The reload ──────────────────────────────────────────────────────────────

export function lastTriedBuildId(): string | null {
  try { return sessionStorage.getItem(RELOAD_MARKER_KEY); } catch { return null; }
}

function rememberTriedBuildId(id: string): void {
  try { sessionStorage.setItem(RELOAD_MARKER_KEY, id); } catch { /* private mode */ }
}

/**
 * Builds the URL to reload to: the current one with `?v=<buildId>` in front of
 * the hash, replacing any `v` already there.
 *
 * The parameter is what makes the reload actually fetch a fresh document. A
 * plain location.reload() is free to come back out of cache, and in the
 * Android WebView it usually does — which is precisely the stale state this is
 * trying to leave. A changed URL cannot be served from a cache entry for the
 * old one.
 *
 * The app routes on the hash, so a search parameter is invisible to the
 * router: no route changes, nothing to handle.
 */
export function reloadUrlFor(buildId: string, href: string): string {
  const url = new URL(href);
  url.searchParams.set('v', buildId);
  return url.toString();
}

/**
 * Reloads onto the new build. Records the attempt first, so that a reload
 * which fails to pick up the new bundle cannot loop (see decideRefresh).
 */
export function reloadForUpdate(buildId: string): void {
  rememberTriedBuildId(buildId);
  console.log(`[version] New build ${buildId} deployed (running ${RUNNING_BUILD_ID}) — reloading`);
  // replace(), not assign(): the stale page should not sit in the back stack
  // waiting to be returned to.
  window.location.replace(reloadUrlFor(buildId, window.location.href));
}

// ─── The hold ────────────────────────────────────────────────────────────────
//
// Ref-counted rather than a boolean, because more than one thing can be
// uninterruptible at once (a song playing AND a score being saved) and
// whichever finishes first must not clear the other's hold.

let holdCount = 0;
const releaseListeners = new Set<() => void>();

/**
 * Blocks automatic reloads until the returned function is called.
 *
 * Taken by anything a reload would ruin: a song in progress, a recording, a
 * score being written. Call the returned function in a cleanup path that
 * always runs, or reloads stay blocked for the life of the tab.
 */
export function holdAutoReload(reason: string): () => void {
  holdCount++;
  console.log(`[version] Auto-reload held: ${reason} (holds=${holdCount})`);
  let released = false;
  return () => {
    if (released) return;   // idempotent: React cleanups can run twice
    released = true;
    holdCount = Math.max(0, holdCount - 1);
    console.log(`[version] Auto-reload hold released: ${reason} (holds=${holdCount})`);
    if (holdCount === 0) for (const fn of releaseListeners) fn();
  };
}

export function isAutoReloadHeld(): boolean {
  return holdCount > 0;
}

/** Notifies when the last hold is released, so a deferred reload can proceed. */
export function onAutoReloadReleased(fn: () => void): () => void {
  releaseListeners.add(fn);
  return () => { releaseListeners.delete(fn); };
}

/** Test seam. Not for app code — holds belong to whoever took them. */
export function __resetHoldsForTest(): void {
  holdCount = 0;
  releaseListeners.clear();
}
