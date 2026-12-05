import { inferContentType, isAllowedAudioUrl } from "./index.ts";
import { handler } from "./index.ts";

function eq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(label + ": expected " + expected + ", got " + actual);
}
Deno.test("audio proxy allows only HTTPS JioSaavn and Saavn CDN hosts", () => {
  eq(isAllowedAudioUrl("https://www.jiosaavn.com/song.mp3"), true, "JioSaavn subdomain");
  eq(isAllowedAudioUrl("https://cdn.saavncdn.com/audio.mp3"), true, "Saavn CDN");
  eq(isAllowedAudioUrl("http://cdn.saavncdn.com/audio.mp3"), false, "HTTP rejected");
  eq(isAllowedAudioUrl("https://evil.example/?url=https://jiosaavn.com"), false, "untrusted host rejected");
  eq(isAllowedAudioUrl("https://jiosaavn.com.evil.example/audio.mp3"), false, "suffix spoof rejected");
  eq(isAllowedAudioUrl("not a URL"), false, "malformed URL rejected");
});
Deno.test("audio content type respects real upstream types and infers extensions", () => {
  eq(inferContentType("https://cdn.saavncdn.com/a.mp3", null), "audio/mpeg", "MP3");
  eq(inferContentType("https://cdn.saavncdn.com/a.m4a", "application/octet-stream"), "audio/mp4", "M4A");
  eq(inferContentType("https://cdn.saavncdn.com/a.mp4", null), "audio/mp4", "MP4");
  eq(inferContentType("https://cdn.saavncdn.com/a.bin", null), "application/octet-stream", "fallback");
  eq(inferContentType("https://cdn.saavncdn.com/a.mp3", "audio/flac"), "audio/flac", "upstream type wins");
});


Deno.test("proxy-audio handler rejects missing and untrusted URLs before fetch", async () => {
  const options = await handler(new Request("https://edge.test/proxy", { method: "OPTIONS" }));
  eq(options.status, 200, "CORS preflight");
  const missing = await handler(new Request("https://edge.test/proxy", { method: "GET" }));
  eq(missing.status, 400, "missing URL");
  const blocked = await handler(new Request("https://edge.test/proxy?url=https%3A%2F%2Fevil.example%2Fa.mp3", { method: "GET" }));
  eq(blocked.status, 403, "untrusted host");
});
