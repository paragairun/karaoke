import { useEffect } from "react";
import { useAuth } from "@/hooks/useAuth";
import { registerAndroidPushToken } from "@/lib/androidPush";

/** Quietly registers authenticated Android installs for native push delivery. */
export function AndroidPushRegistration() {
  const { user } = useAuth();

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    registerAndroidPushToken(user.id).catch((error) => {
      if (!cancelled) console.warn("[push] Android registration unavailable:", error);
    });
    return () => { cancelled = true; };
  }, [user?.id]);

  return null;
}
