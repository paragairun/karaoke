// =============================================================================
// useExitGuard.ts — native Android back-button confirmation
// =============================================================================
// The Android hardware back button is handled by Capacitor's App plugin,
// rather than by manipulating WebView history. At the home screen it opens a
// real Stay / Exit dialog. On every other route it preserves normal back
// navigation.

import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { isNativeApp } from '@/lib/native';

export function useExitGuard(): { open: boolean; setOpen: (open: boolean) => void; exit: () => Promise<void> } {
  const location = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!isNativeApp()) return;

    let disposed = false;
    let removeListener: (() => Promise<void>) | undefined;

    void (async () => {
      try {
        const { App } = await import('@capacitor/app');
        const listener = await App.addListener('backButton', ({ canGoBack }) => {
          if (open) {
            setOpen(false);
            return;
          }

          if (location.pathname === '/' || location.pathname === '') {
            setOpen(true);
            return;
          }

          if (canGoBack) {
            window.history.back();
          } else {
            // A deep link may be the first WebView history entry. Return to
            // the app's home screen instead of allowing Android to exit.
            navigate('/');
          }
        });

        if (disposed) {
          await listener.remove();
          return;
        }
        removeListener = () => listener.remove();
      } catch (error) {
        // The native listener is provided by @capacitor/app. An APK built
        // before that plugin was installed needs to be rebuilt and released.
        console.warn('[native] Back-button handling is unavailable in this app build:', error);
      }
    })();

    return () => {
      disposed = true;
      if (removeListener) void removeListener();
    };
  }, [location.pathname, navigate, open]);

  const exit = useCallback(async () => {
    if (!isNativeApp()) return;
    try {
      const { App } = await import('@capacitor/app');
      await App.exitApp();
    } catch (error) {
      console.error('[native] Could not close the app:', error);
    }
  }, []);

  return { open, setOpen, exit };
}
