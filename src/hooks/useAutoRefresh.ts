// =============================================================================
// useAutoRefresh.ts — pick up a new deploy without a manual refresh
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// Mounted once, at the top of the app. Polls /version.json, and when the
// deployed build id differs from the running one, reloads — unless something
// has taken a hold, in which case it waits for that to be released.
//
// WHEN IT CHECKS, AND WHY THOSE MOMENTS
// -------------------------------------
//   on mount            the first thing a cold page should know
//   on becoming visible  the one that matters most in practice: a phone comes
//                        off standby, or the app is switched back to, which is
//                        exactly when someone is about to look at a fix
//   on coming online     a check that failed while offline is worth redoing
//   every few minutes    for a page left open and visible all evening
//
// Nothing is checked while the tab is hidden: a background timer cannot help
// anyone and reloading a page nobody is looking at risks interrupting audio
// that is still playing.
// =============================================================================

import { useEffect, useRef } from 'react';
import {
  RUNNING_BUILD_ID,
  decideRefresh,
  fetchDeployedBuildId,
  isAutoReloadHeld,
  lastTriedBuildId,
  onAutoReloadReleased,
  reloadForUpdate,
} from '@/lib/appVersion';

/** How often to re-check while the page is open and visible. */
const POLL_MS = 2 * 60 * 1000;

export function useAutoRefresh(): void {
  // The build we found but could not act on yet, so the hold's release can.
  const deferredRef = useRef<string | null>(null);

  useEffect(() => {
    // 'dev' means an un-built bundle: the dev server has its own hot reload and
    // there is no version.json to fetch.
    if (RUNNING_BUILD_ID === 'dev') return;

    let stopped = false;
    const controller = new AbortController();

    const act = (deployed: string | null) => {
      if (stopped || !deployed) return;

      switch (decideRefresh({
        running: RUNNING_BUILD_ID,
        deployed,
        busy: isAutoReloadHeld(),
        alreadyTried: lastTriedBuildId(),
      })) {
        case 'reload':
          reloadForUpdate(deployed);
          break;
        case 'defer':
          // Remembered rather than dropped: whoever holds the reload will
          // finish, and the release handler below picks this up then.
          deferredRef.current = deployed;
          console.log(`[version] Build ${deployed} is live; waiting for the app to be idle`);
          break;
        case 'stuck':
          // One reload already happened for this id and the old bundle is
          // still running — a cached index.html somewhere upstream. Reloading
          // again would loop, so the app stays usable on the old code.
          console.warn(
            `[version] Still running ${RUNNING_BUILD_ID} after reloading for ${deployed}. ` +
            'Something upstream is serving a cached index.html; not retrying.',
          );
          break;
        case 'none':
          break;
      }
    };

    const check = async () => {
      if (stopped || document.visibilityState !== 'visible') return;
      act(await fetchDeployedBuildId(controller.signal));
    };

    // A hold being released is the other way a reload becomes possible: the
    // song finished, and a build found mid-song can be taken now.
    const unsubscribe = onAutoReloadReleased(() => {
      const pending = deferredRef.current;
      if (pending && !stopped) {
        deferredRef.current = null;
        act(pending);
      }
    });

    const onVisible = () => { if (document.visibilityState === 'visible') void check(); };

    void check();
    const timer = window.setInterval(() => void check(), POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);

    return () => {
      stopped = true;
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      unsubscribe();
    };
  }, []);
}
