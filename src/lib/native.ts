// =============================================================================
// native.ts — Android app capabilities
// =============================================================================
// CHANGELOG
// v1 — NEW.
//
// WHY THIS EXISTS
// ---------------
// The Android app is not a separate build of this site. capacitor.config.ts
// sets server.url to https://karaokeparty.in, so the APK is a WebView that
// loads whatever is currently deployed. Every feature ships to the app the
// moment it ships to the web — there is nothing to port.
//
// What the app does NOT get for free is the handful of browser APIs that
// Android's WebView withholds:
//
//   Google sign-in  Google returns 403 disallowed_useragent for OAuth started
//                   inside an embedded WebView. This is policy, not a bug, and
//                   no web-side change fixes it. Spoofing the user agent gets
//                   around it today and gets the app blocked later, so the app
//                   signs in through the native Google SDK instead and hands
//                   the resulting ID token to Supabase.
//
//   navigator.share Absent in Android WebView — which is why @capacitor/share
//                   exists at all. Without it the recap and stats cards fall
//                   back to copying a line of text, losing the image.
//
// THE RULE THAT SHAPES THIS FILE
// ------------------------------
// The web bundle updates instantly; the native half is frozen in whatever APK
// the person installed. So a visitor can be running today's JavaScript against
// an APK built before these plugins existed, where the native implementations
// simply are not there. Every call below therefore treats "the plugin is
// missing" as an ordinary outcome rather than an error: imports are dynamic,
// results are capability-checked, and callers get a boolean instead of an
// exception. Nothing here may throw into a page that works fine on the web.
// =============================================================================

import { supabase } from '@/integrations/supabase/client';

// ─── Google OAuth web client ID ──────────────────────────────────────────────
// PUBLIC value — it appears in every OAuth URL — so it is hardcoded, matching
// the Supabase keys in integrations/supabase/client.ts and for the same
// reason: import.meta.env is empty in this project's production build.
//
// It must be the **Web application** client ID from Google Cloud Console, the
// same one the Supabase Google provider is configured with, NOT the Android
// client ID. The Android client exists only so Google can verify the app's
// package name and signing certificate; the ID token still comes back with
// the web client as its audience, which is what Supabase validates.
//
// If this is ever blank, the app hides the Google button rather than showing
// one that cannot work. Email sign-in is unaffected.
// Project 836299161266. The Android OAuth client for in.karaokeparty.app must
// live in this same project — Google matches the calling app against clients
// in the project that owns this ID, so one created elsewhere is refused before
// a picker ever appears, however correct it looks on its own.
export const GOOGLE_WEB_CLIENT_ID =
  '836299161266-g1345h26crvhc5t2nrfst5oraa3ms8so.apps.googleusercontent.com';

// ─── Platform ────────────────────────────────────────────────────────────────

/** True inside the Capacitor Android/iOS shell; false in any browser. */
export function isNativeApp(): boolean {
  try {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    return typeof cap?.isNativePlatform === 'function' ? cap.isNativePlatform() : false;
  } catch {
    return false;
  }
}

// ─── Google sign-in ──────────────────────────────────────────────────────────

type GoogleState = 'unknown' | 'ready' | 'unavailable';
let googleState: GoogleState = 'unknown';
let googleInitPromise: Promise<boolean> | null = null;

/**
 * Prepares native Google sign-in. Returns false — without throwing — when the
 * app is a browser, the client ID has not been set, or the installed APK has
 * no native implementation of the plugin.
 *
 * Safe to call repeatedly; the work happens once.
 */
export async function initNativeGoogle(): Promise<boolean> {
  if (!isNativeApp() || !GOOGLE_WEB_CLIENT_ID) return false;
  if (googleState === 'ready') return true;
  if (googleState === 'unavailable') return false;
  if (googleInitPromise) return googleInitPromise;

  googleInitPromise = (async () => {
    try {
      const { SocialLogin } = await import('@capgo/capacitor-social-login');
      await SocialLogin.initialize({ google: { webClientId: GOOGLE_WEB_CLIENT_ID } });
      googleState = 'ready';
      return true;
    } catch (e) {
      // An APK older than this plugin lands here. Expected, not a failure.
      console.info('[native] Google sign-in unavailable on this build:', e);
      googleState = 'unavailable';
      return false;
    }
  })();

  return googleInitPromise;
}

/**
 * Signs in through the native Google account picker and exchanges the ID token
 * for a Supabase session.
 *
 * Supabase validates the token's audience against the Google client ID
 * configured for the project, which is why the plugin is initialised with the
 * WEB client ID above — the native picker still mints a token for that
 * audience once the Android client is registered.
 */
