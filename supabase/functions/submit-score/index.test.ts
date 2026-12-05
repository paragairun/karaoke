import { ratingForScore, combineScore, cleanText, cleanInteger } from "./index.ts";
import { handler } from "./index.ts";

function eq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(label + ": expected " + expected + ", got " + actual);
}
function throws(fn: () => unknown, expected: string) {
  try { fn(); } catch (error) {
    if (error instanceof Error && error.message === expected) return;
    throw error;
  }
  throw new Error("Expected error: " + expected);
}
Deno.test("rating thresholds cover all score bands and out-of-range values", () => {
  eq(ratingForScore(1000), "L", "legendary");
  eq(ratingForScore(900), "L", "L threshold");
  eq(ratingForScore(899), "S", "S threshold");
  eq(ratingForScore(800), "S", "S lower edge");
  eq(ratingForScore(700), "A", "A");
  eq(ratingForScore(600), "B", "B");
  eq(ratingForScore(500), "C", "C");
  eq(ratingForScore(300), "D", "D");
  eq(ratingForScore(299), "F", "F");
});
Deno.test("score components are weighted, renormalized and clamped", () => {
  eq(combineScore(80, 60, 100), 800, "weighted total");
  eq(combineScore(80, null, null), 800, "accuracy-only renormalization");
  eq(combineScore(null, 80, 80), null, "accuracy is required");
  eq(combineScore(120, 120, 120), 1000, "upper clamp");
  eq(combineScore(-10, -10, -10), 0, "lower clamp");
});
Deno.test("score input sanitizers reject invalid values and bound valid values", () => {
  eq(cleanText("  <Parag> & singer  ", 20), "Parag & singer", "text sanitization");
  eq(cleanText("   ", 20), null, "optional empty text");
  throws(() => cleanText(" ", 20, true), "Missing required text field");
  throws(() => cleanText(123, 20, true), "Invalid text field");
  eq(cleanInteger("42.6", 0, 100), 43, "integer rounding");
  eq(cleanInteger(150, 0, 100), 100, "upper bound");
  eq(cleanInteger(-5, 0, 100), 0, "lower bound");
  eq(cleanInteger(undefined, 0, 100, 0), 0, "fallback");
  throws(() => cleanInteger("nope", 0, 100), "Invalid numeric field");
});


Deno.test("submit-score handler enforces method and minimum song session", async () => {
  const options = await handler(new Request("https://edge.test/score", { method: "OPTIONS" }));
  eq(options.status, 200, "CORS preflight");
  const wrongMethod = await handler(new Request("https://edge.test/score", { method: "GET" }));
  eq(wrongMethod.status, 405, "method restriction");
  const short = await handler(new Request("https://edge.test/score", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ score: 900, durationSeconds: 120, playedSeconds: 2, songTitle: "Song", trackId: "track-1" }),
  }));
  eq(short.status, 400, "short session");
});
