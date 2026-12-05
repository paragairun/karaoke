import { patchFor, clickRow } from "./index.ts";
import { handler } from "./index.ts";

function eq(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
}
const now = "2026-12-05T00:00:00.000Z";
const row: Record<string, unknown> = { failed_count: 1, retry_count: 2 };

Deno.test("song attempt event patches preserve first-occurrence timestamps", () => {
  eq(patchFor("sing_page", {}, {}, now), { sing_page_at: now }, "first page open");
  eq(patchFor("sing_page", {}, { sing_page_at: "earlier" }, now), {}, "page timestamp remains first");
  eq(patchFor("separated", { ms: 12_345, fromCache: true }, {}, now),
    { separated_at: now, separation_ms: 12_345, from_cache: true }, "separation metadata");
  eq(patchFor("separated", {}, { separated_at: "earlier" }, now), {}, "separation only once");
  eq(patchFor("failed", { error: " GPU timeout " }, row, now),
    { failed_at: now, failed_count: 2, error: "GPU timeout" }, "failure event");
  eq(patchFor("retry", {}, row, now), { retry_count: 3 }, "retry count");
  eq(patchFor("left", { stage: "playing" }, {}, now), { left_at: now, left_stage: "playing" }, "valid stage");
  eq(patchFor("left", { stage: "unknown" }, {}, now), { left_at: now, left_stage: null }, "invalid stage");
  eq(patchFor("feedback", { answer: "yes" }, {}, now), { feedback: "yes", feedback_at: now }, "feedback");
  eq(patchFor("feedback", { answer: "maybe" }, {}, now), null, "invalid feedback");
  eq(patchFor("unknown", {}, {}, now), null, "unknown event");
});
Deno.test("song attempt click rows validate and normalize incoming metadata", () => {
  const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const visitor = "visitor_123";
  const result = clickRow(id, visitor, {
    track: { id: "saavn_123", title: "  Kesariya ", artist: "Arijit Singh", source: "saavn", durationSeconds: 240 },
    device: "mobile", wasReady: true, isAlt: false, query: "kesariya", position: 2,
  }, null, now)!;
  eq(result.track_id, "saavn_123", "track ID");
  eq(result.title, "Kesariya", "trimmed title");
  eq(result.device, "mobile", "device");
  eq(result.was_ready, true, "ready flag");
  eq(result.result_position, 2, "result position");
  eq(clickRow(id, visitor, { track: { id: "../bad" } }, null, now), null, "path-like ID rejected");
});


Deno.test("song-attempts handler validates method, JSON and visitor identifiers", async () => {
  const options = await handler(new Request("https://edge.test/attempt", { method: "OPTIONS" }));
  eq(options.status, 200, "CORS preflight");
  const wrongMethod = await handler(new Request("https://edge.test/attempt", { method: "GET" }));
  eq(wrongMethod.status, 405, "method restriction");
  const invalidJson = await handler(new Request("https://edge.test/attempt", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{",
  }));
  eq(invalidJson.status, 400, "invalid JSON");
  const missingIds = await handler(new Request("https://edge.test/attempt", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "click" }),
  }));
  eq(missingIds.status, 400, "missing identifiers");
});
