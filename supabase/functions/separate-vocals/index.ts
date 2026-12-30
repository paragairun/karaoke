// =============================================================================
// separate-vocals — Supabase Edge Function
// =============================================================================
// CHANGELOG
// v1 — Warmup only. Browser called Modal directly for actual separation,
//      with MODAL_API_KEY hardcoded in client-side JS (useVocalSeparation.ts)
//      — visible to anyone via dev tools/view-source. Also meant every
//      unique browser paid Modal's GPU cost separately for the same song,
//      even if thousands of other users had already sung it.
//
// v2 — Added the `separate` action. This is now the ONLY path for
//      running vocal separation — the browser never talks to Modal directly.
//   - Modal's API key lives only here (server-side), never shipped to
//     the client.
//   - Checks Supabase Storage (bucket: separated-audio) for existing
//     {trackId}/instrumental.mp3 + vocals.mp3 BEFORE calling Modal.
//     Storage is a GLOBAL cache shared by every user — the first person to
//     sing a song pays the Modal GPU cost, everyone after gets an instant
//     Storage URL. This replaces the old per-browser IndexedDB cache
//     (audioCache.ts), which only ever benefited the same device replaying
//     the same song.
//   - On a cache miss: calls Modal, downloads both stems server-side,
//     uploads them to Storage, returns the new public Storage URLs.
//   - Response shape kept identical to the old client-side flow
//     ({ instrumentalUrl, vocalsUrl, fromCache }) so Sing.tsx/PartyStage.tsx
//     need minimal changes.
// v3 — reference melody. Modal now also returns pitch_url (a
//      ~70 KB pitch contour computed once per song); it is stored as
//      {trackId}/pitch.json next to the stems and returned as pitchUrl.
//      Cache hits on songs stored before this existed start a background
//      backfill (Modal /pitch-by-url, background tier) and return without
//      pitchUrl; the browser then uses live detection for that play.
//      Melody failures never affect the stems.
//
// v4 — background jobs (option B), for songs of any length.
//      The synchronous path has to answer within Supabase's 150 s response
//      limit; a 26-min song needed 149.5 s on Modal alone and failed (this
//      function gave up at 120 s, discarding the finished result).
//      - separate {async:true}: cache hit -> URLs as before. Miss -> claim the
//        song with {trackId}/job.json (written only if absent, so concurrent
//        requests share one job), create one-time signed upload URLs for its
//        three files, start Modal POST /jobs, reply {status:'processing'}.
//      - status {trackId}: files present -> done + URLs; job running ->
//        processing; job failed/expired/stale (>15 min) -> failed + reason.
//      - Modal uploads straight to Storage (no Modal->edge->Storage double
//        transfer) via the signed URLs; it is never given a Supabase key.
//      - separate WITHOUT async: unchanged synchronous path, so older app
//        versions keep working whatever the deploy order.
// v5 — shared per-song lyrics. lyrics-get returns the stored
//      {trackId}/lyrics.json; lyrics-save {trackId, lrclibId} fetches that
//      record from LRCLIB itself and stores it (first save wins), so every
//      user gets the same lyrics and a wrong match can be fixed once.
// v6 — lyrics-refresh {trackId, lrclibId}: replaces a song's stored
//      lyrics with a newly chosen LRCLIB record (for lyrics stored before the
//      selection logic improved). Signed-in users only; the replaced record is
//      kept as {trackId}/lyrics.prev.json; text always comes from LRCLIB.
// v7 — audio on the Oracle media server. Supabase's free 1 GB could
//      hold ~125 songs; the two MP3s now live at
//      https://media.karaokeparty.in/audio/{trackId}/{instrumental,vocals}.mp3
//      while pitch.json, lyrics and job markers stay in Supabase Storage.
//      - Turned on by the Edge Function secret MEDIA_UPLOAD_SECRET (the same
//        value the VM uses). Without it this behaves exactly like v6.
//      - Cache check: one POST /api/exists to the media server plus the usual
//        Supabase folder listing (pitch.json, and songs not yet migrated —
//        those keep playing from Supabase until the migration moves them).
//      - New songs: Modal gets HMAC-signed media upload URLs (valid 2 h) for
//        the MP3s and a Supabase signed URL for pitch.json. If the media
//        server is down or low on disk (GET /api/health), new songs go to
//        Supabase as before and the next migration run moves them.
// v8 — CURRENT: two fixes from production logs.
//      - status: a finished job is checked against storage ONE MORE TIME
//        before being called a failure. The first check (list files) runs
//        before asking Modal for the job state; if the last file landed in
//        between, a successful job was reported as "ended 'done' without
//        files" and the user saw a failure.
//      - When MEDIA_UPLOAD_SECRET is not visible to this function, the log
//        now says so (once per instance) instead of silently using Supabase.
// =============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Warmup only targets the FAST (A10G) tier -- that's the one live users
// actually wait on (solo singing, first party song). The BACKGROUND (T4)
// tier used for silent party pre-separation warms up naturally on its
// first real call; no need to proactively ping it.
const MODAL_URL_FAST = "https://ajparag--vocal-separator-v3-vocalseparatorfast-ui.modal.run";
const MODAL_URL_BACKGROUND = "https://ajparag--vocal-separator-v3-vocalseparatorbackground-ui.modal.run";
// Modal Web Endpoints authenticate with a workspace Proxy Token pair.
// Keep both values in Supabase Edge Function secrets; never expose them to clients.
function modalAuthHeaders(): Record<string, string> {
  const tokenId = Deno.env.get("MODAL_TOKEN_ID")?.trim();
  const tokenSecret = Deno.env.get("MODAL_TOKEN_SECRET")?.trim();
  const appApiKey = Deno.env.get("API_KEY")?.trim();
  if (!tokenId || !tokenSecret) {
    throw new Error("MODAL_TOKEN_ID and MODAL_TOKEN_SECRET secrets must both be configured");
  }
  if (!appApiKey) {
    throw new Error("API_KEY secret must be configured for Modal app authentication");
  }
  return {
    "Modal-Key": tokenId,
    "Modal-Secret": tokenSecret,
    "x-api-key": appApiKey,
  };
}

