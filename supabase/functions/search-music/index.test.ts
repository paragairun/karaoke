import {
  durationToSeconds, normalizeSongTitle, primaryArtist, sameSong,
  lengthPenalty, isLongVersion, formatDuration, decodeHtmlEntities,
  normalizeQuery, generateAlternativeQueries,
} from "./index.ts";
import { handler } from "./index.ts";

function eq(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  }
}
function ok(value: unknown, label: string) { if (!value) throw new Error(label); }

Deno.test("duration parsing handles seconds, mm:ss, hh:mm:ss and invalid input", () => {
  eq(durationToSeconds(187), 187, "numeric seconds");
  eq(durationToSeconds("3:07"), 187, "minutes and seconds");
  eq(durationToSeconds("1:02:03"), 3723, "hours, minutes and seconds");
  eq(durationToSeconds("0:00"), undefined, "zero duration");
  eq(durationToSeconds("bad"), undefined, "invalid duration");
  eq(durationToSeconds(null), undefined, "null duration");
});
Deno.test("song identity normalizes film tags, punctuation and primary artists", () => {
  eq(normalizeSongTitle("Kesariya (From \"Brahmastra\")!"), "kesariya", "title normalization");
  eq(primaryArtist("Arijit Singh, Pritam feat. Someone"), "arijit singh", "primary artist");
  ok(sameSong(
    { title: "Kesariya (From Film)", artist: "Arijit Singh", duration: "4:28" },
    { title: "Kesariya!", artist: "Arijit Singh, Pritam", duration: 268 },
  ), "matching title/artist/duration should match");
  eq(sameSong(
    { title: "Kesariya", artist: "Arijit Singh", duration: "4:28" },
    { title: "Kesariya", artist: "Arijit Singh", duration: "6:00" },
  ), false, "different durations must not collapse");
});
Deno.test("duration ranking avoids penalizing requested live versions", () => {
  eq(lengthPenalty(1000, "kesariya", "Kesariya"), 160, "long version penalty");
  eq(lengthPenalty(700, "kesariya live", "Kesariya Live"), 0, "requested live version");
  eq(lengthPenalty(500, "kesariya", "Kesariya"), 50, "longish penalty");
  eq(isLongVersion(1000), true, "long version boundary");
  eq(isLongVersion(100), false, "normal length");
});
Deno.test("formatting, HTML decoding and query expansion are stable", () => {
  eq(formatDuration(187), "3:07", "duration formatting");
  eq(decodeHtmlEntities("A &amp; B &#39; &#x21;"), "A & B ' !", "entity decoding");
  eq(normalizeQuery("  KESARIYA   SONGS "), "kesariya songs", "query normalization");
  ok(generateAlternativeQueries("kesariya").includes("kesariya song"), "short query gets song variant");
  ok(generateAlternativeQueries("kesariya songs").includes("kesariya"), "song suffix is removed");
});


Deno.test("search-music handler validates request shape before contacting providers", async () => {
  const options = await handler(new Request("https://edge.test/search", { method: "OPTIONS" }));
  eq(options.status, 200, "CORS preflight");
  const empty = await handler(new Request("https://edge.test/search", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "   " }),
  }));
  eq(empty.status, 400, "empty query");
  const tooLong = await handler(new Request("https://edge.test/search", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "x".repeat(10000) }),
  }));
  eq(tooLong.status, 400, "oversized query");
});
