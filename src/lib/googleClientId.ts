// =============================================================================
// googleClientId.ts — the ONE place the Google client ID for the app lives
// =============================================================================
// Google OAuth "Web application" client ID: the same value as Supabase →
// Authentication → Sign In / Providers → Google → Client ID. It is public by
// design (it appears in every Google sign-in URL). Do NOT use the Android
// client ID here; that one is only registered in Google Cloud Console with
// the app's package name (in.karaokeparty.app) and signing SHA-1.
// If emptied, Google is hidden inside the Android app (website unaffected).
// Used by lib/googleSignIn.ts.
// =============================================================================

export const GOOGLE_WEB_CLIENT_ID = "427181508916-as3k32d9rc565lqvb7v00bptc14sd9va.apps.googleusercontent.com";
