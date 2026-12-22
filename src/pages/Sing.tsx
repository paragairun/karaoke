// =============================================================================
// Sing.tsx — Karaoke player page
// =============================================================================
// CHANGELOG
// v-lovable — Original. Many bugs, dead state, broken types.
// v2..v12 — Incremental patches: separation pipeline, scoring, caching,
//            party context, vocals guide, back guard, wake lock, etc.
// v13 — Full clean rewrite.
//   REMOVED (dead code):
//   - isSaving state (unused — scoreSaveStatus covers it)
//   - Input import (not used in render)
//   - Volume2/VolumeX imports (volume slider hidden on mobile, removed)
//   - AlertDialog imports (not used — exit confirm is inline overlay)
//   - Home import (unused)
//   - onKeyPress (deprecated) — not used
//   - getScoreColor (colour bars replaced by percentage text in new UI)
//   - handleVolumeChange / toggleMute (volume control removed from mobile UI)
//   - volume / isMuted state (removed with volume control)
//   FIXED:
//   - Track.source widened to 'saavn' | 'youtube' (Gaana returns 'saavn',
//     YouTube returns 'youtube' — was typed as literal 'saavn' only)
//   - scoreAccumulatorRef field names renamed pitch/rhythm/technique →
//     accuracy/flow/expression to match the new scoring pillars
//   - generateScoreCardImage updated to use new field names
//   - submitScoreToLeaderboard updated to use new field names
//   UI:
//   - New bottom panel: score hero centre, metrics left, rating right
//   - Vocals slider always in bottom panel (not in header)
//   - Header simplified: back, title, vocals toggle pill
//   - Score breakdown overlay updated: Accuracy/Flow/Expression labels
//   - Results screen: 4-button row (Home / Share / Leaderboard / Again)
// v14 — scoring rebuild (see src/lib/vocalScoring.ts).
//   - Removed this page's own 200ms score accumulator, its weights and its
//     copy of the scoring gate. The hook's SessionScorer is the only place
//     scores are computed; this page displays metrics and submits
//     finalizeSession(). Fixes the start of a song counting more than the end.
//   - Weights and grade thresholds come from vocalScoring.ts (one definition).
//   - Live Acc/Flow/Expr show the session values the final score uses; a
//     component with no data yet shows "–" instead of 0 or a default.
//   - playedSeconds sent with the score is real forward playback time, not
//     the playback position (seeking ahead no longer passes the server's
//     minimum-session check).
// v17 — CURRENT: scoring overlays → floating dialogs.
//   All three scoring overlays (results, exit-confirm, pause-checkpoint) were
//   full-screen (fixed inset-0). Now each is a floating Dialog with:
//   - Back arrow top-left (context-appropriate: Done/Back-to-stage, Keep
//     Singing, Continue)
//   - X close top-right
//   - max-w-md, rounded-2xl, max-h-90dvh with overflow-y-auto (Rule 4)
//   Single DialogPrimitive.Content template reused across all three (Rule 2).
// v18 — independent playback and microphone startup.
//   Playback no longer waits for microphone permission or analysis setup.
//   Microphone capture starts independently after the audio play request;
//   microphone denial/failure cannot block the backing track.
// v16 — mic-before-audio + vocals mute race fix.
//   FIXED:
//   - togglePlay() now awaits warmMicPermission() BEFORE audio.play(). This
//     calls getUserMedia and caches the stream before audio starts. On Android
//     WebView, acquiring the mic after audio is playing routes through the
//     voice-call path instead of the media path. startAnalysis() then picks up
//     the cached stream via requestMicrophone() (no second getUserMedia call).
//   - Vocals mute race: audio.play() returns a Promise; calling audio.pause()
//     before it resolves throws AbortError (swallowed), play() still resolves,
//     audio keeps playing. Fixed by tracking the in-flight Promise in
//     vocalsPlayPromiseRef and waiting for it to settle before pause().
// v15 — song tracking + separation failures.
//   - For a song picked from the search results (lib/songAttempts.ts), this
//     page records: page opened, stems ready (time since the click, cached or
//     fresh), separation failed (error), Try again, song started playing,
//     and leaving the page (while waiting / after a failure / ready / playing).
//   - The wait screen asks "Is the song loading OK?" after 30 s; the Yes/No
//     answer is recorded with the same pick.
//   - A failed separation now shows an error with "Try again" / "Pick another
//     song" on the wait screen. Before, this page never learned about the
//     failure (see useVocalSeparation v9) and the wait screen stayed forever.
//   - The proxy-audio fallback (test player mode) uses SUPABASE_URL from the
//     Supabase client; import.meta.env.VITE_SUPABASE_URL is empty in the
//     production build, so that URL pointed at karaokeparty.in itself.
// =============================================================================

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useNativeLaunchOptions } from "@/App";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Dialog, DialogPortal, DialogOverlay } from "@/components/ui/dialog";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ArrowLeft, Play, Pause, Mic, MicOff, RotateCcw, Search, Check, Loader2, Share2, X, Home, Trophy, RefreshCw, Save, Cast, Speaker } from "lucide-react";
import { SeparationWaitScreen, type LoadingFeedback } from "@/components/SeparationWaitScreen";
import { getSongAttempt, sendAttemptEvent, type SongAttempt } from "@/lib/songAttempts";
import { VocalsIcon } from "@/components/icons/VocalsIcon";
import { supabase, SUPABASE_URL } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useVocalsComparison } from "@/hooks/useVocalsComparison";
import { SCORE_WEIGHTS, ratingForScore, type RatingLetter } from "@/lib/vocalScoring";
import { useAuth } from "@/hooks/useAuth";
import { useTheme } from "@/hooks/useTheme";
import { useVocalSeparation, getInFlightSeparationStart, getModalWarmState, waitForWarmup } from "@/hooks/useVocalSeparation";
import { estimateSeparationSeconds } from "@/lib/separationEstimate";
import { fetchLyricsCached, refreshLyrics, parseDurationToSeconds, type LyricsResult } from "@/lib/lyricsClient";
import { splitGraphemes } from "@/lib/graphemes";
import { alignLyricsToVocals, activityFromContour, activityFromIntervals } from "@/lib/lyricsAlign";
import { analyzeVocalActivityFromBuffer, getLineSingingDuration, type VocalInterval } from "@/lib/vocalActivityAnalyzer";
import { useBackGuard, useBeforeUnloadGuard } from "@/hooks/useBackGuard";
import { useWakeLock } from "@/hooks/useWakeLock";
import { setMediaSession } from "@/lib/audioPermissions";

import { holdAutoReload } from "@/lib/appVersion";
import { setNativeCastMedia, openNativeCastDialog, addCastSessionListener, addCastErrorListener } from "@/lib/nativeCast";
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { probeNativeMic, startNativeLivePA, stopNativeLivePA, setNativeLivePAVolume, isBluetoothSpeakerConnected } from "@/lib/nativeMic";
import { Link } from "react-router-dom";
import { isNativeAudioPlatform, loadNativeAudio, playNativeAudio, pauseNativeAudio, seekNativeAudio, setNativeAudioVolumes, setNativeGuideEnabled, getNativeAudioStatus, addNativeAudioStateListener, addNativeAudioErrorListener, unloadNativeAudio, type NativeAudioStatus } from "@/lib/nativeAudio";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Track {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: string;
  source: 'saavn' | 'gaana' | 'youtube';
  audioUrl: string;
  album?: string;
  language?: string;
}

interface LyricLine {
  time: number;
  text: string;
  duration?: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const RATING_COLOR: Record<RatingLetter, string> = {
  L: 'text-score-perfect', S: 'text-score-perfect', A: 'text-score-great',
  B: 'text-score-good', C: 'text-score-ok', D: 'text-score-ok', F: 'text-score-miss',
};
function getRating(score: number): { letter: RatingLetter; color: string } {
  const letter = ratingForScore(score); // thresholds live in vocalScoring.ts
  return { letter, color: RATING_COLOR[letter] };
}

const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v)}%`);
const pctWeight = (w: number) => `${Math.round(w * 100)}%`;

// ── Vocal-section gate for scoring ───────────────────────────────────────────
// The live gate (referenceActive && isVoiceDetected) alone is not enough in
// song intros: referenceActive uses a sensitive 0.04 RMS threshold on the
// vocals stem, and separation bleed (instrumental leaking into the vocals
// stem) can exceed it, while the mic picks up the instrumental from the
// speakers -- so both flags can be true before anyone sings.
//
// Two extra conditions, applied together (AND, not either/or):
//   1. HARD FLOOR -- nothing counts before the first lyric line. The vocal
//      map must NOT be able to override this: loud bleed in an intro can
//      pass even the analyzer's 0.08 threshold, which is exactly how the
//      previous version (map took priority over lyrics) still scored intros.
//   2. Inside a vocal interval from the offline map (when available) --
//      blocks scoring during instrumental breaks after the song has started.
// No synced lyrics (not found, or unsynced lines starting at 0) -> only the
// map applies. Neither available -> live gate only (previous behaviour).
const VOCAL_SECTION_PAD_S = 0.3; // tolerance for small timing offsets at edges

function isInVocalSection(
  t: number,
  intervals: { start: number; end: number }[] | null,
  firstLyricTime: number | null,
): boolean {
  if (firstLyricTime != null && firstLyricTime > 0 && t < firstLyricTime - VOCAL_SECTION_PAD_S) {
    return false;
  }
  if (intervals && intervals.length) {
    return intervals.some(iv => t >= iv.start - VOCAL_SECTION_PAD_S && t <= iv.end + VOCAL_SECTION_PAD_S);
  }
  return true;
}

function fmtTime(s: number): string {
  return `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
}

// ─── Save status mini-component ───────────────────────────────────────────────

function SaveStatus({
  status,
  onRetry,
}: {
  status: 'idle' | 'saving' | 'saved' | 'failed';
  onRetry: () => void;
}) {
  if (status === 'idle') return null;
  return (
    <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground min-h-[24px]">
      {status === 'saving' && <><Loader2 className="w-4 h-4 animate-spin" />Saving to leaderboard...</>}
      {status === 'saved' && <><Check className="w-4 h-4 text-green-500" />Saved to leaderboard</>}
      {status === 'failed' && (
        <><span>Could not save score</span>
          <button onClick={onRetry} className="underline hover:text-foreground transition-colors">Retry</button></>
      )}
    </div>
  );
}

// ─── Score breakdown ──────────────────────────────────────────────────────────

