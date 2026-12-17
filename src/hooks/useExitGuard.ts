// =============================================================================
// useExitGuard.ts — YouTube-style native Android back-button behavior
// =============================================================================
// At the home screen, the first back press shows a brief toast. Pressing back
// again within the two-second window exits the app. On inner screens, normal
// back navigation is preserved.

import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { isNativeApp } from '@/lib/native';
import { toast } from '@/hooks/use-toast';

const EXIT_CONFIRM_WINDOW_MS = 2000;

export function useExitGuard(): void {
  const location = useLocation();
  const navigate = useNavigate();
  const lastHomeBackPressAt = useRef(0);

  useEffect(() => {
    if (!isNativeApp()) return;

    let disposed = false;
    let removeListener: (() => Promise<void>) | undefined;

    void (async () => {
      try {
        const { App } = await import('@capacitor/app');
        const listener = await App.addListener('backButton', ({ canGoBack }) => {
          if (location.pathname === '/' || location.pathname === '') {
            const now = Date.now();
            if (now - lastHomeBackPressAt.current <= EXIT_CONFIRM_WINDOW_MS) {
              lastHomeBackPressAt.current = 0;
              void App.exitApp();
              return;
            }

            lastHomeBackPressAt.current = now;
            toast({
              description: 'Press back again to exit',
              duration: EXIT_CONFIRM_WINDOW_MS,
            });
            return;
          }

          lastHomeBackPressAt.current = 0;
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
  }, [location.pathname, navigate]);
}