const STORAGE_BUCKET = "separated-audio";

// ─── Oracle media server (audio files) ───────────────────────────────────
const MEDIA_BASE = "https://media.karaokeparty.in";
const MEDIA_URL_TTL_S = 2 * 60 * 60;     // same lifetime as Supabase signed upload URLs
const MEDIA_HEALTH_CACHE_MS = 30 * 1000;
const MEDIA_TIMEOUT_MS = 4000;
type MediaFile = "instrumental.mp3" | "vocals.mp3";

const mediaSecret = () => Deno.env.get("MEDIA_UPLOAD_SECRET") || "";
const mediaEnabled = () => mediaSecret().length > 0;
const mediaAudioUrl = (trackId: string, file: MediaFile) => `${MEDIA_BASE}/audio/${trackId}/${file}`;

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Signed PUT/DELETE URL for one file; the VM checks
// sig = HMAC-SHA256(secret, "<METHOD>\n<trackId>/<file>\n<exp>").
async function signedMediaUrl(method: "PUT" | "DELETE", trackId: string, file: MediaFile): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + MEDIA_URL_TTL_S;
  const sig = await hmacHex(mediaSecret(), `${method}\n${trackId}/${file}\n${exp}`);
  return `${MEDIA_BASE}/api/upload/${trackId}/${file}?exp=${exp}&sig=${sig}`;
}

// Is the media server up with disk to spare? Cached briefly per edge instance.
let mediaHealth = { ok: false, ts: 0 };
let warnedNoSecret = false;
async function mediaUsable(): Promise<boolean> {
  if (!mediaEnabled()) {
    if (!warnedNoSecret) {
      warnedNoSecret = true;
      console.warn("[separate-vocals] MEDIA_UPLOAD_SECRET is not set for this function — audio goes to Supabase Storage");
    }
    return false;
  }
  if (Date.now() - mediaHealth.ts < MEDIA_HEALTH_CACHE_MS) return mediaHealth.ok;
  let ok = false;
  try {
    const r = await fetch(`${MEDIA_BASE}/api/health`, { signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    ok = r.ok && (await r.json())?.ok === true;
  } catch (e) {
    console.warn("[separate-vocals] Media server health check failed:", e instanceof Error ? e.message : e);
  }
  if (!ok) console.warn("[separate-vocals] Media server not usable — new songs go to Supabase Storage");
  mediaHealth = { ok, ts: Date.now() };
  return ok;
}

// Which of these tracks have both MP3s on the media server. null = couldn't ask.
async function mediaReadyIds(trackIds: string[]): Promise<Set<string> | null> {
  if (!mediaEnabled() || trackIds.length === 0) return new Set();
  try {
    const r = await fetch(`${MEDIA_BASE}/api/exists`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: trackIds }),
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
    });
    if (!r.ok) return null;
    const ready = (await r.json())?.ready;
    return new Set(Array.isArray(ready) ? ready.filter((x: unknown) => typeof x === "string") : []);
  } catch (e) {
    console.warn("[separate-vocals] Media exists check failed:", e instanceof Error ? e.message : e);
    return null;
  }
}

