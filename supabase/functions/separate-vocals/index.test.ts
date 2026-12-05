import { bytesToBase64, isValidTrackId, storagePaths, publicUrl, isStale } from "./index.ts";
import { handler } from "./index.ts";

function eq(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label + ": " + JSON.stringify(actual));
}
Deno.test("track IDs reject path traversal and URL characters", () => {
  eq(isValidTrackId("saavn_123-abc"), true, "valid provider ID");
  eq(isValidTrackId(""), false, "empty ID");
  eq(isValidTrackId("../secret"), false, "path traversal");
  eq(isValidTrackId("id?token=x"), false, "query string");
  eq(isValidTrackId("x".repeat(201)), false, "overlong ID");
});
Deno.test("storage paths and public URLs use the expected bucket layout", () => {
  eq(storagePaths("track_123"), {
    instrumental: "track_123/instrumental.mp3", vocals: "track_123/vocals.mp3",
    pitch: "track_123/pitch.json", job: "track_123/job.json",
    lyrics: "track_123/lyrics.json", lyricsPrev: "track_123/lyrics.prev.json",
  }, "storage paths");
  eq(publicUrl("https://project.supabase.co", "track/vocals.mp3"),
    "https://project.supabase.co/storage/v1/object/public/separated-audio/track/vocals.mp3", "public URL");
});
Deno.test("binary conversion and stale-job boundary are deterministic", () => {
  eq(bytesToBase64(new Uint8Array([0, 1, 2, 255])), "AAEC/w==", "base64");
  eq(isStale({ startedAt: Date.now() + 60_000 } as any), false, "future job is not stale");
  eq(isStale({ startedAt: 0 } as any), true, "old job is stale");
});


Deno.test("separate-vocals handler rejects malformed actions and unsafe track IDs", async () => {
  const options = await handler(new Request("https://edge.test/separate", { method: "OPTIONS" }));
  eq(options.status, 200, "CORS preflight");
  const missing = await handler(new Request("https://edge.test/separate", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "separate" }),
  }));
  eq(missing.status, 400, "missing source fields");
  const unsafe = await handler(new Request("https://edge.test/separate", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "separate", audioUrl: "https://cdn.saavncdn.com/a.mp3", trackId: "../bad" }),
  }));
  eq(unsafe.status, 400, "unsafe track ID");
  const unknown = await handler(new Request("https://edge.test/separate", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unknown" }),
  }));
  eq(unknown.status, 400, "unknown action");
});