function ScoreBreakdown({
  totalScore,
  rating,
  accuracy,
  flow,
  expression,
}: {
  totalScore: number;
  rating: { letter: string; color: string };
  accuracy: number | null;
  flow: number | null;
  expression: number | null;
}) {
  return (
    <>
      <p className={`text-8xl font-bold mb-4 animate-scale-in ${rating.color}`}>{rating.letter}</p>
      <p className="text-5xl font-bold text-gradient-gold mb-8">{totalScore}</p>
      <div className="grid grid-cols-3 gap-4 mb-6">
        {[
          { label: 'Accuracy', weight: pctWeight(SCORE_WEIGHTS.accuracy), val: accuracy },
          { label: 'Flow', weight: pctWeight(SCORE_WEIGHTS.flow), val: flow },
          { label: 'Expression', weight: pctWeight(SCORE_WEIGHTS.expression), val: expression },
        ].map(({ label, weight, val }) => (
          <div key={label} className="text-center p-3 bg-muted/30 rounded-lg">
            <p className="text-xl font-semibold">{pct(val)}</p>
            <p className="text-xs text-muted-foreground">{label} <span className="text-primary/70">({weight})</span></p>
          </div>
        ))}
      </div>
    </>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

// Guide vocals start very quietly. The UI slider uses a squared response curve
// so its lower range provides finer control over loud, normalised vocal stems.
const DEFAULT_VOCALS_VOLUME = 30;
const getVocalsOutputVolume = (sliderPercent: number) => {
  const normalized = Math.max(0, Math.min(100, sliderPercent)) / 100;
  return normalized * normalized;
};

const Sing = () => {
  const { trackId } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, session } = useAuth();
  const { isDark } = useTheme();
  const androidNativeAudio = isNativeAudioPlatform();

  const [track, setTrack] = useState<Track | null>(null);
  // rawLyrics: as loaded. lyrics: what is displayed and scored, i.e. rawLyrics
  // shifted to match the singing (lib/lyricsAlign) when that clearly helps.
  const [rawLyrics, setRawLyrics] = useState<LyricLine[]>([]);
  const [lyricsInfo, setLyricsInfo] = useState<{ synced: boolean; mismatch: boolean }>({ synced: true, mismatch: false });
  const [lyrics, setLyrics] = useState<LyricLine[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [currentLineIndex, setCurrentLineIndex] = useState(-1);
  const [isPlayerReady, setIsPlayerReady] = useState(false);
  const [lyricsNotFound, setLyricsNotFound] = useState(false);
  const [refreshingLyrics, setRefreshingLyrics] = useState(false);
  const [vocalIntervals, setVocalIntervals] = useState<VocalInterval[] | null>(null);
  const [showResults, setShowResults] = useState(false);
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [showPauseCheckpoint, setShowPauseCheckpoint] = useState(false);
  const [scoreSaveStatus, setScoreSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [guestName, setGuestName] = useState('');
  // Party context — parsed once on mount. When singing as part of a party,
  // the "signed-in user" is almost always the HOST, not the person actually
  // singing (everyone sings from the host's one device). So in party mode
  // we always need an explicit name for the singer, regardless of whether
  // the host is signed in. Pre-filled with the name they queued the song
  // under (singer_name from stage_queue), editable in case it's wrong.
  const [partyContext, setPartyContext] = useState<{
    code?: string; queueId?: string; singerName?: string; stageId?: string;
  } | null>(null);
  const [vocalsVolume, setVocalsVolume] = useState(DEFAULT_VOCALS_VOLUME);
  const [vocalsEnabled, setVocalsEnabled] = useState(true);
  const [instrumentalVolume, setInstrumentalVolume] = useState(45);
  const [livePAVolume, setLivePAVolume] = useState(90);
  const [livePAEnabled, setLivePAEnabled] = useState(false);
  const livePAStartInFlightRef = useRef(false);
  const livePADismissedForConnectionRef = useRef(false);
  const bluetoothSpeakerConnectedRef = useRef(false);
  const livePAStartedForBluetoothRef = useRef(false);
  // Blob URL derived from a single fetch of the vocals stem — drives both the
  // guide Audio element and vocal-activity analysis (Rule 2: one network request).
  const [vocalsBlobUrl, setVocalsBlobUrl] = useState<string | null>(null);
  const [separationStartedAt, setSeparationStartedAt] = useState<number | null>(null);
  // Was the Modal container cold when this separation ran? Drives the extra
  // cold-start time in the wait-screen estimate (see separationEstimate.ts).
  const [modalCold, setModalCold] = useState(false);

  // Keep screen awake while playing
  useWakeLock(isPlaying);

  // Block the automatic reload that picks up a new deploy (see
  // lib/appVersion.ts) for as long as a song is running. A reload mid-song
  // throws away the performance, the recording and the score — far worse than
  // running yesterday's build for another three minutes. The reload happens as
  // soon as the song ends.
  useEffect(() => {
    if (!isPlaying) return;
    return holdAutoReload('song in progress');
  }, [isPlaying]);

  const trackDurationSecs = track?.duration ? parseDurationToSeconds(track.duration) ?? 0 : 0;

  // ── Refs ────────────────────────────────────────────────────────────────────
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const vocalsAudioRef = useRef<HTMLAudioElement | null>(null);
  const vocalsPlayPromiseRef = useRef<Promise<void> | null>(null);
  const vocalsPlaybackRequestRef = useRef(0);
  const autoPlayAttemptedForRef = useRef<string | null>(null);
  const timeSyncRafRef = useRef<number | null>(null);
  const nativePositionRef = useRef(0);
  const separationStartedAtRef = useRef<number | null>(null);
  const separationTriggeredRef = useRef<string | null>(null);
  // Prevent the normal loader from racing the cache handoff on the first render.
  const cachedHandoffTrackIdRef = useRef<string | null>(null);
  const vocalAnalysisTriggeredRef = useRef<string | null>(null);
  const perTrackResetRef = useRef<string | null>(null);
  const lastCheckpointAtSecondsRef = useRef(0);
  const preEndTriggeredRef = useRef(false);
  const autoSaveTriggeredRef = useRef(false);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingConfirmLeaveRef = useRef<(() => void) | null>(null);
  const wasPlayingBeforeExitPromptRef = useRef(false);
  const vocalsEnabledRef = useRef(vocalsEnabled);
  // Seconds actually played (forward playback only; seeking doesn't count).
  // Sent with the score so the server's minimum-session check is real.
  const playedSecondsRef = useRef(0);

  useEffect(() => { vocalsEnabledRef.current = vocalsEnabled; }, [vocalsEnabled]);

  // ── Hooks ───────────────────────────────────────────────────────────────────
  const {
    isProcessing: isLoadingFromCache,
    separatedAudio,
    separateVocals: loadFromCache,
    adoptCachedSeparation,
    activeTier,
    error: separationError,
  } = useVocalSeparation();

  // ── Scoring window: opens at the first lyric line (see isInVocalSection) ──
  const firstLyricTime = lyrics.length ? lyrics[0].time : null;
  const scoringWindowOpen = isInVocalSection(currentTime, vocalIntervals, firstLyricTime);

  // ?nativeMic=1 — capture through the Android app's AudioRecord rather than
  // getUserMedia. Read once per mount: switching capture mid-song would mean
  // tearing down a working microphone, which is a mistake this file has made
  // before.
  // Compress the fixed-height Sing layout on short landscape screens so
  // lyrics remain visible when the phone is rotated for screen mirroring.
  const [shortLandscape, setShortLandscape] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(orientation: landscape) and (max-height: 540px)');
    const apply = () => setShortLandscape(query.matches);
    apply();
    // addListener is the Safari <14 spelling; both are kept because this page
    // is opened on a lot of old phones.
    if (query.addEventListener) query.addEventListener('change', apply);
    else query.addListener(apply);
    return () => {
      if (query.removeEventListener) query.removeEventListener('change', apply);
      else query.removeListener(apply);
    };
  }, []);

  const compactLayout = shortLandscape;

  // The Android app renders the visible Cast control in React. The native
  // plugin owns discovery, the device chooser, sessions and remote playback.
  // The control is available even while instrumental separation is running.
  const [canCast, setCanCast] = useState(false);
  useEffect(() => { setCanCast(Capacitor.isNativePlatform()); }, []);

  useEffect(() => {
    if (!canCast) return;
    void setNativeCastMedia(
      separatedAudio?.instrumentalUrl ?? null,
      track?.title ?? 'KaraokeParty',
      track?.artist ?? '',
    ).catch(error => console.error('[cast] Native media update failed:', error));
  }, [canCast, separatedAudio?.instrumentalUrl, track?.title, track?.artist]);

  const handleCast = useCallback(async () => {
    try {
      await openNativeCastDialog();
    } catch (error) {
      toast({
        title: 'Unable to open Cast',
        description: error instanceof Error ? error.message : 'Google Cast could not be opened.',
        variant: 'destructive',
      });
    }
  }, [androidNativeAudio, toast]);

  // Once the TV accepts the Cast session, stop phone playback to avoid hearing
  // the same backing track from both the phone and TV.
  useEffect(() => {
    let sessionHandle: { remove(): Promise<void> } | null = null;
    let errorHandle: { remove(): Promise<void> } | null = null;
    let alive = true;
    addCastSessionListener(() => {
      if (!alive) return;
      if (androidNativeAudio) void pauseNativeAudio().catch(() => {});
      else {
        audioRef.current?.pause();
        vocalsAudioRef.current?.pause();
      }
      toast({ title: 'Playing on TV', description: 'Lyrics and scoring remain on your phone.' });
    }).then(handle => {
      if (alive) sessionHandle = handle;
      else void handle?.remove();
    });
    addCastErrorListener(event => {
      if (alive) toast({
        title: 'Casting error',
        description: event.message ?? 'The TV could not start the backing track.',
        variant: 'destructive',
      });
    }).then(handle => {
      if (alive) errorHandle = handle;
      else void handle?.remove();
    });
    return () => {
      alive = false;
      void sessionHandle?.remove();
      void errorHandle?.remove();
    };
  }, [toast]);

  const { livePAOptIn, nativeMicOptIn } = useNativeLaunchOptions();
  const useNativeMic = useMemo(
    () => androidNativeAudio || nativeMicOptIn || livePAOptIn,
    [androidNativeAudio, nativeMicOptIn, livePAOptIn],
  );

  // Probe the native mic on every Android build. Live PA now activates
  // automatically when a Bluetooth media speaker is connected.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    void probeNativeMic().then(info => setNativeMicAvailable(Boolean(info))).catch(() => setNativeMicAvailable(false));
  }, []);

  // Latency calibration remains opt-in because it downloads and decodes the
  // instrumental a second time while playback and scoring are active.
  //
  // Latency calibration needs the backing track's loudness envelope, which
  // means downloading the instrumental A SECOND TIME and decoding it — while
  // the <audio> element is still streaming that same file and the scoring
  // loop is running. On a phone that is enough to starve playback: the track
  // never buffers and nothing comes out of the speaker or the phone.
  //
  // The measurement itself is sound and tested. Paying for it with a second
  // download of the file already playing is not, so it is opt-in until the
  // envelope can be built without competing with playback.
  const useLatencyCalibration = useMemo(
    () => new URLSearchParams(window.location.search).has('latencyCalib'),
    [],
  );

  const {
    isActive: isMicActive,
    isStarting: isMicStarting,
    metrics,
    error: micError,
    startAnalysis,
    stopAnalysis,
    resetAccumulators,
    finalizeSession,
    referenceContour,
  } = useVocalsComparison({
    vocalsUrl: separatedAudio?.vocalsUrl,
    // Reference melody computed once per song on Modal; scoring compares you
    // against it instead of live detection when available.
    referencePitchUrl: separatedAudio?.pitchUrl,
    currentTime,
    isPlaying,
    // The ONE scoring gate: scoring starts when the lyrics start and only
    // runs inside vocal sections (see isInVocalSection). All scoring lives in
    // the hook's SessionScorer; this page only displays and submits it.
    scoringEnabled: scoringWindowOpen,
    // Android native-player mode requires AudioRecord. Browser getUserMedia
    // is forbidden here because it can disrupt A2DP and bypass the Live PA
    // branch from the authoritative native capture stream.
    preferNativeMic: useNativeMic,
    requireNativeMic: androidNativeAudio,
    // Only when explicitly asked for — see useLatencyCalibration above.
    // Without a URL the hook builds no envelope, measures nothing, and leaves
    // the timing offset at zero, which is exactly the behaviour that shipped
    // before calibration existed.
    backingTrackUrl: useLatencyCalibration ? separatedAudio?.instrumentalUrl : undefined,
  });
  const totalScore = metrics.totalScore;

  // Surface native capture failures on the page. The hook owns the async
  // startup and records failures in micError rather than throwing to the
  // button handler, so without this feedback the mic control simply appears
  // not to respond.
  useEffect(() => {
    if (!micError) return;
    toast({
      title: "Microphone unavailable",
      description: micError,
      variant: "destructive",
    });
  }, [micError, toast]);

  // Android releases microphone capture and Live PA when the app leaves the
  // foreground. Mirror that lifecycle in React so the mic indicator cannot
  // remain stale after resume; playback also pauses and requires an explicit
  // Play action when the user returns.
  useEffect(() => {
    if (!androidNativeAudio) return;
    let alive = true;
    let handle: { remove: () => Promise<void> } | null = null;
    App.addListener('appStateChange', ({ isActive }) => {
      if (!alive || isActive) return;
      void pauseNativeAudio().catch(() => {});
      stopAnalysis();
      setIsPlaying(false);
      setLivePAEnabled(false);
      livePAStartedForBluetoothRef.current = false;
    }).then(result => {
      if (alive) handle = result;
      else void result.remove();
    }).catch(error => console.warn('[sing/native] app lifecycle listener failed', error));
    return () => {
      alive = false;
      if (handle) void handle.remove();
    };
  }, [androidNativeAudio, stopAnalysis]);

  const [nativeMicAvailable, setNativeMicAvailable] = useState(false);
  const isTestPlayerMode = new URLSearchParams(window.location.search).has('testPlayer');

  // ── Audio session type ──────────────────────────────────────────────────────
  // Declare this a music player, not a recording app. Asking for a recording
  // session here — which this line used to do, on every platform, before
  // anything had even played — is what made a Bluetooth car head unit open its
  // phone-call interface and play nothing at all. See the audio session
  // section in lib/audioPermissions.ts.
  useEffect(() => { setMediaSession(); }, []);

  // ── MediaSession API ────────────────────────────────────────────────────────
  // MediaSession does NOT support volumechange — the spec deliberately excludes
  // it (volume is OS-level, not web-level). However, Android Chrome only routes
  // hardware volume keys to the correct audio stream (STREAM_MUSIC) when it
  // recognises an ACTIVE media session. The key signals are:
  //   1. metadata set (title, artist, artwork)
  //   2. playbackState = 'playing'
  //   3. setPositionState() called with current duration + position
  //   4. play/pause action handlers registered
  //
  // Without setPositionState(), Chrome may not fully claim audio focus, causing
  // Android to route volume keys to the ringer stream instead of media.
  // setPositionState only fires on meaningful state changes (not every RAF frame).
  useEffect(() => {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || 'KaraokeParty',
        artist: track.artist || '',
        album: 'KaraokeParty',
        artwork: track.thumbnail ? [{ src: track.thumbnail, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';

      // setPositionState tells Android exactly where we are in the track.
      // Only update on play/pause/track/duration changes, not every frame.
      if (duration > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration,
            playbackRate: 1,
            position: Math.min(androidNativeAudio ? currentTime : (audioRef.current?.currentTime ?? currentTime), duration),
          });
        } catch { /* setPositionState not supported on all browsers */ }
      }

      // Register play/pause handlers so Android lock screen controls work
      navigator.mediaSession.setActionHandler('play', () => {
        if (androidNativeAudio) void playNativeAudio().catch(() => {});
        else audioRef.current?.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (androidNativeAudio) void pauseNativeAudio().catch(() => {});
        else audioRef.current?.pause();
      });
    } catch (e) {
      console.warn('[audio] MediaSession sync failed:', e);
    }
  }, [androidNativeAudio, track, isPlaying, duration, currentTime]); // media-session position follows native master clock

  // ── Load track + lyrics from sessionStorage ─────────────────────────────────
  useEffect(() => {
    const stored = sessionStorage.getItem('selectedTrack');
    if (!stored) { navigate('/'); return; }
    const parsed: Track = JSON.parse(stored);
    setTrack(parsed);

    // Party context — read once here (not re-parsed at submission time).
    // Pre-fill guestName with the singer's name from the queue so the field
    // isn't empty, but it stays fully editable if the host mis-typed it or
    // is now singing a different person's queued song.
    const partyRaw = sessionStorage.getItem('activePartyContext');
    if (partyRaw) {
      try {
        const partyParsed = JSON.parse(partyRaw);
        setPartyContext(partyParsed);
        if (partyParsed?.singerName) setGuestName(partyParsed.singerName);
      } catch { /* non-fatal — party mode name input still shows, just empty */ }
    }

    const prefetched = sessionStorage.getItem('prefetchedLyrics');
    if (prefetched) {
      try {
        const p = JSON.parse(prefetched);
        // New format: { lyrics, synced, mismatch, trackId }; old: plain line array.
        const result: LyricsResult | null = Array.isArray(p)
          ? { lyrics: p, synced: true, mismatch: false }
          : (p?.trackId === parsed.id ? p : null);
        if (result?.lyrics?.length > 0) { applyLyrics(result); sessionStorage.removeItem('prefetchedLyrics'); return; }
      } catch { /* fall through */ }
      sessionStorage.removeItem('prefetchedLyrics');
    }
    fetchLyrics(parsed.title, parsed.artist, parsed.album, parsed.duration, parsed.language);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackId, navigate]);

  // Consume a verified cache result handed off by a Ready Most Played card.
  useEffect(() => {
    if (!track?.id) return;
    const stored = sessionStorage.getItem('prefetchedSeparatedAudio');
    if (!stored) return;
    try {
      const cached = JSON.parse(stored);
      if (cached?.trackId === track.id && cached?.instrumentalUrl && cached?.vocalsUrl) {
        cachedHandoffTrackIdRef.current = track.id;
        adoptCachedSeparation({
          instrumentalUrl: cached.instrumentalUrl,
          vocalsUrl: cached.vocalsUrl,
          pitchUrl: cached.pitchUrl,
          fromCache: true,
        });
      }
    } catch (error) {
      console.warn('[Sing] Could not restore prefetched separated audio:', error);
    } finally {
      sessionStorage.removeItem('prefetchedSeparatedAudio');
    }
  }, [track?.id, adoptCachedSeparation]);

  // ── Cold/warm Modal state for the wait-screen estimate ─────────────────────
  // If the warmup ping is still in flight, start with the warm estimate and
  // switch to the cold one if the ping turns out slow. The bar never moves
  // backwards (high-water mark in SeparationWaitScreen), it just slows down.
  useEffect(() => {
    if (!separationStartedAt) return;
    let alive = true;
    const state = getModalWarmState();
    if (state !== 'unknown') { setModalCold(state === 'cold'); return; }
    setModalCold(false);
    waitForWarmup().then(() => { if (alive) setModalCold(getModalWarmState() === 'cold'); });
    return () => { alive = false; };
  }, [separationStartedAt]);

  // ── Load separation from cache ──────────────────────────────────────────────
  useEffect(() => {
    if (isTestPlayerMode || !track?.audioUrl || separatedAudio || isLoadingFromCache) return;
    if (cachedHandoffTrackIdRef.current === track.id) return;
    if (separationTriggeredRef.current === track.audioUrl) return;
    separationTriggeredRef.current = track.audioUrl;
    loadFromCache(track.audioUrl, 'fast', track.id, {
      title: track.title,
      artist: track.artist,
      durationSeconds: trackDurationSecs,
    });
  }, [track?.audioUrl, separatedAudio, isLoadingFromCache, loadFromCache, isTestPlayerMode]);

  // ── Song tracking (picks from the search results only) ─────────────────────
  // getSongAttempt() returns the attempt Index.tsx created for THIS track;
  // party songs (activePartyContext) are not tracked.
  const [attempt, setAttempt] = useState<SongAttempt | null>(null);
  const attemptSentRef = useRef({ separated: false, playing: false, left: false });
  const attemptStageRef = useRef<'waiting' | 'failed' | 'ready' | 'playing'>('waiting');
  useEffect(() => {
    if (!track?.id) return;
    const a = sessionStorage.getItem('activePartyContext') ? null : getSongAttempt(track.id);
    if (!a || a.id === attempt?.id) return;
    attemptSentRef.current = { separated: false, playing: false, left: false };
    attemptStageRef.current = 'waiting';
    setAttempt(a);
    sendAttemptEvent(a, 'sing_page');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.id]);

  // Separation finished / failed (failed can happen more than once with retries).
  useEffect(() => {
    if (!attempt) return;
    if (separatedAudio) {
      if (attemptStageRef.current !== 'playing') attemptStageRef.current = 'ready';
      if (!attemptSentRef.current.separated) {
        attemptSentRef.current.separated = true;
        sendAttemptEvent(attempt, 'separated', { ms: Date.now() - attempt.clickedAt, fromCache: !!separatedAudio.fromCache });
      }
    } else if (separationError) {
      attemptStageRef.current = 'failed';
      sendAttemptEvent(attempt, 'failed', { ms: Date.now() - attempt.clickedAt, error: separationError });
    }
  }, [attempt, separatedAudio, separationError]);

  useEffect(() => {
    if (!attempt || !isPlaying || attemptSentRef.current.playing) return;
    attemptSentRef.current.playing = true;
    attemptStageRef.current = 'playing';
    sendAttemptEvent(attempt, 'playing');
  }, [attempt, isPlaying]);

  // Leaving: in-app navigation (unmount) or closing/reloading the tab (pagehide).
  useEffect(() => {
    if (!attempt) return;
    const leave = () => {
      if (attemptSentRef.current.left) return;
      attemptSentRef.current.left = true;
      sendAttemptEvent(attempt, 'left', { stage: attemptStageRef.current }, { beacon: true });
    };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); leave(); };
  }, [attempt]);

  const handleLoadingFeedback = useCallback((answer: LoadingFeedback) => {
    sendAttemptEvent(attempt, 'feedback', { answer });
  }, [attempt]);
  const handleFeedbackPromptShown = useCallback(() => {
    sendAttemptEvent(attempt, 'prompt');
  }, [attempt]);

  // "Try again" after a failed separation.
  const handleRetrySeparation = useCallback(() => {
    if (!track?.audioUrl) return;
    sendAttemptEvent(attempt, 'retry');
    if (attemptStageRef.current === 'failed') attemptStageRef.current = 'waiting';
    separationTriggeredRef.current = track.audioUrl;
    separationStartedAtRef.current = Date.now();
    setSeparationStartedAt(separationStartedAtRef.current);
    loadFromCache(track.audioUrl, 'fast', track.id, {
      title: track.title,
      artist: track.artist,
      durationSeconds: trackDurationSecs,
    });
  }, [attempt, track, loadFromCache, trackDurationSecs]);

  // ── Per-track guard reset ───────────────────────────────────────────────────
  useEffect(() => {
    if (!track?.audioUrl || perTrackResetRef.current === track.audioUrl) return;
    perTrackResetRef.current = track.audioUrl;
    lastCheckpointAtSecondsRef.current = 0;
    playedSecondsRef.current = 0;
    setVocalIntervals(null);
  }, [track?.audioUrl]);

  // ── Vocal activity analysis for lyric highlight timing ─────────────────────
  // Fetch the vocals stem ONCE. The ArrayBuffer drives:
  //   1. vocalsBlobUrl state → guide Audio element (what the user hears)
  //   2. analyzeVocalActivityFromBuffer → lyric-highlight timing
  // Rule 2: one network request for one resource, not two separate fetches.
  // The scoring-reference element in useVocalsComparison streams the HTTPS URL
  // separately — createMediaElementSource requires a live HTMLAudioElement,
  // not a blob, so that second request is architecturally unavoidable.
  useEffect(() => {
    const vocalsUrl = separatedAudio?.vocalsUrl;
    if (!vocalsUrl || vocalAnalysisTriggeredRef.current === vocalsUrl) return;
    vocalAnalysisTriggeredRef.current = vocalsUrl;
    setVocalsBlobUrl(null); // clear previous song's blob URL

    let blobUrl: string | null = null;
    let alive = true;
    fetch(vocalsUrl)
      .then(r => { if (!r.ok) throw new Error(`${r.status}`); return r.arrayBuffer(); })
      .then(buf => {
        if (!alive) return null;
        blobUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/flac' }));
        setVocalsBlobUrl(blobUrl);
        return analyzeVocalActivityFromBuffer(buf);
      })
      .then(intervals => { if (alive && intervals?.length) setVocalIntervals(intervals); })
      .catch(() => { /* non-fatal — guide falls back to HTTPS URL, timing falls back to LRC */ });
    return () => {
      alive = false;
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
      setVocalsBlobUrl(null);
    };
  }, [separatedAudio?.vocalsUrl]);
  useEffect(() => {
    // Ready Most Played tracks arrive with cached separated URLs and no
    // catalogue audioUrl. The instrumental URL is sufficient to create the
    // player; requiring audioUrl here leaves the Play button permanently disabled.
    if (androidNativeAudio) return;
    if (!track || (!track.audioUrl && !separatedAudio?.instrumentalUrl)) return;
    let isMounted = true;

    if (!separatedAudio) setIsPlayerReady(false);
    if (!separationStartedAtRef.current) {
      // Index.tsx starts separation BEFORE navigating here, so use the real
      // start of the in-flight request when there is one; the bar would
      // otherwise start late and finish early.
      separationStartedAtRef.current = getInFlightSeparationStart(track.id) ?? Date.now();
      setSeparationStartedAt(separationStartedAtRef.current);
    }
    setDuration(0);
    setCurrentTime(0);

    const audio = new Audio();
    audioRef.current = audio;
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';

    const stopTimeSync = () => {
      if (timeSyncRafRef.current != null) { cancelAnimationFrame(timeSyncRafRef.current); timeSyncRafRef.current = null; }
    };
    const startTimeSync = () => {
      if (timeSyncRafRef.current != null) return;
      let lastPos = audioRef.current?.currentTime ?? 0;
      const tick = () => {
        if (!isMounted || !audioRef.current) return;
        const pos = audioRef.current.currentTime;
        const step = pos - lastPos;
        if (step > 0 && step < 1) playedSecondsRef.current += step; // seeks/jumps excluded
        lastPos = pos;
        setCurrentTime(pos);
        timeSyncRafRef.current = requestAnimationFrame(tick);
      };
      timeSyncRafRef.current = requestAnimationFrame(tick);
    };

    let objectUrlToRevoke: string | null = null;
    const markReady = (reason: string) => {
      if (!isMounted) return;
      console.log(`[sing] ready via ${reason}, duration:`, audio.duration);
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(trackDurationSecs > 0 ? Math.min(audio.duration, trackDurationSecs) : audio.duration);
      }
      setIsPlayerReady(true);
    };

    const applyBlob = (blob: Blob) => {
      const b = blob.type === 'audio/mp4' ? blob : new Blob([blob], { type: 'audio/mp4' });
      const url = URL.createObjectURL(b);
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      objectUrlToRevoke = url;
      audio.src = url;
      audio.load();
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) markReady('blob-readyState');
    };

    audio.addEventListener('canplay', () => markReady('canplay'));
    audio.addEventListener('loadedmetadata', () => markReady('loadedmetadata'));

    audio.addEventListener('timeupdate', () => {
      if (!isMounted) return;
      setCurrentTime(audio.currentTime);
      // Drift correction between instrumental and vocals elements (~every 250ms)
      const vocals = vocalsAudioRef.current;
      if (vocals && vocalsEnabledRef.current && !vocals.paused && !audio.paused) {
        if (Math.abs(vocals.currentTime - audio.currentTime) > 0.2)
          vocals.currentTime = audio.currentTime;
      }
      // End at track duration (avoids MDX trailing silence)
      const effDur = trackDurationSecs > 0 ? Math.min(audio.duration || Infinity, trackDurationSecs) : audio.duration;
      if (effDur > 0 && audio.currentTime >= effDur - 0.5 && !audio.paused) {
        audio.pause(); setIsPlaying(false); stopTimeSync(); setShowResults(true);
      }
    });

    const syncGuidePosition = () => {
      const guide = vocalsAudioRef.current;
      if (guide && Number.isFinite(audio.currentTime)) guide.currentTime = audio.currentTime;
    };
    audio.addEventListener('play', () => {
      if (isMounted) { syncGuidePosition(); setIsPlaying(true); startTimeSync(); }
    });
    audio.addEventListener('seeked', syncGuidePosition);
    audio.addEventListener('pause', () => { if (isMounted) { setIsPlaying(false); stopTimeSync(); } });
    audio.addEventListener('ended', () => { if (isMounted) { setIsPlaying(false); stopTimeSync(); setShowResults(true); } });
    audio.addEventListener('error', () => {
      console.error('[sing] Audio error:', audio.error);
      if (isMounted) toast({ title: 'Audio error', description: 'Failed to load. Try another song.', variant: 'destructive' });
    });

    if (separatedAudio?.instrumentalUrl) {
      audio.src = separatedAudio.instrumentalUrl;
      audio.load();
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) markReady('separated-readyState');
    } else if (isTestPlayerMode && track?.audioUrl) {
      fetch(track.audioUrl)
        .then(r => { if (!r.ok) throw new Error(`${r.status}`); return r.blob(); })
        .then(blob => { if (isMounted) applyBlob(blob); })
        .catch(async () => {
          if (!isMounted) return;
          const url = `${SUPABASE_URL}/functions/v1/proxy-audio?url=${encodeURIComponent(track.audioUrl)}`;
          try {
            const r = await fetch(url, { headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {} });
            if (!r.ok) throw new Error(`proxy ${r.status}`);
            const blob = await r.blob();
            if (isMounted) applyBlob(blob);
          } catch (e) {
            if (isMounted) toast({ title: 'Audio error', description: 'Failed to load audio.', variant: 'destructive' });
          }
        });
    }
    // else: waiting for separatedAudio — effect re-runs when it arrives

    return () => {
      isMounted = false;
      stopTimeSync();
      audio.removeEventListener('seeked', syncGuidePosition);
      audio.pause(); audio.src = '';
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      audioRef.current = null;
      stopAnalysis();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.audioUrl, separatedAudio?.instrumentalUrl, isTestPlayerMode, session?.access_token]);

  // Android-native player setup. ExoPlayer owns instrumental and guide stems;
  // its master clock is polled for lyrics, scoring and completion.
  useEffect(() => {
    if (!androidNativeAudio || !track) return;
    const backing = separatedAudio?.instrumentalUrl ?? (isTestPlayerMode ? track.audioUrl : null);
    if (!backing) return;
    let alive = true;
    let listener: { remove: () => Promise<void> } | null = null;
    let errorListener: { remove: () => Promise<void> } | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    setIsPlayerReady(false); setIsPlaying(false); setCurrentTime(0); setDuration(0);
    nativePositionRef.current = 0;
    const apply = (status: NativeAudioStatus) => {
      if (!alive) return;
      const position = Math.max(0, status.positionMs / 1000);
      const step = position - nativePositionRef.current;
      if (status.playing && step > 0 && step < 1.5) playedSecondsRef.current += step;
      nativePositionRef.current = position;
      setCurrentTime(position); setIsPlaying(status.playing);
      if (status.durationMs > 0) {
        const d = status.durationMs / 1000;
        setDuration(trackDurationSecs > 0 ? Math.min(d, trackDurationSecs) : d);
      }
      if (status.ready) setIsPlayerReady(true);
      const limit = trackDurationSecs > 0 ? trackDurationSecs : (status.durationMs > 0 ? status.durationMs / 1000 : Infinity);
      if ((status.ended || (status.playing && position >= limit - 0.5)) && !showResults) {
        void pauseNativeAudio().catch(() => {}); setIsPlaying(false); setShowResults(true);
      }
    };
    const initialise = async () => {
      try {
        await loadNativeAudio(backing, separatedAudio?.vocalsUrl ?? null);
        if (!alive) { await unloadNativeAudio(); return; }
        errorListener = await addNativeAudioErrorListener(({ message }) => {
          if (!alive) return;
          setIsPlayerReady(false);
          toast({ title: "Native audio playback error", description: message || "The audio stream failed.", variant: "destructive" });
        });
        await setNativeAudioVolumes(instrumentalVolume / 100, getVocalsOutputVolume(vocalsVolume));
        await setNativeGuideEnabled(vocalsEnabled && vocalsVolume > 0);
        if (!alive) { await unloadNativeAudio(); return; }
        listener = await addNativeAudioStateListener(apply);
        if (!alive) { await listener.remove(); await unloadNativeAudio(); return; }
        const poll = async () => { try { apply(await getNativeAudioStatus()); } catch (e) { console.error("[sing/native] status error", e); } };
        await poll(); pollTimer = setInterval(() => { void poll(); }, 200);
      } catch (error) {
        console.error("[sing/native] setup failed", error);
        if (alive) toast({ title: "Native audio could not be started", description: error instanceof Error ? error.message : "Please restart the app and try again.", variant: "destructive" });
      }
    };
    void initialise();
    return () => {
      alive = false;
      if (pollTimer) clearInterval(pollTimer);
      if (listener) void listener.remove();
      if (errorListener) void errorListener.remove();
      void unloadNativeAudio().catch(() => {});
      stopAnalysis();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [androidNativeAudio, track?.id, separatedAudio?.instrumentalUrl, separatedAudio?.vocalsUrl, isTestPlayerMode]);

  useEffect(() => {
    if (!androidNativeAudio || !isPlayerReady) return;
    void setNativeAudioVolumes(instrumentalVolume / 100, getVocalsOutputVolume(vocalsVolume)).catch(e => console.warn("[sing/native] volume update failed", e));
    void setNativeGuideEnabled(vocalsEnabled && vocalsVolume > 0).catch(e => console.warn("[sing/native] guide update failed", e));
  }, [androidNativeAudio, isPlayerReady, vocalsEnabled, vocalsVolume, instrumentalVolume]);

  useEffect(() => {
    // Apply changes while PA is active. The start callback applies the latest
    // selected gain before enabling the mixer, so no plugin call is needed
    // while the microphone plugin is unavailable or PA is off.
    if (!androidNativeAudio || !livePAEnabled) return;
    void setNativeLivePAVolume(livePAVolume / 100).catch(e => console.warn("[sing/native] Live PA gain update failed", e));
  }, [androidNativeAudio, livePAEnabled, livePAVolume]);
  // Single source of truth for "should the vocals guide be silent right
  // now" -- used identically in all three places that touch this audio
  // element (creation, playback sync, volume sync). Previously each place
  // had its own slightly-different version of this check (some checked
  // vocalsEnabled only, some checked vocalsVolume === 0 only, some both).
  // Nothing enforced they could never disagree -- a real gap where, e.g.,
  // vocalsVolume could theoretically sit at 0 while vocalsEnabled was
  // still true, leaving the audio playing unmuted at effectively-zero
  // volume instead of guaranteed silent. Collapsing to one boolean means
  // there's no longer a seam for that kind of desync to hide in.
  const vocalsShouldBeSilent = !vocalsEnabled || vocalsVolume === 0;

  // ── Audible guide vocals element ────────────────────────────────────────────
  // Recreated when the blob URL is ready (preferred — avoids a second network
  // request for the same file) OR immediately with the HTTPS URL as a fallback
  // while the fetch is still in flight.
  // Dep is [vocalsBlobUrl, separatedAudio?.vocalsUrl]: the HTTPS URL dep keeps
  // the element alive even before the blob arrives; the blob URL dep recreates
  // it once the fetch completes so we switch to the local copy.
  useEffect(() => {
    if (androidNativeAudio) return;
    const src = vocalsBlobUrl ?? separatedAudio?.vocalsUrl ?? null;
    if (!src) {
      if (vocalsAudioRef.current) { vocalsAudioRef.current.pause(); vocalsAudioRef.current.src = ''; vocalsAudioRef.current = null; }
      return;
    }
    const audio = new Audio();
    // crossOrigin only needed for HTTPS URLs; blob URLs are same-origin.
    if (!src.startsWith('blob:')) audio.crossOrigin = 'anonymous';
    audio.src = src;
    audio.preload = 'auto';
    // Never set .muted = true — unreliable once a sibling element on the same
    // URL has gone through createMediaElementSource(). Use volume=0 for silence
    // (same fix as the reference audio in useVocalsComparison, changelog pt 5).
    audio.volume = vocalsShouldBeSilent ? 0 : getVocalsOutputVolume(vocalsVolume);
    vocalsAudioRef.current = audio;
    return () => { audio.pause(); audio.src = ''; vocalsAudioRef.current = null; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vocalsBlobUrl, separatedAudio?.vocalsUrl]);

  // Sync vocals playback with main player. A request token prevents a stale
  // pending play() from pausing the guide after the user has already resumed.
  useEffect(() => {
    if (androidNativeAudio) return;
    const audio = vocalsAudioRef.current;
    if (!audio || !separatedAudio?.vocalsUrl) return;
    const request = ++vocalsPlaybackRequestRef.current;
    // Checks vocalsShouldBeSilent now, not just vocalsEnabled -- guarantees
    // the audio element is actually PAUSED whenever it should be silent,
    // not just muted/zero-volume while technically still playing.
    if (isPlaying && !vocalsShouldBeSilent) {
      if (audioRef.current) audio.currentTime = audioRef.current.currentTime;
      // Track the in-flight promise so the pause branch can wait for it to
      // settle before calling pause(). Without this, if vocalsShouldBeSilent
      // flips true on the next render while play() is still resolving, the
      // immediate pause() call throws AbortError (swallowed), play() then
      // resolves, and audio keeps playing — intermittent mute failure.
      const p = audio.play();
      vocalsPlayPromiseRef.current = p;
      p.catch(err => {
        if ((err as any)?.name !== 'AbortError' && (err as any)?.name !== 'NotAllowedError') {
          console.warn('[vocals] play() failed:', (err as any)?.name);
        }
      }).finally(() => {
        if (vocalsPlayPromiseRef.current === p) vocalsPlayPromiseRef.current = null;
      });
    } else {
      // If play() is still in-flight, wait for it to settle before pausing.
      // Calling pause() before play() resolves causes an AbortError that the
      // browser swallows — play() still resolves and audio keeps going.
      const pending = vocalsPlayPromiseRef.current;
      if (pending) {
        pending.finally(() => {
          if (request === vocalsPlaybackRequestRef.current && (!isPlaying || vocalsShouldBeSilent)) audio.pause();
        });
      } else {
        audio.pause();
      }
    }
  }, [isPlaying, vocalsShouldBeSilent, separatedAudio?.vocalsUrl, vocalsBlobUrl]);

  // Sync vocals volume — volume=0 for silence, never .muted (unreliable on
  // Android WebView when a sibling element on the same URL has gone through
  // createMediaElementSource; see useVocalsComparison changelog point 5).
  useEffect(() => {
    if (androidNativeAudio) return;
    if (!vocalsAudioRef.current) return;
    vocalsAudioRef.current.volume = vocalsShouldBeSilent ? 0 : getVocalsOutputVolume(vocalsVolume);
  }, [vocalsShouldBeSilent, vocalsVolume]);

  // ── Final score: resolve pending phrase starts when the results appear ────
  useEffect(() => {
    if (showResults) finalizeSession();
  }, [showResults, finalizeSession]);

  // ── Lyrics fetch ────────────────────────────────────────────────────────────
  function applyLyrics(result: LyricsResult) {
    setLyricsInfo({ synced: result.synced, mismatch: result.mismatch });
    setRawLyrics(result.lyrics);
    setLyrics(result.lyrics);
    setLyricsNotFound(false);
  }

  const fetchLyrics = async (title: string, artist: string, album?: string, durationStr?: string, language?: string) => {
    const dur = parseDurationToSeconds(durationStr);
    setLyrics([]);
    setRawLyrics([]);
    const trackId = track?.id ?? (() => { try { return JSON.parse(sessionStorage.getItem('selectedTrack') || 'null')?.id; } catch { return undefined; } })();
    const attempts = [
      { trackId, title, artist, album, duration: dur, language },
      { trackId, title, artist, duration: dur, language },
      { trackId, title, duration: dur, language },
    ];
    for (const params of attempts) {
      try {
        const data = await fetchLyricsCached(params);
        if (data?.lyrics?.length > 0) { applyLyrics(data); return; }
      } catch { /* try next */ }
    }
    setLyricsNotFound(true);
  };

  // ── Refresh lyrics: re-run the current selection, skipping every cache ──────
  // For songs whose lyrics were stored before the selection logic improved.
  // Signed-in users update the stored lyrics for everyone; guests, this device.
  const handleRefreshLyrics = async () => {
    if (!track || refreshingLyrics) return;
    setRefreshingLyrics(true);
    const dur = parseDurationToSeconds(track.duration);
    const attempts = [
      { trackId: track.id, title: track.title, artist: track.artist, album: track.album, duration: dur, language: track.language },
      { trackId: track.id, title: track.title, artist: track.artist, duration: dur, language: track.language },
      { trackId: track.id, title: track.title, duration: dur, language: track.language },
    ];
    try {
      for (const params of attempts) {
        const r = await refreshLyrics(params);
        if (r.lyrics.length === 0) continue;
        applyLyrics(r);
        const msg = {
          replaced: { title: 'Lyrics refreshed', description: 'Updated for everyone who sings this song.' },
          unchanged: { title: 'Lyrics checked', description: 'These are already the best lyrics found for this song.' },
          'device-only': { title: 'Lyrics refreshed on this device', description: 'Sign in to update them for everyone.' },
          failed: { title: 'Lyrics refreshed on this device', description: 'Could not update them for everyone. Try again later.' },
        }[r.shared];
        toast(msg);
        return;
      }
      toast({ title: 'No lyrics found', description: 'Could not find lyrics for this song.', variant: 'destructive' });
    } finally {
      setRefreshingLyrics(false);
    }
  };

  // ── Lyric timing alignment (lib/lyricsAlign) ────────────────────────────────
  // Synced lyrics of the right length are shifted to match when the singer
  // actually sings, using the reference melody when loaded, otherwise the
  // vocal-section map. Applied only when clearly better; otherwise unchanged.
  useEffect(() => {
    if (!rawLyrics.length || !lyricsInfo.synced || lyricsInfo.mismatch) return;
    const songSec = duration > 0 ? duration : 0;
    if (!songSec) return;
    const activity = referenceContour
      ? activityFromContour(referenceContour.cents, referenceContour.hopMs, songSec)
      : vocalIntervals ? activityFromIntervals(vocalIntervals, songSec) : null;
    if (!activity) return;
    const r = alignLyricsToVocals(rawLyrics, activity);
    console.log(`[Lyrics] Alignment (${referenceContour ? 'melody' : 'vocal map'}): best shift ${r.bestShiftSec.toFixed(1)}s, ` +
      `overlap ${(r.baseScore * 100).toFixed(0)}% -> ${(r.score * 100).toFixed(0)}%, ${r.applied ? 'APPLIED' : 'not applied'}`);
    setLyrics(r.lines);
  }, [rawLyrics, lyricsInfo, referenceContour, vocalIntervals, duration]);

  // ── Current lyric line ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!lyrics.length) return;
    const idx = lyrics.findIndex((line, i) => {
      const next = lyrics[i + 1];
      return currentTime >= line.time && (!next || currentTime < next.time);
    });
    setCurrentLineIndex(idx);
  }, [currentTime, lyrics]);

  // ── Seek ────────────────────────────────────────────────────────────────────
  const handleSeek = useCallback((t: number) => {
    if (androidNativeAudio) {
      nativePositionRef.current = t;
      void seekNativeAudio(t).catch(error => console.error("[sing/native] seek failed", error));
    }
    if (audioRef.current) audioRef.current.currentTime = t;
    if (vocalsAudioRef.current) vocalsAudioRef.current.currentTime = t;
    setCurrentTime(t);
  }, [androidNativeAudio]);

  // ── Play/Pause ──────────────────────────────────────────────────────────────
  const togglePlay = useCallback(async () => {
    const audio = audioRef.current;
    if ((!audio && !androidNativeAudio) || !isPlayerReady) return;

    if (isPlaying) {
      if (androidNativeAudio) {
        const status = await getNativeAudioStatus();
        await pauseNativeAudio();
        const elapsed = status.positionMs / 1000 - lastCheckpointAtSecondsRef.current;
        if (elapsed >= 30) {
          lastCheckpointAtSecondsRef.current = status.positionMs / 1000;
          setShowPauseCheckpoint(true);
        }
        setIsPlaying(false);
        return;
      }
      audio!.pause();
      const elapsed = audio!.currentTime - lastCheckpointAtSecondsRef.current;
      if (elapsed >= 30) {
        lastCheckpointAtSecondsRef.current = audio.currentTime;
        setShowPauseCheckpoint(true);
      }
      return;
    }

    setShowPauseCheckpoint(false);
    setShowExitConfirm(false);

    // Playback is independent of microphone permission and analysis.
    // Start the song first; microphone capture runs as a separate, non-blocking
    // task and can fail without preventing the backing track from playing.
    if (androidNativeAudio) {
      try {
        await playNativeAudio();
        setIsPlaying(true);
        if (!isMicActive) void startAnalysis();
      } catch (error) {
        toast({ title: "Playback failed", description: error instanceof Error ? error.message : "Unable to start native playback.", variant: "destructive" });
      }
      return;
    }

    try {
      const ctx = (audio as any)._audioCtx;
      if (ctx?.state === 'suspended') await ctx.resume();
    } catch { /* non-fatal */ }

    const playback = audio!.play();
    if (!isMicActive) void startAnalysis();

    try {
      await playback;
    } catch (err) {
      const name = (err as any)?.name;

      // AbortError: play() was interrupted by pause() or another play() call
      // before it completed. This is not a real error — just retry once.
      if (name === 'AbortError') {
        try { await audio.play(); } catch { /* give up silently */ }
        return;
      }

      // NotAllowedError: browser blocked autoplay — user must tap again
      if (name === 'NotAllowedError') {
        toast({ title: 'Playback blocked', description: 'Tap Play again (browser requires a direct user action).', variant: 'destructive' });
        return;
      }

      // InvalidStateError: audio element is in a broken state (e.g. src was
      // revoked). Reload the src and retry.
      if (name === 'InvalidStateError' || name === 'NotSupportedError') {
        try {
          const src = audio.src;
          audio.load();
          audio.src = src;
          await audio.play();
        } catch {
          toast({ title: 'Playback failed', description: 'Unable to resume. Try restarting the song.', variant: 'destructive' });
        }
        return;
      }

      toast({ title: 'Playback failed', description: 'Unable to start playback. Try another song.', variant: 'destructive' });
      return;
    }

  }, [androidNativeAudio, isPlaying, isPlayerReady, isMicActive, startAnalysis, toast]);

  // Space toggles the same player control as the on-screen Play/Pause button.
  // Leave native keyboard behaviour intact when focus is inside an interactive
  // control (including the Play button itself), a text field, or an open dialog.
  useEffect(() => {
    const handlePlayerShortcut = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (showResults || showExitConfirm || showPauseCheckpoint) return;

      const target = event.target;
      if (target instanceof HTMLElement && (
        target.isContentEditable ||
        target.closest('input, textarea, select, button, [role="button"], [role="slider"], [contenteditable="true"]')
      )) return;

      event.preventDefault();
      void togglePlay();
    };

    document.addEventListener('keydown', handlePlayerShortcut);
    return () => document.removeEventListener('keydown', handlePlayerShortcut);
  }, [togglePlay, showResults, showExitConfirm, showPauseCheckpoint]);

  // Start playback automatically once this track's separated backing audio is
  // ready. Browsers may still require a user gesture; togglePlay handles that
  // case and leaves the normal Play control available.
  useEffect(() => {
    if (!track?.id || !isPlayerReady || autoPlayAttemptedForRef.current === track.id) return;
    autoPlayAttemptedForRef.current = track.id;
    void togglePlay();
  }, [track?.id, isPlayerReady, togglePlay]);

  const toggleMic = useCallback(async () => {
    if (isMicActive) stopAnalysis();
    else await startAnalysis();
  }, [isMicActive, startAnalysis, stopAnalysis]);

  const enableLivePA = useCallback(async (showToast = false) => {
    if (livePAEnabled || livePAStartInFlightRef.current || !isMicActive) return;
    livePAStartInFlightRef.current = true;
    try {
      // Keep microphone gain independently adjustable from the instrumental.
      await setNativeLivePAVolume(livePAVolume / 100);
      await startNativeLivePA();
      // The speaker may disconnect while the native start crosses the bridge.
      // Do not leave an auto-started PA stream running on the phone speaker.
      if (!showToast && !bluetoothSpeakerConnectedRef.current) {
        await stopNativeLivePA();
        return;
      }
      setLivePAEnabled(true);
      livePADismissedForConnectionRef.current = false;
      livePAStartedForBluetoothRef.current = bluetoothSpeakerConnectedRef.current;
      if (showToast) {
        toast({
          title: 'Live PA on',
          description: 'Your microphone is amplified alongside the instrumental.',
        });
      }
    } catch (error) {
      setLivePAEnabled(false);
      // Avoid retrying every second against a failing route. A manual retry or
      // a fresh Bluetooth connection clears this suppression.
      if (!showToast) livePADismissedForConnectionRef.current = true;
      if (showToast) {
        toast({
          title: 'Could not start Live PA',
          description: error instanceof Error ? error.message : 'The speaker output could not be started.',
          variant: 'destructive',
        });
      } else {
        console.warn('[LivePA] Automatic start failed:', error);
      }
    } finally {
      livePAStartInFlightRef.current = false;
    }
  }, [livePAEnabled, isMicActive, livePAVolume, toast]);

  const toggleLivePA = useCallback(async () => {
    if (livePAEnabled) {
      try {
        await stopNativeLivePA();
        setLivePAEnabled(false);
        livePADismissedForConnectionRef.current = true;
        livePAStartedForBluetoothRef.current = false;
        toast({ title: 'Live PA off', description: 'Microphone scoring and instrumental playback continue.' });
      } catch (error) {
        toast({
          title: 'Could not stop Live PA',
          description: error instanceof Error ? error.message : 'Please try again.',
          variant: 'destructive',
        });
      }
      return;
    }
    livePADismissedForConnectionRef.current = false;
    await enableLivePA(true);
  }, [livePAEnabled, enableLivePA, toast]);

  // Poll Android's output-device inventory while on the singing screen. This
  // handles both a speaker already connected on entry and one paired mid-song.
  useEffect(() => {
    if (!nativeMicAvailable || !Capacitor.isNativePlatform()) return;
    let alive = true;
    const checkBluetoothRoute = async () => {
      let connected = false;
      try {
        connected = await isBluetoothSpeakerConnected();
      } catch {
        return;
      }
      if (!alive) return;

      if (!connected) {
        if (bluetoothSpeakerConnectedRef.current) {
          bluetoothSpeakerConnectedRef.current = false;
          livePADismissedForConnectionRef.current = false;
        }
        // Stop any PA session that was active on this Bluetooth connection,
        // including the narrow case where disconnect races with startup.
        if (livePAStartedForBluetoothRef.current) {
          livePAStartedForBluetoothRef.current = false;
          try { await stopNativeLivePA(); } catch { /* route is already gone */ }
          if (alive) setLivePAEnabled(false);
        }
        return;
      }

      bluetoothSpeakerConnectedRef.current = true;
      if (isMicActive && !livePADismissedForConnectionRef.current && !livePAEnabled) {
        void enableLivePA(false);
      }
    };

    void checkBluetoothRoute();
    const timer = window.setInterval(() => { void checkBluetoothRoute(); }, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [nativeMicAvailable, isMicActive, livePAEnabled, enableLivePA]);

  useEffect(() => {
    if (isMicActive || !livePAEnabled) return;
    setLivePAEnabled(false);
    livePAStartedForBluetoothRef.current = false;
    void stopNativeLivePA().catch(() => {});
  }, [isMicActive, livePAEnabled]);

  const toggleVocals = useCallback(() => {
    // Turning on from 0% (slider dragged to zero) would stay silent: restore the default.
    if (!vocalsEnabled && vocalsVolume === 0) setVocalsVolume(DEFAULT_VOCALS_VOLUME);
    setVocalsEnabled(v => !v);
  }, [vocalsEnabled, vocalsVolume]);

  const handleRestart = useCallback(() => {
    setCurrentTime(0);
    playedSecondsRef.current = 0;
    resetAccumulators();
    setShowResults(false);
    setShowExitConfirm(false);
    setShowPauseCheckpoint(false);
    lastCheckpointAtSecondsRef.current = 0;
    preEndTriggeredRef.current = false;
    autoSaveTriggeredRef.current = false;
    setScoreSaveStatus('idle');
    setGuestName('');
    separationStartedAtRef.current = null;
    setSeparationStartedAt(null);
    if (androidNativeAudio) {
      nativePositionRef.current = 0;
      void seekNativeAudio(0).catch(error => console.warn("[sing/native] restart seek failed", error));
    }
    if (audioRef.current) audioRef.current.currentTime = 0;
    if (vocalsAudioRef.current) vocalsAudioRef.current.currentTime = 0;
  }, [androidNativeAudio, resetAccumulators]);

  // ── Score submission ────────────────────────────────────────────────────────
  const submitScoreToLeaderboard = useCallback(async () => {
    if (!track) return;
    setScoreSaveStatus('saving');
    try {
      // Exact final values (resolves any phrase starts still pending).
      const snap = finalizeSession();
      const scoreRating = snap.rating;

      // In party mode, always use the entered/pre-filled singer name —
      // NEVER the host's own signed-in identity. Everyone sings from the
      // host's one device, so "user is signed in" tells us nothing about
      // who's actually performing right now.
      const isPartyMode = !!partyContext;
      // In a party the singer is known from the roster (participant_id ->
      // assigned_to, set when the host hit Play), so it is used directly. It
      // used to fall behind a typed name, which split that singer into two
      // rows on the party leaderboard the moment anyone touched the box.
      const displayName = isPartyMode
        ? (partyContext?.singerName || 'Guest')
        : (user && !user.is_anonymous)
          ? (user.user_metadata?.username || user.user_metadata?.full_name || 'Singer')
          : (guestName.trim() || 'Guest');

      const stageId = partyContext?.stageId ?? null;

      const { error } = await supabase.functions.invoke('submit-score', {
        body: {
          songTitle: track.title, songArtist: track.artist, trackId: track.id,
          score: snap.total, rating: scoreRating,
          // Column names are historical: timing_accuracy = Accuracy (pitch),
          // rhythm_accuracy = Flow, expression_accuracy = Expression.
          // Components with no data are sent as null.
          timingAccuracy: snap.accuracy === null ? null : Math.round(snap.accuracy),
          rhythmAccuracy: snap.flow === null ? null : Math.round(snap.flow),
          expressionAccuracy: snap.expression === null ? null : Math.round(snap.expression),
          durationSeconds: Math.round(duration),
          playedSeconds: Math.round(playedSecondsRef.current),
          thumbnailUrl: track.thumbnail, displayName, stageId,
          // Telemetry for future calibration; never changes the score.
          completionRatio: snap.completion === null ? null : Math.round(snap.completion * 1000) / 1000,
          voicedFrames: snap.voicedFrames,
          refActiveFrames: snap.refActiveFrames,
          noiseFloor: metrics.noiseFloorSnapshot > 0
            ? Math.round(metrics.noiseFloorSnapshot * 10000) / 10000
            : null,
          trackSource: track.source,
          trackLanguage: track.language ?? null,
        },
      });
      if (error) throw error;
      setScoreSaveStatus('saved');

      if (partyContext?.queueId) {
        try {
          await supabase.from('stage_queue').update({ status: 'completed', score: snap.total, rating: scoreRating }).eq('id', partyContext.queueId);
        } catch { /* non-fatal */ }
      }
    } catch (err) {
      console.error('[Score] Submit failed:', err);
      setScoreSaveStatus('failed');
    }
  }, [track, user, guestName, partyContext, duration, finalizeSession, metrics.noiseFloorSnapshot]);

  // Auto-save on song completion.
  // Signed-in users normally auto-save instantly (their identity is trusted).
  // A party submits immediately too: the singer comes from the roster, so
  // there is no name to correct, and the grace period only ever existed to
  // leave room for typing one. Waiting also held up the host screen, which
  // cannot offer the next song until this row reports completed.
  useEffect(() => {
    if (!showResults || autoSaveTriggeredRef.current) return;
    if (user || partyContext) {
      autoSaveTriggeredRef.current = true;
      submitScoreToLeaderboard();
    } else {
      autoSaveTimerRef.current = setTimeout(() => {
        if (!autoSaveTriggeredRef.current) { autoSaveTriggeredRef.current = true; submitScoreToLeaderboard(); }
      }, 9000);
      return () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current); };
    }
  }, [showResults, submitScoreToLeaderboard, user, partyContext]);

  const handleManualSubmit = useCallback(() => {
    if (autoSaveTriggeredRef.current) return;
    autoSaveTriggeredRef.current = true;
    submitScoreToLeaderboard();
  }, [submitScoreToLeaderboard]);

  // ── Back/exit guards ────────────────────────────────────────────────────────
  const isMidPerformance = () => !showResults && (isPlaying || (currentTime > 0 && metrics.scoredFrames > 0));

  const handleBackAttempt = useCallback((confirmLeave: () => void) => {
    if (isMidPerformance()) {
      wasPlayingBeforeExitPromptRef.current = isPlaying;
      if (isPlaying) {
        if (androidNativeAudio) void pauseNativeAudio().catch(() => {});
        else audioRef.current?.pause();
      }
      pendingConfirmLeaveRef.current = confirmLeave;
      setShowExitConfirm(true);
    } else {
      confirmLeave();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [androidNativeAudio, isPlaying, showResults, currentTime]);

  useBackGuard(handleBackAttempt);
  useBeforeUnloadGuard(isMidPerformance);

  const handleKeepSinging = useCallback(() => {
    setShowExitConfirm(false);
    if (wasPlayingBeforeExitPromptRef.current) {
      if (androidNativeAudio) void playNativeAudio().catch(() => {});
      else audioRef.current?.play().catch(() => {});
    }
  }, [androidNativeAudio]);

  // ── Leaving the page ────────────────────────────────────────────────────────
  // A party song is marked 'singing' the moment the host hits Play, and only
  // ever becomes 'completed' when a score submits successfully. Every other way
  // out — back button, exit confirm, a failed submit, separation giving up,
  // closing the tab — used to leave the row stuck on 'singing'. The host screen
  // renders "On stage now" instead of a Play button whenever such a row exists,
  // so one abandoned song killed the party for everyone with no way back.
  //
  // releasePartySong hands the song back to the queue. The .eq('status',
  // 'singing') guard makes it atomic and idempotent: a song that already
  // completed matches nothing, so this can run on any exit path, including
  // unmount after a successful performance, without dragging a finished song
  // back into the queue.
  const partyContextRef = useRef(partyContext);
  useEffect(() => { partyContextRef.current = partyContext; }, [partyContext]);

  const releasePartySong = useCallback(async () => {
    const queueId = partyContextRef.current?.queueId;
    if (!queueId) return;
    try {
      await supabase
        .from('stage_queue')
        .update({ status: 'queued' })
        .eq('id', queueId)
        .eq('status', 'singing');
    } catch (e) {
      console.warn('[Party] could not release song back to the queue:', e);
    }
  }, []);

  // Where leaving this page goes. A song reached from a party returns to that
  // party — sending the singer home instead stranded the host, who then had to
  // find their way back before anyone could sing again.
  const exitPath = partyContext?.code ? `/party/${partyContext.code}/stage` : '/';

  /**
   * Leave the page: bank the score if one was earned, hand any unfinished
   * party song back to the queue, then navigate.
   *
   * The 70% rule was previously in a helper that nothing called — it was
   * orphaned when the exit dialog's Leave button was removed, so singing 90%
   * of a song and tapping back silently threw the score away. It lives here
   * now, on the path every exit actually takes.
   *
   * Submitting and releasing are both fired without awaiting, and the final
   * row state is correct in either order: a successful submit writes
   * 'completed' unconditionally, while the release only touches a row still
   * marked 'singing'. If the submit fails the release has already put the song
   * back in the queue, which is what should happen to a song nobody recorded.
   */
  const leaveSing = useCallback((destination?: string) => {
    const target = destination ?? (partyContextRef.current?.code
      ? `/party/${partyContextRef.current.code}/stage`
      : '/');

    if (duration > 0 && currentTime / duration >= 0.7 && !autoSaveTriggeredRef.current) {
      autoSaveTriggeredRef.current = true;
      void submitScoreToLeaderboard();
    }

    void releasePartySong();
    sessionStorage.removeItem('activePartyContext');
    navigate(target);
  }, [navigate, releasePartySong, duration, currentTime, submitScoreToLeaderboard]);

  // Safety net for the exits that never call leaveSing: hardware back, a route
  // change from elsewhere, the tab being torn down.
  useEffect(() => () => { void releasePartySong(); }, [releasePartySong]);

  const handleNextClick = useCallback(() => {
    sessionStorage.removeItem('activePartyContext');
    navigate(exitPath);
  }, [navigate, exitPath]);

  // ── Share score card ────────────────────────────────────────────────────────
  const rating = getRating(totalScore);

  const generateScoreCardImage = useCallback((): Promise<Blob | null> => {
    return new Promise(resolve => {
      const W = 1080, H = 1080;
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d');
      if (!ctx) { resolve(null); return; }

      const bg = ctx.createLinearGradient(0, 0, 0, H);
      bg.addColorStop(0, '#1a0b2e'); bg.addColorStop(1, '#0a0612');
      ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';

      ctx.fillStyle = '#f472b6'; ctx.font = 'bold 44px sans-serif'; ctx.fillText('KaraokeParty', W/2, 110);
      ctx.fillStyle = '#fff'; ctx.font = '34px sans-serif'; ctx.fillText((track?.title || '').slice(0, 40), W/2, 175);
      ctx.fillStyle = '#a1a1aa'; ctx.font = '26px sans-serif'; ctx.fillText((track?.artist || '').slice(0, 50), W/2, 215);

      const ratingColors: Record<string,string> = { L:'#facc15',S:'#facc15',A:'#4ade80',B:'#60a5fa',C:'#fb923c',D:'#fb923c',F:'#f87171' };
      ctx.fillStyle = ratingColors[rating.letter] || '#facc15';
      ctx.font = 'bold 280px sans-serif'; ctx.fillText(rating.letter, W/2, 540);
      ctx.fillStyle = '#facc15'; ctx.font = 'bold 100px sans-serif'; ctx.fillText(String(totalScore), W/2, 660);

      [
        { label: 'Accuracy', val: metrics.accuracy },
        { label: 'Flow', val: metrics.flow },
        { label: 'Expression', val: metrics.expression },
      ].forEach(({ label, val }, i) => {
        const cx = (W/3) * i + W/6;
        ctx.fillStyle = '#fff'; ctx.font = 'bold 46px sans-serif'; ctx.fillText(pct(val), cx, 760);
        ctx.fillStyle = '#a1a1aa'; ctx.font = '26px sans-serif'; ctx.fillText(label, cx, 800);
      });

      ctx.fillStyle = '#a1a1aa'; ctx.font = '30px sans-serif'; ctx.fillText('Think you can beat me?', W/2, 960);
      ctx.fillStyle = '#f472b6'; ctx.font = 'bold 34px sans-serif'; ctx.fillText('karaokeparty.in', W/2, 1010);
      canvas.toBlob(resolve, 'image/png');
    });
  }, [rating, totalScore, track, metrics.accuracy, metrics.flow, metrics.expression]);

  const handleShareScore = useCallback(async () => {
    const text = `I scored ${totalScore} (${rating.letter}) singing "${track?.title || 'a song'}" on KaraokeParty! Think you can beat me?`;
    const url = 'https://karaokeparty.in';
    try {
      const blob = await generateScoreCardImage();
      if (blob) {
        const file = new File([blob], 'karaokeparty-score.png', { type: 'image/png' });
        if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'My KaraokeParty Score', text }); return; }
      }
      if (navigator.share) { await navigator.share({ title: 'My KaraokeParty Score', text, url }); return; }
      await navigator.clipboard.writeText(`${text} ${url}`);
      toast({ title: 'Copied to clipboard!', description: 'Paste anywhere to share.' });
    } catch (err) {
      if ((err as any)?.name !== 'AbortError') toast({ title: 'Could not share', variant: 'destructive' });
    }
  }, [totalScore, rating, track, generateScoreCardImage, toast]);

  // ── Shared score breakdown (used by all 3 overlays) ─────────────────────────
  const scoreBreakdown = (
    <ScoreBreakdown totalScore={totalScore} rating={rating} accuracy={metrics.accuracy} flow={metrics.flow} expression={metrics.expression} />
  );

  const checkpointMessage = ['L','S','A'].includes(rating.letter)
    ? "You're on fire! 🔥"
    : ['B','C'].includes(rating.letter)
      ? "You're doing great! Let's continue"
      : "Keep going, you've got this!";

  // ── Singer name input ─────────────────────────────────────────────────────
  // Only for a signed-out singer, where there is genuinely no name to use.
  //
  // Party mode used to show it too, on the reasoning that the signed-in user
  // is the HOST rather than whoever is holding the device. That was right
  // before parties had a roster. Now the singer is carried on the queue row
  // and arrives here as partyContext.singerName, so asking again is both
  // redundant and a way to get a name that disagrees with the roster.
  const needsNameInput = !user;
  const guestNameInput = needsNameInput && scoreSaveStatus === 'idle' ? (
    <div className="mb-4 flex flex-col items-center gap-1">
      {partyContext && (
        <p className="text-xs text-muted-foreground">Who's singing?</p>
      )}
      <input
        type="text"
        placeholder={partyContext ? 'Singer name' : 'Enter your name (optional)'}
        value={guestName}
        onChange={e => setGuestName(e.target.value)}
        onFocus={() => { if (autoSaveTimerRef.current) { clearTimeout(autoSaveTimerRef.current); autoSaveTimerRef.current = null; } }}
        maxLength={30}
        className="px-3 py-2 rounded-lg bg-white border-2 border-pink-500 text-foreground text-sm w-72 text-center placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary"
      />
    </div>
  ) : null;

  // ── Mid-song party actions ────────────────────────────────────────────────
  // The exit-confirm and pause dialogs both open with playback already paused
  // (handleBackAttempt pauses the audio; the checkpoint IS a paused state), so
  // a turn can be banked from here and the device handed on. Both actions are
  // spelled out rather than left to the back arrow, which is not obviously a
  // way back to the party.
  //
  // Saving marks the queue row completed, which ends the turn as far as the
  // host screen is concerned. That is the intent here — these dialogs only
  // appear when the singer is stopping — and resuming afterwards takes a
  // deliberate tap on play.
  const partyMidSongActions = partyContext ? (
    <div className="flex flex-col gap-2 mt-4">
      {scoreSaveStatus === 'idle' && (
        <Button
          onClick={handleManualSubmit}
          className="w-full h-11 rounded-full gradient-primary text-primary-foreground font-semibold"
        >
          <Save className="w-4 h-4 mr-2" /> Save score
        </Button>
      )}
      <Button variant="outline" className="w-full h-11 rounded-full" onClick={() => leaveSing()}>
        <Mic className="w-4 h-4 mr-2" /> Back to party
      </Button>
    </div>
  ) : null;

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div
      data-sing-root
      data-compact={compactLayout ? 'on' : undefined}
      className={`${isDark ? 'dark' : ''} h-[100dvh] bg-background flex flex-col overflow-hidden`}
    >

      {/* ── Header ── */}
      <header data-sing-chrome="header" className="glass border-b border-border px-3 py-2 flex items-center gap-2 shrink-0">
        <Button variant="ghost" size="icon" onClick={() => handleBackAttempt(() => leaveSing())}>
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <div className="flex-1 min-w-0">
          <h1 className="font-semibold text-sm truncate">{track?.title || 'Loading...'}</h1>
          <p className="text-xs text-muted-foreground truncate">{track?.artist}</p>
        </div>
        {/* Visible app control; the native plugin opens the Android Cast dialog. */}
        {canCast && (
          <Button
            variant="ghost"
            size="icon"
            onClick={handleCast}
            title="Cast to TV"
            aria-label="Cast to TV"
          >
            <Cast className="w-5 h-5" />
          </Button>
        )}
      </header>

      {/* ── Separation wait screen ──
          estimatedSeconds now comes from the song's length and real measured
          throughput (lib/separationEstimate.ts), corrected per device by the
          actual time of every fresh separation, plus cold-start time when
          the warmup ping showed the Modal container was cold. Replaces the
          fixed 60s (fast) / 75s (background) guesses from the old 56-89s era;
          a warm 5.3-min song now takes ~23s end to end. */}
      <SeparationWaitScreen
        track={track}
        isVisible={!separatedAudio && !!track}
        startedAt={separationStartedAt}
        failedMessage={!separatedAudio && !isLoadingFromCache ? separationError : null}
        onRetry={handleRetrySeparation}
        onPickAnother={() => leaveSing()}
        onFeedback={attempt ? handleLoadingFeedback : undefined}
        onPromptShown={handleFeedbackPromptShown}
        estimatedSeconds={estimateSeparationSeconds({
          songSeconds: trackDurationSecs,
          tier: activeTier,
          cold: modalCold,
        })}
      />

      {/* ── End-of-song results dialog ── */}
      <Dialog open={showResults} onOpenChange={setShowResults}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border bg-background shadow-xl max-h-[90dvh] overflow-y-auto data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95">
            {/* Dialog header row: back (left) + title (center) + close (right) */}
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
              <button
                onClick={() => leaveSing()}
                aria-label="Back"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <span className="text-sm font-semibold text-muted-foreground tracking-wide uppercase">Your Score</span>
              <button
                onClick={() => setShowResults(false)}
                aria-label="Close"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="text-center px-6 pb-6">
              {scoreBreakdown}

              {/* A party turn ends here: the score is already on its way, the
                  singer is known, and the only thing left to do is hand the
                  device to whoever is next. Everything else on this dialog
                  either asked a question we can answer ourselves or navigated
                  out of the party.

                  "Again" is deliberately gone in a party: the queue row is
                  already completed, so re-singing would post a second score
                  for one turn and leave the host screen a song out of step. */}
              {partyContext ? (
                <>
                  <p className="text-sm text-muted-foreground mb-5">
                    sung by <span className="font-semibold text-foreground">{partyContext.singerName}</span>
                  </p>
                  <SaveStatus status={scoreSaveStatus} onRetry={submitScoreToLeaderboard} />
                  <Button
                    className="w-full h-12 mt-4 rounded-full gradient-primary text-primary-foreground text-base font-semibold"
                    onClick={() => leaveSing()}
                  >
                    <Mic className="w-5 h-5 mr-2" /> Back to party
                  </Button>
                </>
              ) : (
                <>
                  {guestNameInput}
                  {scoreSaveStatus === 'idle' && (
                    <div className="flex gap-3 justify-center mb-4">
                      <Button onClick={handleManualSubmit} size="sm" className="gradient-primary text-primary-foreground">
                        Submit Score
                      </Button>
                      <Button variant="outline" size="sm" onClick={handleRestart}>
                        <RotateCcw className="w-4 h-4 mr-1" /> Again
                      </Button>
                    </div>
                  )}
                  {scoreSaveStatus !== 'idle' && (
                    <div className="flex justify-center mb-4">
                      <Button variant="outline" size="sm" onClick={handleRestart}>
                        <RotateCcw className="w-4 h-4 mr-1" /> Again
                      </Button>
                    </div>
                  )}
                  <SaveStatus status={scoreSaveStatus} onRetry={submitScoreToLeaderboard} />
                  <div className="flex flex-wrap gap-3 justify-center mt-4">
                    <Button variant="outline" size="sm" onClick={() => leaveSing()}>
                      <Home className="w-4 h-4 mr-1" /> Home
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleShareScore}>
                      <Share2 className="w-4 h-4 mr-1" /> Share
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => navigate('/leaderboard')}>
                      <Trophy className="w-4 h-4 mr-1" /> Scores
                    </Button>
                  </div>
                </>
              )}
            </div>
          </DialogPrimitive.Content>
        </DialogPortal>
      </Dialog>

      {/* ── Exit-confirm dialog ── */}
      <Dialog open={showExitConfirm} onOpenChange={setShowExitConfirm}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border bg-background shadow-xl max-h-[90dvh] overflow-y-auto data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95">
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
              <button
                onClick={() => leaveSing()}
                aria-label="Back"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <span className="text-sm font-semibold text-muted-foreground tracking-wide uppercase">How you're doing</span>
              <button
                onClick={() => setShowExitConfirm(false)}
                aria-label="Close"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="text-center px-6 pb-6">
              <p className="text-sm text-muted-foreground mb-4">Here's how you're doing so far</p>
              {scoreBreakdown}
              {guestNameInput}
              {/* Solo wording. A party gets partyMidSongActions below instead,
                  which pairs saving with an explicit way back to the party. */}
              {!partyContext && scoreSaveStatus === 'idle' && (
                <div className="mb-4">
                  <Button onClick={handleManualSubmit} size="sm" className="gradient-primary text-primary-foreground">Submit Score</Button>
                </div>
              )}
              <SaveStatus status={scoreSaveStatus} onRetry={submitScoreToLeaderboard} />
              {partyMidSongActions}
            </div>
          </DialogPrimitive.Content>
        </DialogPortal>
      </Dialog>

      {/* ── Pause checkpoint dialog ── */}
      <Dialog open={showPauseCheckpoint} onOpenChange={setShowPauseCheckpoint}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border bg-background shadow-xl max-h-[90dvh] overflow-y-auto data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95">
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
              <button
                onClick={() => leaveSing()}
                aria-label="Back"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <span className="text-sm font-semibold text-muted-foreground tracking-wide uppercase">Checkpoint</span>
              <button
                onClick={() => setShowPauseCheckpoint(false)}
                aria-label="Close"
                className="p-2 rounded-full text-muted-foreground hover:bg-muted/50 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="text-center px-6 pb-6">
              <p className="text-sm font-semibold mb-4">{checkpointMessage}</p>
              {scoreBreakdown}
              {guestNameInput}
              {/* Solo wording. A party gets partyMidSongActions below instead,
                  which pairs saving with an explicit way back to the party. */}
              {!partyContext && scoreSaveStatus === 'idle' && (
                <div className="mb-4">
                  <Button onClick={handleManualSubmit} size="sm" className="gradient-primary text-primary-foreground">Submit Score</Button>
                </div>
              )}
              <SaveStatus status={scoreSaveStatus} onRetry={submitScoreToLeaderboard} />
              {partyMidSongActions}
            </div>
          </DialogPrimitive.Content>
        </DialogPortal>
      </Dialog>

      {/* ── Lyrics ── */}
      <div data-sing-chrome="content" className="flex-1 flex flex-col items-center justify-center px-4 py-6 overflow-hidden min-h-0">
        <div data-sing-chrome="stack" className="w-full max-w-4xl flex flex-col items-center gap-6">
          {/* Shown when lyrics are missing as well as when they are wrong.
              These used to be gated on lyrics.length > 0, which hid them in
              the one case where they are needed most: a song whose lyrics
              never arrived has nothing to refresh and nowhere to upload from,
              so the controls looked like they had been taken away. */}
          {(lyrics.length > 0 || lyricsNotFound) && (
            <div data-sing-chrome="helpers" className="flex items-center gap-2 flex-wrap justify-center">
              <button
                type="button"
                onClick={handleRefreshLyrics}
                disabled={refreshingLyrics}
                title="Search again for the best lyrics for this song"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground rounded-full px-3 py-1 border border-border hover:bg-muted transition-colors disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {refreshingLyrics ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                {refreshingLyrics
                  ? 'Refreshing lyrics…'
                  : lyricsNotFound ? 'Search again for lyrics' : 'Wrong lyrics? Refresh'}
              </button>
              <a
                href="https://lrclibup.boidu.dev/"
                target="_blank"
                rel="noopener noreferrer"
                title="Upload timed lyrics for this song to lrclib"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground rounded-full px-3 py-1 border border-border hover:bg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                Upload lyrics
              </a>
            </div>
          )}
          {lyrics.length > 0 && (lyricsInfo.mismatch || !lyricsInfo.synced) && (
            <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-full px-3 py-1 text-center">
              {lyricsInfo.mismatch
                ? 'These lyrics are from a different version of this song, so they are shown without timing.'
                : 'No timed lyrics for this song, so they are shown without timing.'}
            </p>
          )}
          {!isPlayerReady && lyrics.length === 0 && !lyricsNotFound ? (
            <div className="text-center py-8">
              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mx-auto mb-3 animate-pulse">
                <Play className="w-6 h-6 text-muted-foreground" />
              </div>
              <p className="text-sm text-muted-foreground">Loading audio...</p>
            </div>
          ) : lyricsNotFound ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground mb-3">Lyrics not found</p>
              <button onClick={() => track && fetchLyrics(track.title, track.artist, track.album, track.duration, track.language)} className="text-sm text-primary underline underline-offset-4">
                Try again
              </button>
            </div>
          ) : lyrics.length === 0 ? (
            <div className="text-center py-8">
              <div className="animate-shimmer h-10 rounded-lg mb-3 w-64" />
              <div className="animate-shimmer h-10 rounded-lg mb-3 w-48" />
              <div className="animate-shimmer h-10 rounded-lg w-56" />
              <p className="text-muted-foreground mt-4 text-sm">Loading lyrics...</p>
            </div>
          ) : (
            lyrics.slice(Math.max(0, currentLineIndex - 1), currentLineIndex + 2).map((line, i) => {
              const actualIndex = Math.max(0, currentLineIndex - 1) + i;
              const isCurrent = actualIndex === currentLineIndex;
              const isPast = actualIndex < currentLineIndex;
              const nextLine = lyrics[actualIndex + 1];
              const lrcGap = nextLine ? Math.max(0.25, nextLine.time - line.time) : Math.max(0.25, duration - line.time);
              const effDur = vocalIntervals
                ? getLineSingingDuration(line.time, nextLine?.time ?? null, vocalIntervals, lrcGap)
                : (line.duration && line.duration > 0 ? line.duration : lrcGap);
              const lineProgress = isCurrent ? Math.min(1, Math.max(0, (currentTime - line.time) / effDur)) : isPast ? 1 : 0;
              // Grapheme clusters, NOT code points. [...line.text] would cut a
              // Devanagari mātrā away from its consonant into its own <span>,
              // leaving an orphan combining mark that the shaper renders as a
              // dotted circle (◌ी). See src/lib/graphemes.ts.
              const chars = splitGraphemes(line.text);
              const highlighted = isCurrent ? Math.floor(lineProgress * chars.length) : isPast ? chars.length : 0;

              return (
                <div key={actualIndex} data-sing-lyric={isCurrent ? 'current' : 'other'} className={`text-center transition-all duration-300 w-full ${
                  isCurrent
                    ? 'text-4xl md:text-5xl font-bold scale-100 opacity-100 leading-normal'
                    : 'text-2xl md:text-3xl opacity-50 scale-95 leading-normal'
                }`}>
                  {chars.map((char, ci) => (
                    <span key={ci} className={ci < highlighted ? (isPast ? 'text-primary/70' : 'text-primary') : 'text-muted-foreground'}>
                      {char}
                    </span>
                  ))}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* ── Bottom panel: score + controls ── */}
      <div data-sing-chrome="panel" className="glass border-t border-border px-4 pt-3 pb-3 shrink-0">

        {/* Score row: metrics left | score centre | rating right */}
        <div className="flex items-end justify-between mb-3 max-w-4xl mx-auto">
          {isMicActive ? (
            <div className="flex flex-col gap-1 min-w-[56px]">
              {/* Session values, the same numbers the final score is built
                  from. They only change while a frame is being scored. */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">Acc</span>
                <span className="text-xs font-semibold text-blue-500">{pct(metrics.accuracy)}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">Flow</span>
                <span className="text-xs font-semibold text-green-500">{pct(metrics.flow)}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">Expr</span>
                <span className="text-xs font-semibold text-purple-500">{pct(metrics.expression)}</span>
              </div>
            </div>
          ) : <div className="min-w-[56px]" />}

          <p className="text-6xl font-bold text-gradient-gold leading-none text-center">{totalScore}</p>
          <div className={`text-5xl font-bold leading-none min-w-[40px] text-right ${rating.color}`}>{rating.letter}</div>
        </div>

        {/* Progress bar */}
        <div className="max-w-4xl mx-auto mb-3">
          <div
            className="h-1 bg-muted rounded-full cursor-pointer"
            onClick={e => { const r = e.currentTarget.getBoundingClientRect(); handleSeek((e.clientX - r.left) / r.width * duration); }}
          >
            <div className="h-full bg-primary rounded-full transition-none" style={{ width: `${duration > 0 ? (currentTime / duration) * 100 : 0}%` }} />
          </div>
          <div className="flex justify-between text-[10px] text-muted-foreground mt-0.5">
            <span>{fmtTime(currentTime)}</span>
            <span>{fmtTime(duration)}</span>
          </div>
        </div>

        {/* Controls */}
        <div className="flex items-center justify-between max-w-4xl mx-auto mb-3">
          <Button
            variant="outline" size="icon" onClick={toggleMic} disabled={isMicStarting}
            className={`w-12 h-12 rounded-full ${isMicActive ? 'bg-primary text-primary-foreground border-primary' : ''}`}
          >
            {isMicStarting ? <Loader2 className="w-5 h-5 animate-spin" /> : isMicActive ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
          </Button>
          <Button
            size="lg" onClick={togglePlay}
            disabled={!isPlayerReady || isLoadingFromCache || !separatedAudio}
            className="gradient-primary text-primary-foreground w-16 h-16 rounded-full disabled:opacity-50 shadow-lg"
          >
            {isLoadingFromCache ? <Loader2 className="w-7 h-7 animate-spin" /> : isPlaying ? <Pause className="w-7 h-7" /> : <Play className="w-7 h-7 ml-0.5" />}
          </Button>
          <Button variant="outline" size="icon" onClick={handleRestart} className="w-12 h-12 rounded-full">
            <RotateCcw className="w-5 h-5" />
          </Button>
        </div>

        {/* Vocals slider */}
        {separatedAudio && (
          <div className="flex items-center gap-3 max-w-4xl mx-auto">
            <button
              onClick={toggleVocals}
              aria-label={vocalsEnabled ? 'Mute guide vocals' : 'Unmute guide vocals'}
              title={vocalsEnabled ? 'Mute guide vocals' : 'Unmute guide vocals'}
              className="shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <VocalsIcon className={`w-4 h-4 ${vocalsEnabled ? 'text-primary' : 'text-muted-foreground'}`} isActive={vocalsEnabled} />
            </button>
            {/* Named for what it is: the original singer's voice, mixed in as
                a guide to sing along to. "Vocals" read like a label for the
                singer's own voice, which is the one thing this does not
                control. Sits next to the icon it belongs to rather than
                across the row from it. */}
            <span className="text-[10px] text-muted-foreground shrink-0">Vocal guide</span>
            <Slider
              value={[vocalsEnabled ? vocalsVolume : 0]}
              onValueChange={v => {
                setVocalsVolume(v[0]);
                if (v[0] > 0 && !vocalsEnabled) setVocalsEnabled(true);
                if (v[0] === 0 && vocalsEnabled) setVocalsEnabled(false);
              }}
              max={100} min={0} step={5}
              className="flex-1"
            />
            <span className="text-[10px] text-muted-foreground w-7 text-right shrink-0">
              {vocalsEnabled ? `${vocalsVolume}%` : 'Off'}
            </span>
          </div>
        )}

        {androidNativeAudio && (
          <div className="flex flex-col gap-2 max-w-4xl mx-auto mt-3">
            <div className="flex items-center gap-3">
              <span className="text-[10px] text-muted-foreground w-16 shrink-0">Music</span>
              <Slider
                aria-label="Instrumental volume"
                value={[instrumentalVolume]}
                onValueChange={v => setInstrumentalVolume(v[0])}
                max={100} min={0} step={5}
                className="flex-1"
              />
              <span className="text-[10px] text-muted-foreground w-8 text-right">{instrumentalVolume}%</span>
            </div>
            {nativeMicAvailable && (
              <>
                <div className="flex items-center justify-between gap-3">
                  <Button
                    type="button"
                    variant={livePAEnabled ? "default" : "outline"}
                    size="sm"
                    disabled={!isMicActive}
                    onClick={toggleLivePA}
                    className={livePAEnabled ? "gradient-primary text-primary-foreground" : ""}
                  >
                    <Speaker className="w-4 h-4 mr-2" />
                    {livePAEnabled ? "Live PA On" : "Live PA Off"}
                  </Button>
                  <span className="text-[10px] text-muted-foreground text-right">
                    {isMicActive ? "Starts automatically when a Bluetooth speaker connects" : "Start the microphone to enable Live PA"}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-[10px] text-muted-foreground w-16 shrink-0">Live voice</span>
                  <Slider
                    aria-label="Live microphone volume"
                    value={[livePAVolume]}
                    onValueChange={v => setLivePAVolume(v[0])}
                    max={100} min={0} step={5}
                    className="flex-1"
                  />
                  <span className="text-[10px] text-muted-foreground w-8 text-right">{livePAVolume}%</span>
                </div>
                <p className="text-[10px] text-muted-foreground">
                  Adjust music and microphone independently. Device volume controls the combined speaker output.
                </p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default Sing;