async function putToMedia(trackId: string, file: MediaFile, bytes: Uint8Array): Promise<boolean> {
  try {
    const r = await fetch(await signedMediaUrl("PUT", trackId, file), {
      method: "PUT",
      headers: { "Content-Type": "audio/mpeg" },
      body: new Uint8Array(bytes),   // plain ArrayBuffer-backed copy (BodyInit typing)
      signal: AbortSignal.timeout(120000),
    });
    if (!r.ok) console.error(`[separate-vocals] Media upload ${trackId}/${file} failed: ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
    return r.ok;
  } catch (e) {
    console.error(`[separate-vocals] Media upload ${trackId}/${file} exception:`, e);
    return false;
  }
}

async function deleteFromMedia(trackId: string, file: MediaFile) {
  await fetch(await signedMediaUrl("DELETE", trackId, file), { method: "DELETE", signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) })
    .then((r) => r.body?.cancel())
    .catch(() => {});
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────

// Converts a Uint8Array to a base64 string WITHOUT spreading it into
// String.fromCharCode's arguments. Spreading (...bytes) blows the JS
// engine's call stack for anything beyond ~65,000 elements — an MP3 file
// is several million bytes, so the naive version would throw
// "RangeError: Maximum call stack size exceeded" every time this fallback
// path actually ran, defeating its entire purpose (never blocking the user).
// Chunking at 8192 bytes keeps every fromCharCode call well under any
// engine's argument-count limit.
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Validates a trackId before it's ever used to build a Storage path.
// Current call sites (Index.tsx, Sing.tsx, PartyStage.tsx) always pass a
// clean ID from search results — but useVocalSeparation.ts's cacheKey
// falls back to the raw audioUrl if trackId is ever omitted, which would
// otherwise get interpolated straight into a Storage path (slashes and
// query params would create a broken nested folder structure). This is
// the server-side backstop against that, regardless of what the client
// does or doesn't send.
export function isValidTrackId(trackId: string): boolean {
  if (!trackId || trackId.length === 0 || trackId.length > 200) return false;
  // Alphanumeric plus the handful of separator characters real track IDs
  // use (JioSaavn hashes, Gaana numeric IDs, YouTube video IDs) — no
  // slashes, no query characters, no path traversal sequences.
  return /^[A-Za-z0-9_-]+$/.test(trackId);
}

// ─── Storage helpers ────────────────────────────────────────────────────────

export function storagePaths(trackId: string) {
  return {
    instrumental: `${trackId}/instrumental.mp3`,
    vocals: `${trackId}/vocals.mp3`,
    // Reference melody (pitch contour) computed on Modal at separation time.
    // Optional: songs without it fall back to live detection in the browser.
    pitch: `${trackId}/pitch.json`,
    // Background-job marker (option B): who is separating this song, since when.
    job: `${trackId}/job.json`,
    // Chosen lyrics for this song (LRCLIB record), shared by every user.
    lyrics: `${trackId}/lyrics.json`,
    // The record a lyrics-refresh replaced (one level of undo).
    lyricsPrev: `${trackId}/lyrics.prev.json`,
  };
}

type StemUrls = { instrumentalUrl: string; vocalsUrl: string; pitchUrl?: string };

export function publicUrl(supabaseUrl: string, path: string): string {
  return `${supabaseUrl}/storage/v1/object/public/${STORAGE_BUCKET}/${path}`;
}

// Checks whether both stems already exist for this track: on the media server
// first, else (songs not migrated yet, or stored while the media server was
// down) in Supabase Storage. The Supabase folder listing also tells us whether
// the melody (pitch.json) exists. Both checks run in parallel.
async function checkStorageCache(
  admin: ReturnType<typeof createClient>,
  trackId: string,
): Promise<StemUrls | null> {
  // Audio stems may have migrated to the media server, but pitch.json
  // deliberately remains in Supabase Storage. Always inspect the Storage
  // folder even on a media hit; otherwise migrated songs lose their reference
  // melody and fall back to live vocal detection.
  const [onMedia, { data: listing }] = await Promise.all([
    mediaReadyIds([trackId]),
    admin.storage.from(STORAGE_BUCKET).list(trackId),
  ]);
  const names = new Set((listing ?? []).map((f) => f.name));
  const hasSupabaseStems = names.has("instrumental.mp3") && names.has("vocals.mp3");
  const hasMediaStems = !!onMedia?.has(trackId);
  if (!hasMediaStems && !hasSupabaseStems) return null;

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const paths = storagePaths(trackId);
  const pitch = names.has("pitch.json")
    ? { pitchUrl: publicUrl(supabaseUrl, paths.pitch) }
    : {};

  if (hasMediaStems) {
    return {
      instrumentalUrl: mediaAudioUrl(trackId, "instrumental.mp3"),
      vocalsUrl: mediaAudioUrl(trackId, "vocals.mp3"),
      ...pitch,
    };
  }

  return {
    instrumentalUrl: publicUrl(supabaseUrl, paths.instrumental),
    vocalsUrl: publicUrl(supabaseUrl, paths.vocals),
    ...pitch,
  };
}

// Stores the melody. Best-effort and separate from the stems: a failure
// here never affects the stems, the song just scores with live detection.
async function uploadPitch(
  admin: ReturnType<typeof createClient>,
  trackId: string,
  pitchBytes: Uint8Array,
): Promise<string | undefined> {
  const path = storagePaths(trackId).pitch;
  const { error } = await admin.storage.from(STORAGE_BUCKET).upload(path, pitchBytes, {
    contentType: "application/json",
    upsert: true,
  });
  if (error) {
    console.error("[separate-vocals] Pitch upload failed:", error);
    return undefined;
  }
  return publicUrl(Deno.env.get("SUPABASE_URL")!, path);
}

// Melody for a song cached before pitch.json existed. Runs in the background
// (the user gets the stems immediately and that play uses live detection),
// on the background tier, at most once per song per edge instance.
const backfillsInFlight = new Set<string>();
async function backfillPitch(admin: ReturnType<typeof createClient>, trackId: string, vocalsUrl: string) {
  if (backfillsInFlight.has(trackId)) return;
  backfillsInFlight.add(trackId);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${MODAL_URL_BACKGROUND}/pitch-by-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...modalAuthHeaders() },
      body: JSON.stringify({ audio_url: vocalsUrl }),
      signal: AbortSignal.timeout(180000),
    });
    if (!resp.ok) {
      console.error(`[separate-vocals] Pitch backfill failed for ${trackId}: ${resp.status}`);
      return;
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const url = await uploadPitch(admin, trackId, bytes);
    console.log(`[separate-vocals] Pitch backfill ${url ? "stored" : "not stored"} for ${trackId} in ${Date.now() - t0}ms (${Math.round(bytes.length / 1024)}KB)`);
  } catch (e) {
    console.error(`[separate-vocals] Pitch backfill exception for ${trackId}:`, e);
  } finally {
    backfillsInFlight.delete(trackId);
  }
}

// Keeps a background task alive after the response is sent (Supabase Edge
// Runtime's EdgeRuntime.waitUntil); plain fire-and-forget where unavailable.
function runInBackground(task: Promise<unknown>) {
  const rt = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(task);
  else task.catch(() => {});
}

// Uploads both stems (synchronous path): to the media server when it is
// usable, otherwise to Supabase Storage. Best-effort — if this fails, the
// caller returns the bytes inline so the user isn't blocked; the song just
// won't be cached for next time.
async function uploadToStorageCache(
  admin: ReturnType<typeof createClient>,
  trackId: string,
  instrumentalBytes: Uint8Array,
  vocalsBytes: Uint8Array,
): Promise<StemUrls | null> {
  const paths = storagePaths(trackId);
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

  if (vocalsBytes.length > 0 && await mediaUsable()) {
    // vocals first, instrumental last: "both present" is the done signal.
    const vocOk = await putToMedia(trackId, "vocals.mp3", vocalsBytes);
    const instOk = vocOk && await putToMedia(trackId, "instrumental.mp3", instrumentalBytes);
    if (vocOk && instOk) {
      return {
        instrumentalUrl: mediaAudioUrl(trackId, "instrumental.mp3"),
        vocalsUrl: mediaAudioUrl(trackId, "vocals.mp3"),
      };
    }
    if (vocOk) await deleteFromMedia(trackId, "vocals.mp3");   // no orphan half-pairs
    console.warn("[separate-vocals] Media upload failed — falling back to Supabase Storage");
  }

  try {
    const [instRes, vocRes] = await Promise.all([
      admin.storage.from(STORAGE_BUCKET).upload(paths.instrumental, instrumentalBytes, {
        contentType: "audio/mpeg",
        upsert: true,
      }),
      admin.storage.from(STORAGE_BUCKET).upload(paths.vocals, vocalsBytes, {
        contentType: "audio/mpeg",
        upsert: true,
      }),
    ]);

    if (instRes.error || vocRes.error) {
      console.error("[separate-vocals] Storage upload failed:", instRes.error, vocRes.error);
      // Clean up whichever upload DID succeed — otherwise it sits in Storage
      // forever as an orphan (checkStorageCache requires both files present
      // to count as a hit, so a lone instrumental.mp3 is permanently unused
      // dead weight, just quietly costing storage space).
      if (!instRes.error) await admin.storage.from(STORAGE_BUCKET).remove([paths.instrumental]).catch(() => {});
      if (!vocRes.error) await admin.storage.from(STORAGE_BUCKET).remove([paths.vocals]).catch(() => {});
      return null;
    }

    return {
      instrumentalUrl: publicUrl(supabaseUrl, paths.instrumental),
      vocalsUrl: publicUrl(supabaseUrl, paths.vocals),
    };
  } catch (e) {
    console.error("[separate-vocals] Storage upload exception:", e);
    return null;
  }
}

// ─── Modal call ───────────────────────────────────────────────────────────

async function callModal(
  audioUrl: string,
  tier: "fast" | "background",
): Promise<{ instrumentalBytes: Uint8Array; vocalsBytes: Uint8Array; pitchBytes: Uint8Array | null } | null> {
  const modalBase = tier === "background" ? MODAL_URL_BACKGROUND : MODAL_URL_FAST;

  console.log(`[separate-vocals] Calling Modal (${tier}):`, audioUrl.slice(0, 80));
  const t0 = Date.now();

  const resp = await fetch(`${modalBase}/separate-by-url`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...modalAuthHeaders() },
    body: JSON.stringify({ audio_url: audioUrl }),
    signal: AbortSignal.timeout(120000), // 2 min — separation itself takes ~20-50s
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    console.error(`[separate-vocals] Modal error: ${resp.status} ${errText.slice(0, 200)}`);
    return null;
  }

  const result = await resp.json();
  const instPath = result?.instrumental_url;
  const vocPath = result?.vocal_url;
  const pitchPath = result?.pitch_url;
  if (!instPath) {
    console.error("[separate-vocals] No instrumental_url in Modal response");
    return null;
  }

  console.log(`[separate-vocals] Modal separation done in ${Date.now() - t0}ms, downloading stems...`);

  // Modal's response paths are relative to Modal's own domain — fetch the
  // actual file bytes from there so we can re-upload to Supabase Storage.
  const [instResp, vocResp, pitchResp] = await Promise.all([
    fetch(`${modalBase}${instPath}`, { headers: { ...modalAuthHeaders() } }),
    vocPath
      ? fetch(`${modalBase}${vocPath}`, { headers: { ...modalAuthHeaders() } })
      : Promise.resolve(null),
    pitchPath
      ? fetch(`${modalBase}${pitchPath}`, { headers: { ...modalAuthHeaders() } }).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (!instResp.ok) {
    console.error("[separate-vocals] Failed to download instrumental from Modal:", instResp.status);
    return null;
  }

  const instrumentalBytes = new Uint8Array(await instResp.arrayBuffer());
  const vocalsBytes = vocResp && vocResp.ok
    ? new Uint8Array(await vocResp.arrayBuffer())
    : new Uint8Array(0);

  const pitchBytes = pitchResp && pitchResp.ok ? new Uint8Array(await pitchResp.arrayBuffer()) : null;

  console.log(`[separate-vocals] Downloaded stems: inst=${Math.round(instrumentalBytes.length / 1024)}KB vocals=${Math.round(vocalsBytes.length / 1024)}KB pitch=${pitchBytes ? Math.round(pitchBytes.length / 1024) + "KB" : "none"}`);

  return { instrumentalBytes, vocalsBytes, pitchBytes };
}

// ─── Background jobs (option B) ─────────────────────────────────────────────

const JOB_STALE_MS = 15 * 60 * 1000;   // Modal's own call limit is 10 min; past 15 min a job is dead

type JobMarker = { callId: string | null; tier: "fast" | "background"; startedAt: number };

async function readJob(admin: ReturnType<typeof createClient>, trackId: string): Promise<JobMarker | null> {
  const { data, error } = await admin.storage.from(STORAGE_BUCKET).download(storagePaths(trackId).job);
  if (error || !data) return null;
  try {
    const j = JSON.parse(await data.text());
    return typeof j?.startedAt === "number" ? j as JobMarker : null;
  } catch {
    return null;
  }
}

// upsert=false is the claim: it fails if another request already claimed the song.
async function writeJob(admin: ReturnType<typeof createClient>, trackId: string, job: JobMarker, upsert: boolean): Promise<boolean> {
  const body = new TextEncoder().encode(JSON.stringify(job));
  const { error } = await admin.storage.from(STORAGE_BUCKET).upload(storagePaths(trackId).job, body, {
    contentType: "application/json",
    upsert,
  });
  return !error;
}

async function removeJob(admin: ReturnType<typeof createClient>, trackId: string) {
  await admin.storage.from(STORAGE_BUCKET).remove([storagePaths(trackId).job]).catch(() => {});
}

export const isStale = (job: JobMarker) => Date.now() - job.startedAt > JOB_STALE_MS;

// One-time upload URLs for the job: MP3s to the media server when it is
// usable (else Supabase), the melody always to Supabase.
async function createUploadUrls(admin: ReturnType<typeof createClient>, trackId: string) {
  const paths = storagePaths(trackId);
  const toMedia = await mediaUsable();
  const out: Record<string, string> = {};
  for (const key of ["instrumental", "vocals", "pitch"] as const) {
    if (toMedia && key !== "pitch") {
      out[key] = await signedMediaUrl("PUT", trackId, `${key}.mp3`);
      continue;
    }
    const { data, error } = await admin.storage.from(STORAGE_BUCKET).createSignedUploadUrl(paths[key], { upsert: true });
    if (error || !data?.signedUrl) throw new Error(`could not create upload URL for ${key}: ${error?.message ?? "no URL"}`);
    out[key] = data.signedUrl;
  }
  console.log(`[separate-vocals] Upload targets for ${trackId}: audio -> ${toMedia ? "media server" : "Supabase"}, melody -> Supabase`);
  return out;
}

// Claims the song and starts a Modal job, or joins the job already running.
async function startOrJoinJob(
  admin: ReturnType<typeof createClient>,
  trackId: string,
  audioUrl: string,
  tier: "fast" | "background",
): Promise<{ started: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const claimed = await writeJob(admin, trackId, { callId: null, tier, startedAt: Date.now() }, false);
    if (!claimed) {
      const existing = await readJob(admin, trackId);
      if (existing && !isStale(existing)) return { started: false };       // join the running job
      await removeJob(admin, trackId);                                       // dead or unreadable marker
      continue;
    }
    try {
      const uploads = await createUploadUrls(admin, trackId);
      const modalBase = tier === "background" ? MODAL_URL_BACKGROUND : MODAL_URL_FAST;
      const resp = await fetch(`${modalBase}/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...modalAuthHeaders() },
        body: JSON.stringify({ audio_url: audioUrl, uploads, apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? null }),
        signal: AbortSignal.timeout(90000),   // covers a Modal cold start; the job itself runs in the background
      });
      if (!resp.ok) throw new Error(`Modal /jobs ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 200)}`);
      const { call_id } = await resp.json();
      if (typeof call_id !== "string") throw new Error("Modal /jobs returned no call_id");
      await writeJob(admin, trackId, { callId: call_id, tier, startedAt: Date.now() }, true);
      console.log(`[separate-vocals] Job ${call_id} started for ${trackId} (${tier})`);
      return { started: true };
    } catch (e) {
      await removeJob(admin, trackId);   // release the claim so a retry can start fresh
      throw e;
    }
  }
  throw new Error("could not claim the song for separation");
}