export async function signInWithNativeGoogle(): Promise<{ ok: boolean; error?: string }> {
  const ready = await initNativeGoogle();
  if (!ready) return { ok: false, error: 'Google sign-in is not available in this version of the app' };

  try {
    const { SocialLogin } = await import('@capgo/capacitor-social-login');

    // No `scopes` here, deliberately. The plugin's Android provider already
    // requests openid, userinfo.email and userinfo.profile on every login
    // (GoogleProvider.java, "Add default scopes"), so asking for email and
    // profile added nothing — but passing ANY scopes array trips the guard on
    // the next line of that file, which rejects the call outright unless
    // MainActivity implements ModifiedMainActivityForSocialLoginPlugin. Ours
    // extends BridgeActivity, so every sign-in failed after the account
    // picker with "You CANNOT use scopes without modifying the main activity".
    //
    // The ID token carries email and name regardless, which is all Supabase
    // needs. Only add scopes back alongside that MainActivity change.
    const res = await SocialLogin.login({ provider: 'google', options: {} });

    // GoogleLoginResponse is a union: the "online" shape carries idToken, the
    // "offline" one returns only a serverAuthCode and is no use to Supabase.
    // Narrow on the property rather than asserting, so a future change to the
    // plugin's shape surfaces at the typecheck instead of at runtime.
    const result = res.result;
    const idToken = 'idToken' in result ? result.idToken : null;

    if (!idToken) {
      return {
        ok: false,
        error: 'Google did not return a sign-in token. Check the app’s Google client setup.',
      };
    }

    const { error } = await supabase.auth.signInWithIdToken({ provider: 'google', token: idToken });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);

    // The picker closing is a choice, not a fault.
    if (/cancel|closed|12501|user_cancel/i.test(msg)) return { ok: false };

    // Google refuses before showing a picker when it cannot match the calling
    // app to a registered Android OAuth client: right package, right SHA-1,
    // and — the one that is easy to miss — the SAME Google Cloud project as
    // the web client ID above. An Android client created in a different
    // project fails here no matter how correct it looks on its own.
    //
    // Surfaces as DEVELOPER_ERROR / 10 with Google Sign-In, or 28444 / 16
    // through Credential Manager. Filter Logcat on GoogleProvider to see the
    // package, SHA-1 and client ID Google actually received.
    if (/developer_error|\b10\b|28444|\b16\b|audience|invalid_client/i.test(msg)) {
      console.warn(
        '[native] Google rejected the app before sign-in. Check that an Android OAuth ' +
        'client exists for this package and signing certificate, in the same Google Cloud ' +
        'project as GOOGLE_WEB_CLIENT_ID. Raw error:', e,
      );
      return { ok: false, error: 'Google sign-in is not set up for this app build yet. Use email for now.' };
    }

    // The plugin rejects with a plain-English reason for the things a caller
    // got wrong (scopes without a modified MainActivity, offline mode without
    // a server client ID). Those used to vanish behind a generic message and
    // cost a build cycle to find, so pass the reason through — these strings
    // describe a misuse of the API, not anything about the person.
    if (/CANNOT use scopes|main activity|not implemented|server client/i.test(msg)) {
      console.warn('[native] Google plugin rejected the call:', e);
      return { ok: false, error: `Google sign-in misconfigured: ${msg}` };
    }

    console.warn('[native] Google sign-in failed:', e);
    return { ok: false, error: 'Google sign-in failed. Try email instead.' };
  }
}

// ─── Sharing ─────────────────────────────────────────────────────────────────

/** Strips the `data:image/png;base64,` prefix that Share/Filesystem reject. */
function base64Of(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/**
 * Shares a PNG through Android's share sheet.
 *
 * @capacitor/share can only attach files by URI, so the image is written to
 * the cache directory first. Cache is deliberate: Android reclaims it, and a
 * share card is worth nothing once it has been sent.
 *
 * Returns false when sharing is not available — the caller then falls back to
 * whatever it does on the web.
 */
export async function shareImageNative(
  dataUrl: string,
  fileName: string,
  text: string,
  title: string,
): Promise<boolean> {
  if (!isNativeApp()) return false;

  try {
    const [{ Share }, { Filesystem, Directory }] = await Promise.all([
      import('@capacitor/share'),
      import('@capacitor/filesystem'),
    ]);

    const canShare = await Share.canShare().catch(() => ({ value: false }));
    if (!canShare?.value) return false;

    const written = await Filesystem.writeFile({
      path: fileName,
      data: base64Of(dataUrl),
      directory: Directory.Cache,
    });

    await Share.share({ title, text, files: [written.uri] });
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Dismissing the share sheet is not a failure worth falling back on.
    if (/cancel|abort/i.test(msg)) return true;
    console.info('[native] image share unavailable, falling back to web:', e);
    return false;
  }
}

/** Shares plain text natively. Returns false if the app cannot. */
export async function shareTextNative(text: string, title: string, url?: string): Promise<boolean> {
  if (!isNativeApp()) return false;
  try {
    const { Share } = await import('@capacitor/share');
    const canShare = await Share.canShare().catch(() => ({ value: false }));
    if (!canShare?.value) return false;
    await Share.share({ title, text, url });
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/cancel|abort/i.test(msg)) return true;
    console.info('[native] text share unavailable, falling back to web:', e);
    return false;
  }
}
