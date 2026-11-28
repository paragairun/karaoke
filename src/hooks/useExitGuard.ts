// =============================================================================
// useExitGuard.ts — keep the back button from closing the app
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// Mounted once, inside the router. Android finishes the activity only when
// the WebView reports it cannot go back, so this keeps one spare history
// entry underneath the home screen: back always has somewhere to go, and a
// single press never ends the session.
//
// The decision itself is in lib/exitGuard.ts, where it can be tested. This
// file is the wiring: a history entry, a popstate listener and a toast.
//
// NOT useBackGuard. That one guards a single page (leaving a song) by
// pushing its own entry on mount and handing control to the page. This guards
// the app as a whole and has to stay invisible everywhere except the home
// screen, or it would break back navigation across every route.
// =============================================================================

import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useToast } from '@/hooks/use-toast';
import { isNativeApp } from '@/lib/native';
import { decideBack, isRootRoute, EXIT_WINDOW_MS } from '@/lib/exitGuard';

export function useExitGuard(): void {
  const location = useLocation();
  const { toast } = useToast();

  // Read inside the listener so it always sees the current route without the
  // listener being torn down and re-registered on every navigation — which
  // would push a fresh history entry each time.
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;

  const armedAtRef = useRef<number | null>(null);

  useEffect(() => {
    // The browser's back button belongs to the browser. Intercepting it on
    // the website would trap people on the page they arrived at from a link.
    if (!isNativeApp()) return;

    let active = true;

    // The spare entry. Replacing it after each press is what keeps the
    // WebView able to go back, which is what keeps Android from closing us.
    const pushSpare = () => {
      window.history.pushState({ kpExitGuard: true }, '', window.location.href);
    };
    pushSpare();

    const onPopState = () => {
      if (!active) return;

      const decision = decideBack({
        atRoot: isRootRoute(pathnameRef.current),
        armedAt: armedAtRef.current,
        now: Date.now(),
        isApp: true,
      });

      switch (decision) {
        case 'ignore':
          // Ordinary navigation. The router handles it; we must not push
          // anything here or back would stop working everywhere.
          return;

        case 'block-and-arm':
          pushSpare();
          armedAtRef.current = Date.now();
          toast({
            title: 'Press back again to exit',
            description: 'KaraokeParty stays open so you do not lose a song or a party.',
          });
          return;

        case 'block':
          pushSpare();
          return;

        case 'allow':
          // Deliberately NOT pushing. The WebView now has nothing left to go
          // back to, so the next press closes the app the way Android
          // normally would. Without @capacitor/app there is no exitApp() to
          // call, and adding that plugin would mean a new dependency and a
          // rebuilt APK for a button that already works this way.
          armedAtRef.current = null;
          active = false;
          window.removeEventListener('popstate', onPopState);
          return;
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => {
      active = false;
      window.removeEventListener('popstate', onPopState);
    };
    // Mount once. Re-running would push another spare entry every time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Let the armed state lapse on its own, so a press now and a press in a
  // minute are two first presses rather than a confirmation.
  useEffect(() => {
    if (armedAtRef.current === null) return;
    const timer = window.setTimeout(() => { armedAtRef.current = null; }, EXIT_WINDOW_MS + 100);
    return () => window.clearTimeout(timer);
  });
}