async function modalJobState(job: JobMarker): Promise<{ state: string; error?: string }> {
  const modalBase = job.tier === "background" ? MODAL_URL_BACKGROUND : MODAL_URL_FAST;
  const resp = await fetch(`${modalBase}/jobs/${job.callId}`, {
    headers: { ...modalAuthHeaders() },
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) return { state: "unknown", error: `Modal status ${resp.status}` };
  return await resp.json();
}

// ─── Shared per-song lyrics (lyrics-get / lyrics-save) ─────────────────────
// The app saves which LRCLIB record it chose for a song; this function fetches
// that record from LRCLIB itself and stores it, so no lyric text sent from a
// browser is ever stored. First save wins (never overwritten automatically);
// fix a wrong match by editing or deleting {trackId}/lyrics.json in Storage.

const LYRICS_MAX_BYTES = 300_000;

async function getStoredLyrics(admin: ReturnType<typeof createClient>, trackId: string) {
  const { data, error } = await admin.storage.from(STORAGE_BUCKET).download(storagePaths(trackId).lyrics);
  if (error || !data) return null;
  try {
    const rec = JSON.parse(await data.text());
    return rec && (typeof rec.syncedLyrics === "string" || typeof rec.plainLyrics === "string") ? rec : null;
  } catch {
    return null;
  }
}

// Fetches an LRCLIB record by id and keeps only the fields we store.
async function fetchLrclibRecord(lrclibId: number) {
  const resp = await fetch(`https://lrclib.net/api/get/${lrclibId}`, {
    headers: { "User-Agent": "KaraokeParty (https://karaokeparty.in)" },
    signal: AbortSignal.timeout(10000),
  });
  if (!resp.ok) return { record: null, reason: `LRCLIB ${resp.status}` };
  const r = await resp.json();
  if (r?.id !== lrclibId || (typeof r.syncedLyrics !== "string" && typeof r.plainLyrics !== "string")) {
    return { record: null, reason: "LRCLIB record has no lyrics" };
  }
  return {
    record: {
      v: 1, id: r.id, trackName: r.trackName ?? null, artistName: r.artistName ?? null, albumName: r.albumName ?? null,
      duration: typeof r.duration === "number" ? r.duration : null,
      syncedLyrics: typeof r.syncedLyrics === "string" ? r.syncedLyrics : null,
      plainLyrics: typeof r.plainLyrics === "string" ? r.plainLyrics : null,
      savedAt: new Date().toISOString(),
    },
    reason: "",
  };
}

async function putJson(admin: ReturnType<typeof createClient>, path: string, value: unknown, upsert: boolean) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length > LYRICS_MAX_BYTES) return { ok: false, reason: "too large" };
  const { error } = await admin.storage.from(STORAGE_BUCKET).upload(path, bytes, { contentType: "application/json", upsert });
  return error ? { ok: false, reason: error.message } : { ok: true, reason: "" };
}

