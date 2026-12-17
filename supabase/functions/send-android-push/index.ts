import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function base64url(value: Uint8Array | string): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function accessToken(serviceAccount: {
  client_email: string; private_key: string; token_uri?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: serviceAccount.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = header + "." + claims;
  const pem = serviceAccount.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");
  const keyBytes = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned),
  ));
  const jwt = unsigned + "." + base64url(signature);
  const response = await fetch(serviceAccount.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.access_token) throw new Error("Google OAuth token exchange failed");
  return payload.access_token as string;
}

serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey || req.headers.get("authorization") !== `Bearer ${serviceRoleKey}`) {
    return json({ error: "Forbidden" }, 403);
  }

  try {
    const projectUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceAccountRaw = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON");
    if (!serviceAccountRaw) return json({ error: "FCM service account secret is missing" }, 500);
    const serviceAccount = JSON.parse(serviceAccountRaw);
    if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
      return json({ error: "FCM service account JSON is incomplete" }, 500);
    }

    const body = await req.json();
    const userId = typeof body.user_id === "string" ? body.user_id : "";
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
    const message = typeof body.body === "string" ? body.body.trim().slice(0, 500) : "";
    const route = typeof body.route === "string" && body.route.startsWith("/")
      ? body.route.slice(0, 300) : "/";
    if (!userId || !title || !message) {
      return json({ error: "user_id, title and body are required" }, 400);
    }

    const admin = createClient(projectUrl, serviceRoleKey);
    const { data: devices, error } = await admin
      .from("android_push_tokens").select("token").eq("user_id", userId);
    if (error) throw error;
    if (!devices?.length) return json({ sent: 0, reason: "No registered Android devices" });

    const bearer = await accessToken(serviceAccount);
    const results = await Promise.all(devices.map(async ({ token }) => {
      const response = await fetch(
        `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body: message },
              data: { route },
              android: { priority: "HIGH", notification: { channel_id: "karaokeparty_engagement" } },
            },
          }),
        },
      );
      if (response.status === 404 || response.status === 400) {
        const detail = await response.text();
        if (detail.includes("UNREGISTERED") || detail.includes("registration-token-not-registered")) {
          await admin.from("android_push_tokens").delete().eq("token", token);
        }
      }
      return response.ok;
    }));
    return json({ sent: results.filter(Boolean).length, failed: results.filter((ok) => !ok).length });
  } catch (error) {
    console.error("[send-android-push]", error);
    return json({ error: error instanceof Error ? error.message : "Push send failed" }, 500);
  }
});
