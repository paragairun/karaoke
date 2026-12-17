import { Capacitor, registerPlugin } from "@capacitor/core";
import { supabase } from "@/integrations/supabase/client";

interface KaraokePushPlugin {
  requestPermissionAndGetToken(): Promise<{ token: string }>;
}

const KaraokePush = registerPlugin<KaraokePushPlugin>("KaraokePush");

/**
 * Request Android notification permission and attach this installation's
 * FCM token to the signed-in user. No token is persisted in browser storage.
 */
export async function registerAndroidPushToken(userId: string): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return;

  const { token } = await KaraokePush.requestPermissionAndGetToken();
  if (!token) throw new Error("Firebase returned an empty registration token");

  const { error } = await (supabase as any).from("android_push_tokens").upsert(
    { token, user_id: userId, platform: "android", updated_at: new Date().toISOString() },
    { onConflict: "token" },
  );
  if (error) throw error;
}

/** Remove this installation's token when the user explicitly signs out. */
export async function unregisterAndroidPushToken(): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return;
  try {
    const { token } = await KaraokePush.requestPermissionAndGetToken();
    await supabase.from("android_push_tokens").delete().eq("token", token);
  } catch {
    // Sign-out must still succeed when notifications are unavailable/denied.
  }
}