async function saveLyricsFromLrclib(admin: ReturnType<typeof createClient>, trackId: string, lrclibId: number) {
  if (await getStoredLyrics(admin, trackId)) return { saved: false, reason: "already stored" };
  const { record, reason } = await fetchLrclibRecord(lrclibId);
  if (!record) return { saved: false, reason };
  const put = await putJson(admin, storagePaths(trackId).lyrics, record, false);   // first save wins
  return put.ok ? { saved: true } : { saved: false, reason: put.reason === "too large" ? "too large" : "already stored" };
}

// Replaces a song's stored lyrics with a newly chosen LRCLIB record (the app
// re-ran its selection, skipping all caches). Signed-in users only; the
// replaced record is kept as lyrics.prev.json so a bad refresh can be undone.
async function refreshLyricsFromLrclib(admin: ReturnType<typeof createClient>, trackId: string, lrclibId: number, userId: string) {
  const current = await getStoredLyrics(admin, trackId);
  if (current?.id === lrclibId) return { replaced: false, reason: "same" };
  const { record, reason } = await fetchLrclibRecord(lrclibId);
  if (!record) return { replaced: false, reason };
  if (current) {
    const backup = await putJson(admin, storagePaths(trackId).lyricsPrev, { ...current, replacedAt: new Date().toISOString(), replacedBy: userId }, true);
    if (!backup.ok) return { replaced: false, reason: `backup failed: ${backup.reason}` };
  }
  const put = await putJson(admin, storagePaths(trackId).lyrics, { ...record, refreshedBy: userId }, true);
  return put.ok ? { replaced: true, previous: current?.id ?? null } : { replaced: false, reason: put.reason };
}

// ─── Handler ──────────────────────────────────────────────────────────────

export async function handler(req: Request) {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const { action } = body;

    // ── Warmup (unchanged from v1) ──────────────────────────────────────────
    if (action === "warmup") {
      console.log("[separate-vocals] Warmup ping");
      try {
        const resp = await fetch(`${MODAL_URL_FAST}/`, {
          signal: AbortSignal.timeout(45000),
          headers: { ...modalAuthHeaders() },
        });
        console.log("[separate-vocals] Warmup status:", resp.status);
        return json({ ready: resp.ok });
      } catch (e) {
        console.warn("[separate-vocals] Warmup failed (non-critical):", e);
        return json({ ready: false });
      }
    }

    // ── Cache-only lookup for Ready Most Played cards ─────────────────────
    // Never starts Modal and does not need a catalogue source URL.
    if (action === "cached") {
      const trackId = body.trackId as string | undefined;
      if (!trackId || !isValidTrackId(trackId)) return json({ error: "Invalid trackId" }, 400);
      const admin = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      );
      const cached = await checkStorageCache(admin, trackId);
      if (!cached) return json({ ready: false });
      if (!cached.pitchUrl) runInBackground(backfillPitch(admin, trackId, cached.vocalsUrl));
      console.log("[separate-vocals] Cache-only HIT for Most Played track", trackId);
      return json({ ...cached, ready: true, fromCache: true });
    }

    // ── Separate — the new global-cache-aware flow ─────────────────────────
    if (action === "separate") {
      const audioUrl = body.audioUrl as string | undefined;
      const trackId = body.trackId as string | undefined;
      const tier = (body.tier === "background" ? "background" : "fast") as "fast" | "background";

      if (!audioUrl || !trackId) {
        return json({ error: "audioUrl and trackId are required" }, 400);
      }
      if (!isValidTrackId(trackId)) {
        console.error("[separate-vocals] Rejected invalid trackId:", trackId.slice(0, 100));
        return json({ error: "Invalid trackId format" }, 400);
      }

      const admin = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      );

      // 1. Check the global Storage cache first
      const cached = await checkStorageCache(admin, trackId);
      if (cached && body.async === true) {
        if (!cached.pitchUrl) runInBackground(backfillPitch(admin, trackId, cached.vocalsUrl));
        return json({ ...cached, fromCache: true, status: "done" });
      }
      // Background job (option B): reply at once, the app polls `status`.
      if (body.async === true) {
        const { started } = await startOrJoinJob(admin, trackId, audioUrl, tier);
        return json({ status: "processing", started });
      }
      if (cached) {
        console.log("[separate-vocals] Storage cache HIT for", trackId, cached.pitchUrl ? "(with melody)" : "(no melody yet — backfilling)");
        if (!cached.pitchUrl) runInBackground(backfillPitch(admin, trackId, cached.vocalsUrl));
        return json({ ...cached, fromCache: true });
      }

      console.log("[separate-vocals] Storage cache MISS for", trackId, "— calling Modal");

      // 2. Cache miss — call Modal, download stems server-side
      const stems = await callModal(audioUrl, tier);
      if (!stems) {
        return json({ error: "Vocal separation failed" }, 502);
      }

      // 3. Upload to Storage for every future user of this song
      const uploaded = await uploadToStorageCache(admin, trackId, stems.instrumentalBytes, stems.vocalsBytes);

      if (uploaded) {
        const pitchUrl = stems.pitchBytes ? await uploadPitch(admin, trackId, stems.pitchBytes) : undefined;
        return json({ ...uploaded, ...(pitchUrl ? { pitchUrl } : {}), fromCache: false });
      }

      // Storage upload failed (rare) — fall back to returning the raw bytes
      // as data URLs so the user isn't blocked, just not cached for next time.
      console.warn("[separate-vocals] Storage upload failed, returning inline data URLs as fallback");
      const instB64 = bytesToBase64(stems.instrumentalBytes);
      const vocB64 = stems.vocalsBytes.length > 0 ? bytesToBase64(stems.vocalsBytes) : null;
      return json({
        instrumentalUrl: `data:audio/mpeg;base64,${instB64}`,
        vocalsUrl: vocB64 ? `data:audio/mpeg;base64,${vocB64}` : undefined,
        fromCache: false,
      });
    }

    // ── Shared per-song lyrics ─────────────────────────────────────────────
    if (action === "lyrics-get" || action === "lyrics-save" || action === "lyrics-refresh") {
      const trackId = body.trackId as string | undefined;
      if (!trackId || !isValidTrackId(trackId)) return json({ error: "Invalid trackId" }, 400);
      const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      if (action === "lyrics-get") return json({ record: await getStoredLyrics(admin, trackId) });
      const lrclibId = body.lrclibId;
      if (!Number.isInteger(lrclibId) || lrclibId <= 0) return json({ error: "Invalid lrclibId" }, 400);
      if (action === "lyrics-refresh") {
        // Signed-in users only: the app sends the user's access token. A guest
        // request carries the public anon key, which has no user -> 401.
        const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
        const { data: auth } = token ? await admin.auth.getUser(token) : { data: { user: null } };
        if (!auth?.user) return json({ error: "Sign in to update lyrics for everyone" }, 401);
        const result = await refreshLyricsFromLrclib(admin, trackId, lrclibId, auth.user.id);
        console.log(`[separate-vocals] lyrics-refresh ${trackId} <- LRCLIB ${lrclibId} by ${auth.user.id}: ${result.replaced ? `replaced (was ${result.previous})` : result.reason}`);
        return json(result);
      }
      const result = await saveLyricsFromLrclib(admin, trackId, lrclibId);
      console.log(`[separate-vocals] lyrics-save ${trackId} <- LRCLIB ${lrclibId}: ${result.saved ? "stored" : result.reason}`);
      return json(result);
    }

    // ── Status of a background job (option B) ──────────────────────────────
    if (action === "status") {
      const trackId = body.trackId as string | undefined;
      if (!trackId || !isValidTrackId(trackId)) return json({ error: "Invalid trackId" }, 400);
      const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

      const done = await checkStorageCache(admin, trackId);
      if (done) {
        runInBackground(removeJob(admin, trackId));
        return json({ ...done, fromCache: false, status: "done" });
      }
      const job = await readJob(admin, trackId);
      if (!job) return json({ status: "unknown" });   // no job: the app should call `separate` again
      if (isStale(job)) {
        await removeJob(admin, trackId);
        return json({ status: "failed", error: "Separation took too long and was abandoned" });
      }
      if (!job.callId) return json({ status: "processing" });   // claimed, Modal call being started
      const st = await modalJobState(job);
      if (st.state === "running" || st.state === "unknown") return json({ status: "processing" });
      // The job has ended. Its last upload may have landed after the check at
      // the top of this action, so look once more before calling it a failure.
      const late = await checkStorageCache(admin, trackId);
      if (late) {
        runInBackground(removeJob(admin, trackId));
        return json({ ...late, fromCache: false, status: "done" });
      }
      // done/failed/expired but the files aren't in Storage: the job didn't deliver
      await removeJob(admin, trackId);
      console.error(`[separate-vocals] Job ${job.callId} for ${trackId} ended '${st.state}' without files: ${st.error ?? ""}`);
      return json({ status: "failed", error: st.error ?? `Separation ${st.state} without results` });
    }

    return json({ error: `Unknown action: ${action}` }, 400);

  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[separate-vocals] Error:", msg);
    return json({ error: msg }, 500);
  }
}

// Keep the Supabase Edge Function entry point inert when imported by tests.
if (import.meta.main) serve(handler);
