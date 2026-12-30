// =============================================================================
// Index.tsx — Home page
// CHANGELOG
// v1 — Original Lovable output. Lyrics popup, broken searchMultiple path.
// v2 — Removed lyrics popup. Direct navigation to Sing.tsx.
// v3 — Full rewrite.
//   - Dead imports removed (prefetchAudio removed — was a no-op)
//   - warmUpModal renamed from warmUpHFSpace
//   - Track selection checks IndexedDB first, only warms Modal on cache miss
//   - Trending logic extracted to useTrending hook inline
//   - UI redesigned: energetic hero, 2x2 mode grid, always-visible Sing button
//   - handleSingSoloClick and handleSelectTrack deduplicated
//     (both cleared activePartyContext — now done once in handleSelectTrack)
//   - prefetchAudio on onMouseEnter removed (was a no-op wrapper)
//   - source field widened to 'saavn' | 'youtube' (Gaana also returns 'saavn')
// v4 — every result click is recorded (lib/songAttempts.ts ->
//   song_attempts table): song, source, search words, row number, whether it
//   showed "Ready", device, and the user if signed in. Sing.tsx then records
//   how that pick ended (separated / failed / left while waiting / played).
// v5 — "How it works" + feedback section added below the mode grid.
//   AndroidManifest.xml duplicate INTERNET permission removed.
// v6 — CURRENT:
//   - YouTube (tier2 fallback) removed — only JioSaavn and Gaana are used.
//   - SOURCE_BADGE and Track.source updated: 'youtube' entry removed.
//   - MIN_RESULTS_BEFORE_YOUTUBE constant and its fallback block removed.
//   - Rule 4 fix: root div changed from h-[100dvh]+overflow-hidden to
//     min-h-[100dvh]; inner sections control their own overflow.
// =============================================================================

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Music, Loader2, Search, LogOut, User, Sun, Moon, Trophy, Zap, Clock, ChevronDown, Mic } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { useTheme } from "@/hooks/useTheme";
import { useBackGuard } from "@/hooks/useBackGuard";
import { startSongAttempt } from "@/lib/songAttempts";
import { useVocalSeparation, warmUpModal } from "@/hooks/useVocalSeparation";
import { fetchLyricsCached, parseDurationToSeconds } from "@/lib/lyricsClient";
import { mergeResultRows } from "@/lib/searchResults";
import { isVoiceSearchSupported, startVoiceSearch } from "@/lib/voiceSearch";
import {
  fetchMostPlayed,
  type MostPlayedClient,
  type MostPlayedTrack,
} from "@/lib/mostPlayed";

// ─── Types ────────────────────────────────────────────────────────────────────

// One width for every section (header, hero, search, cards, results) so they
// line up on phones, laptops and TVs. Literal class names for Tailwind.
const CONTAINER = "mx-auto w-full max-w-[72rem] 2xl:max-w-[96rem] px-4 sm:px-6";

// Where each search result comes from. Class names are written out in full
// (Tailwind only generates classes it can see in the source).
const SOURCE_BADGE: Record<string, { label: string; className: string }> = {
  saavn: { label: "JioSaavn", className: "border-teal-500/40 text-teal-600 dark:text-teal-400" },
  gaana: { label: "Gaana",    className: "border-red-500/40 text-red-600 dark:text-red-400" },
};

// One search result as a single button (keyboard / TV-remote friendly).
// Labels: source; "Ready" (already separated: starts instantly); a warning
// for versions over 12 minutes.
function ResultButton({ track, onSelect, compact = false, active = false, asOption = false, id, onMouseEnter }: {
  track: Track;
  onSelect: (t: Track) => void;
  compact?: boolean;
  active?: boolean;
  asOption?: boolean;
  id?: string;
  onMouseEnter?: () => void;
}) {
  return (
    <button
      type="button"
      data-result-card
      id={id}
      role={asOption ? "option" : undefined}
      aria-selected={asOption ? active : undefined}
      title={`${track.title} — ${track.artist}`}
      className={`w-full min-w-0 flex items-center gap-3 rounded-xl text-left hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${active ? 'bg-muted' : ''} ${compact ? 'p-1.5' : 'p-2'}`}
      onMouseEnter={onMouseEnter}
      onClick={() => onSelect(track)}
    >
      {!compact && (
        <div className="relative w-12 h-12 md:w-14 md:h-14 rounded-lg overflow-hidden bg-muted shrink-0">
          {track.thumbnail
            ? <img src={track.thumbnail} alt="" className="w-full h-full object-cover" loading="lazy" />
            : <div className="w-full h-full flex items-center justify-center">
                <Music className="w-5 h-5 text-muted-foreground" />
              </div>}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <p className={`${compact ? 'text-xs' : 'text-sm'} font-medium truncate`}>{track.title}</p>
        <p className="text-xs text-muted-foreground truncate">
          <span className={`inline-block align-middle mr-1.5 px-1.5 py-px rounded border text-[0.625rem] leading-tight font-medium ${SOURCE_BADGE[track.source]?.className ?? SOURCE_BADGE.saavn.className}`}>
            {SOURCE_BADGE[track.source]?.label ?? track.source}
          </span>
          {track.ready && (
            <span className="inline-flex items-center gap-0.5 align-middle mr-1.5 px-1.5 py-px rounded border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 text-[0.625rem] leading-tight font-medium">
              <Zap className="w-2.5 h-2.5" /> Ready
            </span>
          )}
          {track.long && (
            <span className="inline-flex items-center gap-0.5 align-middle mr-1.5 px-1.5 py-px rounded border border-amber-500/50 text-amber-700 dark:text-amber-400 text-[0.625rem] leading-tight font-medium">
              <Clock className="w-2.5 h-2.5" /> Long version
            </span>
          )}
          {track.artist}
          {track.duration ? ` · ${track.duration}` : ''}
          {track.playCount ? ` · ${formatPlayCount(track.playCount)}` : ''}
        </p>
      </div>
      {!compact && (
        <span className="gradient-primary text-primary-foreground shrink-0 text-xs font-medium h-8 rounded-full px-4 inline-flex items-center">
          Sing
        </span>
      )}
    </button>
  );
}

// One song as a grid card: artwork, then title, then artist and plays.
//
// Thumbnail-forward, the way a video or music feed is laid out, rather than
// the thin rows this page used to show. Artwork is square because album art
// is square — a 16:9 crop of it loses the middle of the sleeve.
//
// Still a single <button>, which is what lets a keyboard or a TV remote's
// D-pad move through the feed and pick something.
function SongCard({ track, onSelect }: { track: Track; onSelect: (t: Track) => void }) {
  const badge = SOURCE_BADGE[track.source] ?? SOURCE_BADGE.saavn;
  return (
    <button
      type="button"
      data-result-card
      title={`${track.title} — ${track.artist}`}
      onClick={() => onSelect(track)}
      className="group w-full min-w-0 text-left rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <div className="relative w-full aspect-square rounded-xl overflow-hidden bg-muted">
        {track.thumbnail
          ? <img
              src={track.thumbnail}
              alt=""
              loading="lazy"
              className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
            />
          : <div className="w-full h-full flex items-center justify-center">
              <Music className="w-8 h-8 text-muted-foreground" />
            </div>}

        {/* Already separated: this one starts the moment you tap it. Worth
            saying on the artwork, because it is the difference between
            singing now and waiting out a GPU job. */}
        {track.ready && (
          <span className="absolute top-1.5 left-1.5 inline-flex items-center gap-0.5 px-1.5 py-px rounded bg-background/85 backdrop-blur-sm text-emerald-600 dark:text-emerald-400 text-[0.625rem] font-medium">
            <Zap className="w-2.5 h-2.5" /> Ready
          </span>
        )}
        {track.long && (
          <span className="absolute top-1.5 right-1.5 inline-flex items-center gap-0.5 px-1.5 py-px rounded bg-background/85 backdrop-blur-sm text-amber-700 dark:text-amber-400 text-[0.625rem] font-medium">
            <Clock className="w-2.5 h-2.5" /> Long
          </span>
        )}
        {/* Duration sits on the artwork, where a feed card puts it. */}
        {track.duration && (
          <span className="absolute bottom-1.5 right-1.5 px-1.5 py-px rounded bg-black/75 text-white text-[0.625rem] font-medium tabular-nums">
            {track.duration}
          </span>
        )}
      </div>

      <p className="mt-2 text-sm font-medium leading-snug line-clamp-2">{track.title}</p>
      <p className="mt-0.5 text-xs text-muted-foreground truncate">
        {track.artist}
        {track.playCount ? ` · ${formatPlayCount(track.playCount)}` : ''}
      </p>
      <p className="mt-0.5 text-[0.625rem] text-muted-foreground/70 truncate">{badge.label}</p>
    </button>
  );
}

interface Track {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: string;
  source: "saavn" | "gaana";
  audioUrl: string;
  album?: string;
  language?: string;
  releaseDate?: string;
  year?: number;
  playCount?: number;
  ready?: boolean;          // already separated: starts instantly
  long?: boolean;           // over 12 min: shown with a warning
  altVersions?: Track[];    // same recording on other albums / sources
}

const RESULTS_PAGE = 24;   // cards shown before "Show more"

// Two across on a phone — album art is square, so one per row would waste
// half the screen — widening to five on a desktop.
const CARD_GRID = 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-3 gap-y-5 items-start';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatPlayCount(n: number): string {
  if (n >= 10_000_000) return (n / 10_000_000).toFixed(1) + 'Cr';
  if (n >= 100_000)    return (n / 100_000).toFixed(1) + 'L';
  if (n >= 1_000)      return Math.round(n / 1_000) + 'K';
  return String(n);
}

function cleanTitle(title: string): string {
  return title.replace(/\(.*?\)/g, '').replace(/\[.*?\]/g, '').replace(/-.*$/, '').trim();
}

// ─── Component ────────────────────────────────────────────────────────────────

const Index = () => {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, session, signOut } = useAuth();
  const { isDark, toggleTheme } = useTheme();
  const { isProcessing: isSeparating, separateVocals } = useVocalSeparation();

  const [query, setQuery] = useState('');
  const [suggestionTracks, setSuggestionTracks] = useState<Track[]>([]);
  const [suggestionLoading, setSuggestionLoading] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [langFilter, setLangFilter] = useState('');
  const [visibleCount, setVisibleCount] = useState(RESULTS_PAGE);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [feed, setFeed] = useState<MostPlayedTrack[]>([]);
  const [isLoadingFeed, setIsLoadingFeed] = useState(true);
  const [resolvingFeedId, setResolvingFeedId] = useState<string | null>(null);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const suggestionRequestRef = useRef(0);
  // Words of the search whose results are on screen (recorded with each click).
  const lastSearchRef = useRef('');
  const pendingConfirmLeaveRef = useRef<(() => void) | null>(null);
  const feedRef = useRef<MostPlayedTrack[]>([]);
  const artworkLookupRef = useRef(new Set<string>());
  const artworkCacheRef = useRef(new Map<string, string>());
  const feedMountedRef = useRef(false);
  const feedRefreshSequenceRef = useRef(0);

  // ── Language filter from Profile.tsx ───────────────────────────────────────
  useEffect(() => {
    if (!user) return;
    try {
      const stored = localStorage.getItem(`kp_lang_${user.id}`) || '';
      setLangFilter(stored);
    } catch {}

    const handler = (e: Event) => {
      setLangFilter((e as CustomEvent<string>).detail || '');
    };
    window.addEventListener('kp_lang_changed', handler);
    return () => window.removeEventListener('kp_lang_changed', handler);
  }, [user]);

  // Guard back button while separation is in progress
  useBackGuard((confirmLeave) => {
    if (isSeparating) {
      pendingConfirmLeaveRef.current = confirmLeave;
      setShowLeaveConfirm(true);
    } else {
      confirmLeave();
    }
  });

  // ── Most played on the platform ─────────────────────────────────────────────
  // Counts come from Karaoke Party's scores table (not catalogue play counts).
  // Every refresh replaces the whole ranked list, so a song that overtakes
  // another also moves to the correct card position.
  const refreshMostPlayed = useCallback(async () => {
    const requestId = ++feedRefreshSequenceRef.current;
    const { tracks: latestTracks, via } = await fetchMostPlayed(
      supabase as unknown as MostPlayedClient,
    );
    if (!feedMountedRef.current || requestId !== feedRefreshSequenceRef.current) return;

    // Preserve known Ready states for songs already on screen. Only ask the
    // edge function about newly entering cards, not all 24 cards every poll.
    const knownReady = new Map<string, boolean>(
      feedRef.current
        .filter(track => track.ready !== undefined)
        .map(track => [track.trackId, track.ready as boolean] as const),
    );
    const nextTracks = latestTracks.map(track => ({
      ...track,
      thumbnail: track.thumbnail || artworkCacheRef.current.get(track.trackId) || '',
      ...(knownReady.has(track.trackId) ? { ready: knownReady.get(track.trackId) } : {}),
    }));
    feedRef.current = nextTracks;
    setFeed(nextTracks);
    console.log(`[Index] Feed refreshed: ${nextTracks.length} tracks via ${via}`);

    // Older click rows predate thumbnail_url. Recover missing artwork once
    // from the existing catalogue search and retain it across 30s feed polls.
    const artworkCandidates = nextTracks.filter(track =>
      !track.thumbnail && !artworkLookupRef.current.has(track.trackId)
    );
    artworkCandidates.forEach(track => artworkLookupRef.current.add(track.trackId));
    let artworkCursor = 0;
    const resolveArtworkWorker = async () => {
      while (artworkCursor < artworkCandidates.length) {
        const candidate = artworkCandidates[artworkCursor++];
        try {
          const query = [candidate.title, candidate.artist].filter(Boolean).join(' ');
          const { data, error } = await supabase.functions.invoke('search-music', {
            body: { query, tier: candidate.source === 'gaana' ? 'gaana' : 'jiosaavn' },
          });
          if (error || !Array.isArray(data?.tracks)) continue;
          const normalizeArtworkText = (value: string) =>
            cleanTitle(value).toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
          const title = normalizeArtworkText(candidate.title);
          const artist = normalizeArtworkText(candidate.artist);
          const match = (data.tracks as Track[]).find(result =>
            normalizeArtworkText(result.title) === title &&
            (!artist || normalizeArtworkText(result.artist) === artist) &&
            typeof result.thumbnail === 'string' && result.thumbnail.length > 0
          ) ?? (data.tracks as Track[]).find(result =>
            normalizeArtworkText(result.title) === title &&
            typeof result.thumbnail === 'string' && result.thumbnail.length > 0
          );
          if (!match?.thumbnail || !feedMountedRef.current) continue;
          artworkCacheRef.current.set(candidate.trackId, match.thumbnail);
          const patched = feedRef.current.map(track =>
            track.trackId === candidate.trackId
              ? { ...track, thumbnail: match.thumbnail }
              : track
          );
          feedRef.current = patched;
          setFeed(patched);
        } catch (error) {
          console.warn('[Index] Most Played artwork lookup failed:', error);
        }
      }
    };
    void Promise.all([resolveArtworkWorker(), resolveArtworkWorker()]);

    const newTrackIds = nextTracks
      .filter(track => !knownReady.has(track.trackId))
      .map(track => track.trackId);
    if (newTrackIds.length === 0) return;

    try {
      const { data, error } = await supabase.functions.invoke('search-music', {
        body: { tier: 'ready-check', trackIds: newTrackIds },
      });
      if (!feedMountedRef.current || requestId !== feedRefreshSequenceRef.current) return;
      if (error) {
        console.warn('[Index] Most Played readiness check failed:', error);
        return;
      }
      const readyIds = new Set<string>(
        Array.isArray(data?.readyIds) ? data.readyIds : [],
      );
      const checkedIds = new Set(newTrackIds);
      const checkedTracks = feedRef.current.map(track => (
        checkedIds.has(track.trackId)
          ? { ...track, ready: readyIds.has(track.trackId) }
          : track
      ));
      feedRef.current = checkedTracks;
      setFeed(checkedTracks);
    } catch (error) {
      console.warn('[Index] Most Played readiness check failed:', error);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let refreshTimer: number | null = null;
    feedMountedRef.current = true;

    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      // Coalesce focus and visibility events into one database refresh.
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (alive) void refreshMostPlayed();
      }, 500);
    };

    // The feed is refreshed on entry, every 30 seconds while visible, and
    // immediately after the visitor returns to the app. This avoids exposing
    // individual score rows through Realtime while keeping counts current.
    void refreshMostPlayed()
      .catch(error => console.warn('[Index] Most Played refresh failed:', error))
      .finally(() => {
        if (alive) setIsLoadingFeed(false);
      });

    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshMostPlayed().catch(error => {
          console.warn('[Index] Most Played refresh failed:', error);
        });
      }
    }, 30_000);

    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);

    return () => {
      alive = false;
      feedMountedRef.current = false;
      feedRefreshSequenceRef.current++;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      window.clearInterval(pollTimer);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [refreshMostPlayed]);

  // ── Search ──────────────────────────────────────────────────────────────────
  const searchWithQuery = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    suggestionRequestRef.current++;
    setSuggestionTracks([]);
    setSuggestionLoading(false);
    setSuggestionsOpen(false);
    setActiveSuggestionIndex(-1);
    lastSearchRef.current = trimmed;
    setIsLoading(true);
    setHasSearched(true);
    setTracks([]);
    setVisibleCount(RESULTS_PAGE);
    setExpandedRows(new Set());

    const seenIds = new Set<string>();
    let firstResultShown = false;

    // Appends new results to whatever's already on screen — never replaces
    // or re-sorts the existing list, so nothing jumps around while the
    // user is looking at it. Whichever source answers first is what
    // appears first.
    const appendTracks = (newTracks: Track[]) => {
      const filtered = newTracks.filter((t: Track) => !seenIds.has(t.id));
      filtered.forEach((t: Track) => { seenIds.add(t.id); t.altVersions?.forEach(a => seenIds.add(a.id)); });
      if (filtered.length === 0) return;
      // A later source's copy of a song already on screen joins that row as
      // another version (rows never move); see lib/searchResults.ts.
      setTracks(prev => mergeResultRows(prev, filtered));
      if (!firstResultShown) {
        firstResultShown = true;
        setIsLoading(false); // clear the spinner the instant ANY source responds
      }
    };

    try {
      // JioSaavn and Gaana fired as two INDEPENDENT calls (not one call
      // that internally waits for both) — each renders the moment its own
      // response lands. Previously both were bundled into a single tier1
      // call that blocked on whichever was slower; if Gaana's Render
      // backend has cold-started after being idle, that alone could add
      // 30-50s to every search regardless of how fast JioSaavn answered.
      await Promise.all([
        supabase.functions.invoke('search-music', { body: { query: trimmed, tier: 'jiosaavn' } })
          .then(({ data, error }) => {
            if (error) { console.warn('[Index] JioSaavn search failed (non-fatal):', error); return; }
            const tracks: Track[] = data?.tracks ?? [];
            appendTracks(tracks);
          })
          .catch(err => console.warn('[Index] JioSaavn search failed (non-fatal):', err)),

        supabase.functions.invoke('search-music', { body: { query: trimmed, tier: 'gaana' } })
          .then(({ data, error }) => {
            if (error) { console.warn('[Index] Gaana search failed (non-fatal):', error); return; }
            const tracks: Track[] = data?.tracks ?? [];
            appendTracks(tracks);
          })
          .catch(err => console.warn('[Index] Gaana search failed (non-fatal):', err)),
      ]);

      setIsLoading(false); // covers the case where neither source returned anything
    } catch (err) {
      console.error('[Index] Search failed:', err);
      toast({ title: 'Search failed', description: 'Please try again', variant: 'destructive' });
      setTracks([]);
      setIsLoading(false);
    }
  }, [toast]);

  const handleSearchInputChange = useCallback((value: string) => {
    // Invalidate in-flight requests immediately, before React runs the effect.
    suggestionRequestRef.current++;
    setSuggestionTracks([]);
    setSuggestionLoading(value.trim().length >= 2);
    setActiveSuggestionIndex(-1);
    setSuggestionsOpen(value.trim().length >= 2);
    setQuery(value);
  }, []);

  // Search-as-you-type uses the same two existing catalogue endpoints and
  // the same append/grouping behaviour as the full search. Only the latest
  // query may update the dropdown; source result order is never re-sorted.
  useEffect(() => {
    const trimmed = query.trim();
    const requestId = ++suggestionRequestRef.current;

    if (!suggestionsOpen || trimmed.length < 2) {
      setSuggestionTracks([]);
      setSuggestionLoading(false);
      setActiveSuggestionIndex(-1);
      return;
    }

    const timer = window.setTimeout(async () => {
      if (requestId !== suggestionRequestRef.current) return;
      setSuggestionLoading(true);

      const seenIds = new Set<string>();
      let firstResultShown = false;

      const appendTracks = (newTracks: Track[]) => {
        if (requestId !== suggestionRequestRef.current) return;
        const filtered = newTracks.filter((track: Track) => !seenIds.has(track.id));
        filtered.forEach((track: Track) => {
          seenIds.add(track.id);
          track.altVersions?.forEach(alt => seenIds.add(alt.id));
        });
        if (filtered.length === 0) return;

        setSuggestionTracks(prev => mergeResultRows(prev, filtered));
        if (!firstResultShown) {
          firstResultShown = true;
          setSuggestionLoading(false);
        }
      };

      await Promise.all([
        supabase.functions.invoke('search-music', { body: { query: trimmed, tier: 'jiosaavn' } })
          .then(({ data, error }) => {
            if (requestId !== suggestionRequestRef.current) return;
            if (error) {
              console.warn('[Index] JioSaavn suggestions failed (non-fatal):', error);
              return;
            }
            appendTracks(data?.tracks ?? []);
          })
          .catch(error => {
            if (requestId === suggestionRequestRef.current)
              console.warn('[Index] JioSaavn suggestions failed (non-fatal):', error);
          }),

        supabase.functions.invoke('search-music', { body: { query: trimmed, tier: 'gaana' } })
          .then(({ data, error }) => {
            if (requestId !== suggestionRequestRef.current) return;
            if (error) {
              console.warn('[Index] Gaana suggestions failed (non-fatal):', error);
              return;
            }
            appendTracks(data?.tracks ?? []);
          })
          .catch(error => {
            if (requestId === suggestionRequestRef.current)
              console.warn('[Index] Gaana suggestions failed (non-fatal):', error);
          }),
      ]);

      if (requestId === suggestionRequestRef.current) setSuggestionLoading(false);
    }, 300);

    return () => window.clearTimeout(timer);
  }, [query, suggestionsOpen]);

  const handleSearch = useCallback(() => {
    searchWithQuery(query);
  }, [query, searchWithQuery]);


  // ── Voice search ────────────────────────────────────────────────────────────
  // Capability-gated: the button only exists where the browser can actually
  // listen. Chrome, Edge and Safari 14.1+ can; Firefox cannot, and an Android
  // WebView may or may not depending on its build, because recognition is a
  // Chrome service rather than part of the WebView. A button that does nothing
  // on tap is worse than no button.
  const voiceSupported = useMemo(() => isVoiceSearchSupported(), []);
  const [listening, setListening] = useState(false);
  const stopListeningRef = useRef<(() => void) | null>(null);

  const stopListening = useCallback(() => {
    stopListeningRef.current?.();
    stopListeningRef.current = null;
    setListening(false);
  }, []);

  const handleVoiceSearch = useCallback(() => {
    if (listening) { stopListening(); return; }

    const stop = startVoiceSearch({
      onTranscript: (text, isFinal) => {
        // The box fills in while they speak, then searches once the engine
        // commits — no second tap to confirm what it already heard.
        handleSearchInputChange(text);
        if (isFinal) {
          stopListening();
          searchWithQuery(text);
        }
      },
      onError: reason => {
        stopListening();
        toast({ title: 'Voice search', description: reason, variant: 'destructive' });
      },
      onEnd: () => setListening(false),
    });

    if (!stop) return;
    stopListeningRef.current = stop;
    setListening(true);
  }, [listening, stopListening, searchWithQuery, handleSearchInputChange, toast]);

  // Recognition holds the microphone, and the scoring mic must be the only
  // thing holding it when a song starts.
  useEffect(() => stopListening, [stopListening]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' && suggestionsOpen && suggestionTracks.length > 0) {
      e.preventDefault();
      setActiveSuggestionIndex(index => Math.min(index + 1, Math.min(suggestionTracks.length, 8) - 1));
      return;
    }
    if (e.key === 'ArrowUp' && suggestionsOpen && suggestionTracks.length > 0) {
      e.preventDefault();
      setActiveSuggestionIndex(index => Math.max(index - 1, -1));
      return;
    }
    if (e.key === 'Escape' && suggestionsOpen) {
      e.preventDefault();
      setSuggestionsOpen(false);
      setActiveSuggestionIndex(-1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const active = activeSuggestionIndex >= 0
        ? suggestionTracks[activeSuggestionIndex]
        : undefined;
      if (suggestionsOpen && active) selectSuggestion(active);
      else handleSearch();
    }
  };

  // ── Track selection ─────────────────────────────────────────────────────────
  const handleSelectTrack = useCallback((track: Track, cachedSeparation?: { instrumentalUrl: string; vocalsUrl?: string; pitchUrl?: string; fromCache?: boolean }) => {
    // Record the click (row number counts result rows from 1; a pick from
    // "other versions" carries its row's number and isAlt).
    const rowsForSelection = suggestionTracks.length > 0 ? suggestionTracks : tracks;
    const row = rowsForSelection.findIndex(t => t.id === track.id || t.altVersions?.some(a => a.id === track.id));
    startSongAttempt({
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      thumbnail: track.thumbnail,
      source: track.source,
      durationSeconds: parseDurationToSeconds(track.duration) ?? null,
      ready: track.ready,
    }, {
      query: lastSearchRef.current,
      position: row >= 0 ? row + 1 : undefined,
      isAlt: row >= 0 && tracks[row].id !== track.id,
      accessToken: session?.access_token ?? null,
    });

    // Store track for Sing.tsx to consume
    sessionStorage.setItem('selectedTrack', JSON.stringify(track));
    // Clear stale party context — this is a fresh solo session
    sessionStorage.removeItem('activePartyContext');
    sessionStorage.removeItem('prefetchedLyrics');

    // Prefetch lyrics in parallel — fire and forget
    fetchLyricsCached({
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: parseDurationToSeconds(track.duration),
      language: track.language,
    }).then(result => {
      // Whole result (lines + synced/mismatch flags), keyed to this track.
      if (result?.lyrics?.length > 0)
        sessionStorage.setItem('prefetchedLyrics', JSON.stringify({ ...result, trackId: track.id }));
    }).catch(() => {/* non-fatal */});

    if (cachedSeparation) {
      sessionStorage.setItem('prefetchedSeparatedAudio', JSON.stringify({ trackId: track.id, ...cachedSeparation }));
    } else {
      sessionStorage.removeItem('prefetchedSeparatedAudio');
      warmUpModal();
      separateVocals(track.audioUrl, 'fast', track.id, {
        title: track.title,
        artist: track.artist,
        durationSeconds: parseDurationToSeconds(track.duration) ?? 0,
      });
    }

    navigate(`/sing/${track.id}`);
  }, [navigate, separateVocals, tracks, suggestionTracks, session?.access_token]);

  const selectSuggestion = useCallback((track: Track) => {
    suggestionRequestRef.current++;
    lastSearchRef.current = query.trim();
    setSuggestionsOpen(false);
    setSuggestionTracks([]);
    setActiveSuggestionIndex(-1);
    handleSelectTrack(track);
  }, [query, handleSelectTrack]);

  // Ready Most Played cards use the shared processed-audio cache directly.
  // Catalogue lookup remains the fallback if either cached stem is unavailable.
  const handleFeedSelect = useCallback(async (item: MostPlayedTrack) => {
    if (resolvingFeedId) return;
    const q = [item.title, item.artist].filter(Boolean).join(' ');
    setQuery(q);
    lastSearchRef.current = q;
    setResolvingFeedId(item.trackId);

    try {
      if (item.ready) {
        const { data, error } = await supabase.functions.invoke('separate-vocals', {
          body: { action: 'cached', trackId: item.trackId },
        });
        if (!error && data?.ready && data?.instrumentalUrl && data?.vocalsUrl) {
          const cachedTrack: Track = {
            id: item.trackId,
            title: item.title,
            artist: item.artist,
            thumbnail: item.thumbnail,
            duration: '0:00',
            source: item.source === 'gaana' ? 'gaana' : 'saavn',
            audioUrl: '',
            language: item.language,
            ready: true,
          };
          handleSelectTrack(cachedTrack, {
            instrumentalUrl: data.instrumentalUrl,
            vocalsUrl: data.vocalsUrl,
            pitchUrl: data.pitchUrl,
            fromCache: true,
          });
          return;
        }
        if (error) console.warn('[Index] Most Played cache lookup failed; using catalogue fallback:', error);
      }

      const responses = await Promise.all([
        supabase.functions.invoke('search-music', { body: { query: q, tier: 'jiosaavn' } }),
        supabase.functions.invoke('search-music', { body: { query: q, tier: 'gaana' } }),
      ]);
      const candidates: Track[] = [];
      const seen = new Set<string>();
      for (const { data, error } of responses) {
        if (error) {
          console.warn('[Index] Most Played catalogue lookup failed:', error);
          continue;
        }
        for (const result of (data?.tracks ?? []) as Track[]) {
          for (const version of [result, ...(result.altVersions ?? [])]) {
            if (!version?.id || seen.has(version.id)) continue;
            seen.add(version.id);
            candidates.push(version);
          }
        }
      }

      const normalize = (value: string) => cleanTitle(value)
        .toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
      const wantedTitle = normalize(item.title);
      const wantedArtist = normalize(item.artist);
      const exactTitleMatches = candidates.filter(t => normalize(t.title) === wantedTitle);
      const exactArtistMatches = exactTitleMatches.filter(t => normalize(t.artist) === wantedArtist);
      const pool = exactArtistMatches.length
        ? exactArtistMatches
        : exactTitleMatches.length
          ? exactTitleMatches
          : candidates.slice(0, 1);
      const chosen = pool.reduce<Track | null>((best, current) => {
        if (!best) return current;
        const currentPlays = current.playCount ?? 0;
        const bestPlays = best.playCount ?? 0;
        if (currentPlays !== bestPlays) return currentPlays > bestPlays ? current : best;
        if (!!current.ready !== !!best.ready) return current.ready ? current : best;
        return best;
      }, null);

      if (!chosen) {
        toast({ title: 'Song not found', description: 'Try searching for this song instead.', variant: 'destructive' });
        return;
      }
      handleSelectTrack(chosen);
    } catch (error) {
      console.error('[Index] Could not open Most Played song:', error);
      toast({ title: 'Could not load song', description: 'Please try again.', variant: 'destructive' });
    } finally {
      setResolvingFeedId(null);
    }
  }, [handleSelectTrack, resolvingFeedId, toast]);

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-[100dvh] bg-background flex flex-col">
      {/* Android beta-tester ticker — shown at the very top of the homepage. */}
      <section
        aria-label="Android app beta testing invitation"
        className="shrink-0 overflow-hidden border-b border-primary/20 bg-gradient-to-r from-fuchsia-600 via-violet-600 to-indigo-600 text-white"
      >
        <div className={`${CONTAINER} flex min-h-11 items-center gap-3 py-2`}>
          <span className="shrink-0 rounded-full border border-white/30 bg-white/15 px-2 py-0.5 text-[0.625rem] font-bold uppercase tracking-wider">
            Android beta
          </span>
          <div className="min-w-0 flex-1 overflow-hidden">
            <div className="kp-beta-ticker whitespace-nowrap text-xs font-medium sm:text-sm">
              <span>Want to become a KaraokeParty Android beta tester? Help us test the app and share your feedback.</span>
              <span aria-hidden="true" className="px-8">•</span>
              <span aria-hidden="true">Want to become a KaraokeParty Android beta tester? Help us test the app and share your feedback.</span>
            </div>
          </div>
          <a
            href="https://groups.google.com/u/0/g/india-android-app-testers/c/llvXIN-9p1o"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-violet-700 shadow-sm transition hover:bg-white/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            Join Google Group <span aria-hidden="true">↗</span>
          </a>
        </div>
        <style>{`
          @keyframes kp-beta-ticker {
            from { transform: translateX(0); }
            to { transform: translateX(-50%); }
          }
          .kp-beta-ticker {
            display: inline-flex;
            width: max-content;
            animation: kp-beta-ticker 28s linear infinite;
          }
          @media (prefers-reduced-motion: reduce) {
            .kp-beta-ticker { animation: none; }
          }
        `}</style>
      </section>

      {/* Leave confirmation while separation is in progress */}
      <AlertDialog open={showLeaveConfirm} onOpenChange={setShowLeaveConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Song is being prepared</AlertDialogTitle>
            <AlertDialogDescription>
              AI is separating the vocals right now. Leaving will cancel this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <AlertDialogAction onClick={() => pendingConfirmLeaveRef.current?.()}>
              Leave anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Header: logo, central search, and navigation ── */}
      <header className="border-b border-border shrink-0">
        <div className={`${CONTAINER} flex flex-wrap lg:flex-nowrap items-center gap-3 py-2`}>
        <Link to="/" className="flex items-center gap-2 shrink-0">
          <img src="/app-icon.png" alt="KaraokeParty" className="w-8 h-8 rounded-lg" />
          <span className="text-base font-semibold max-[359px]:hidden">KaraokeParty.in</span>
        </Link>
        <div className="order-3 lg:order-none flex min-w-0 w-full lg:flex-1 lg:max-w-[42rem] items-center gap-2 lg:mx-auto">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              ref={searchInputRef}
              type="text"
              placeholder="Search"
              value={query}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={suggestionsOpen && query.trim().length >= 2}
              aria-controls="song-search-suggestions"
              aria-activedescendant={activeSuggestionIndex >= 0 ? `song-search-option-${activeSuggestionIndex}` : undefined}
              onChange={e => handleSearchInputChange(e.target.value)}
              onFocus={() => {
                if (query.trim().length >= 2) {
                  setSuggestionLoading(true);
                  setSuggestionsOpen(true);
                }
              }}
              onBlur={() => window.setTimeout(() => setSuggestionsOpen(false), 150)}
              onKeyDown={handleKeyDown}
              className={`pl-9 h-10 rounded-full bg-muted border-border text-sm ${voiceSupported ? 'pr-11' : ''}`}
            />
            {voiceSupported && (
              <button
                type="button"
                onClick={handleVoiceSearch}
                aria-label={listening ? 'Stop listening' : 'Search by voice'}
                aria-pressed={listening}
                title={listening ? 'Listening — tap to stop' : 'Search by voice'}
                className={`absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                  listening ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Mic className={`w-4 h-4 ${listening ? 'animate-pulse' : ''}`} />
              </button>
            )}
            {suggestionsOpen && query.trim().length >= 2 && (
              <div
                id="song-search-suggestions"
                role="listbox"
                aria-label="Song suggestions"
                onMouseDown={e => e.preventDefault()}
                className="absolute left-0 right-0 top-full z-50 mt-2 max-h-[min(65vh,28rem)] overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-xl"
              >
                {suggestionLoading && suggestionTracks.length === 0 && (
                  <div className="flex items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" /> Searching songs...
                  </div>
                )}
                {suggestionTracks.slice(0, 8).map((track, index) => (
                  <ResultButton
                    key={track.id}
                    track={track}
                    compact
                    asOption
                    id={`song-search-option-${index}`}
                    active={activeSuggestionIndex === index}
                    onMouseEnter={() => setActiveSuggestionIndex(index)}
                    onSelect={selectSuggestion}
                  />
                ))}
                {!suggestionLoading && suggestionTracks.length === 0 && (
                  <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                    No matching songs found.
                  </p>
                )}
              </div>
            )}
          </div>
          <Button
            onClick={handleSearch}
            disabled={isLoading || !query.trim()}
            size="icon"
            aria-label="Search songs"
            className="gradient-primary text-primary-foreground h-10 w-10 rounded-full shrink-0"
          >
            {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
          </Button>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {/* Plain <a>, not React Router's <Link>: /blog/ is a set of static
              HTML pages (public/blog/, for SEO), not an app route, so it needs
              a real page navigation. */}
          <a
            href="/blog/"
            className="hidden sm:inline-flex items-center h-8 px-3 rounded-full text-xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          >
            Blog
          </a>
          {/* Icon-only on phones: the full label collided with the site name below 640px. */}
          <Link
            to="/leaderboard"
            aria-label="Leaderboard"
            title="Leaderboard"
            className="inline-flex items-center gap-1 h-8 px-2 sm:px-3 rounded-full text-xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Trophy className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
            <span className="hidden sm:inline">Leaderboard</span>
          </Link>
          <Button variant="ghost" size="icon" onClick={toggleTheme} className="h-8 w-8 rounded-full">
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </Button>
          {user ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" className="h-8 w-8 rounded-full p-0">
                  <Avatar className="h-8 w-8">
                    <AvatarFallback className="gradient-primary text-primary-foreground text-xs">
                      {(user.user_metadata?.username || user.user_metadata?.full_name || user.email || '?').charAt(0).toUpperCase()}
                    </AvatarFallback>
                  </Avatar>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem className="gap-2 text-xs text-muted-foreground" disabled>
                  <User className="h-3 w-3" />
                  <span className="truncate">{user.email}</span>
                </DropdownMenuItem>
                <Link to="/profile">
                  <DropdownMenuItem className="gap-2">
                    <User className="h-4 w-4" /> Profile
                  </DropdownMenuItem>
                </Link>
                <DropdownMenuItem onClick={signOut} className="gap-2 text-destructive">
                  <LogOut className="h-4 w-4" /> Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Link to="/auth">
              <Button size="sm" className="gradient-primary text-primary-foreground h-8 text-xs rounded-full px-4">
                Sign in
              </Button>
            </Link>
          )}
        </div>
        </div>
      </header>

      {/* ── Hero and party actions ── */}
      {!hasSearched && (
        <section className="shrink-0 border-b border-border">
          <div className={`${CONTAINER} grid grid-cols-1 md:grid-cols-[minmax(0,1.05fr)_minmax(0,1.4fr)] items-center gap-6 py-5 md:py-7`}>
            <div>
              <h1 className="text-2xl md:text-3xl font-bold leading-tight mb-1">
                Instrumentalize any song.
                <br />
                Sing solo or with friends.
                <br />
                <span className="text-gradient">Get scored LIVE.</span>
              </h1>
              <p className="text-sm md:text-base text-muted-foreground leading-snug">
                AI separates vocals. Lyrics light up in sync.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {[
                { to: '/party/host', icon: '🎉', label: 'Host Party', sub: 'Start the stage' },
                { to: '/party/join', icon: '👥', label: 'Join Party', sub: 'Enter the code' },
              ].map(({ to, icon, label, sub }) => (
                <Link key={label} to={to} className="rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                  <div className="h-full min-h-28 p-4 md:p-5 flex flex-col justify-center gap-2 rounded-xl border border-transparent gradient-primary text-primary-foreground hover:brightness-110 transition-[filter] cursor-pointer">
                    <span className="text-2xl">{icon}</span>
                    <div>
                      <p className="text-sm font-medium">{label}</p>
                      <p className="text-xs text-primary-foreground/80">{sub}</p>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* ── Most played on the platform (shown when no search results) ── */}
      {!hasSearched && (
        <div className={`${CONTAINER} pt-2 pb-4`}>
          <h2 className="text-base font-semibold mb-3">Most played</h2>

          {isLoadingFeed ? (
            <div className={CARD_GRID}>
              {Array.from({ length: 10 }).map((_, i) => (
                <div key={i} className="min-w-0">
                  <div className="w-full aspect-square rounded-xl bg-muted animate-pulse" />
                  <div className="mt-2 h-3.5 w-4/5 rounded bg-muted animate-pulse" />
                  <div className="mt-1.5 h-3 w-2/5 rounded bg-muted animate-pulse" />
                </div>
              ))}
            </div>
          ) : feed.length === 0 ? (
            // Nothing sung yet, or scores could not be read. Either way this
            // is a feed, so it stays quiet rather than showing an error.
            <p className="text-sm text-muted-foreground">
              No songs have been sung here yet. Search for one above and be the first.
            </p>
          ) : (
            <div className={CARD_GRID}>
              {feed.map(item => (
                <button
                  key={item.trackId}
                  type="button"
                  data-feed-card
                  title={`${item.title} — ${item.artist}`}
                  onClick={() => handleFeedSelect(item)}
                  disabled={resolvingFeedId !== null}
                  className="group w-full min-w-0 text-left rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-70"
                >
                  <div className="relative w-full aspect-square rounded-xl overflow-hidden bg-muted">
                    {item.thumbnail
                      ? <img src={item.thumbnail} alt="" loading="lazy"
                          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105" />
                      : <div className="w-full h-full flex items-center justify-center">
                          <Music className="w-8 h-8 text-muted-foreground" />
                        </div>}
                    {item.ready && (
                      <span className="absolute top-1.5 left-1.5 inline-flex items-center gap-0.5 px-1.5 py-px rounded bg-background/85 backdrop-blur-sm text-emerald-600 dark:text-emerald-400 text-[0.625rem] font-medium">
                        <Zap className="w-2.5 h-2.5" /> Ready
                      </span>
                    )}
                    {resolvingFeedId === item.trackId && (
                      <span className="absolute inset-0 flex items-center justify-center bg-background/70 backdrop-blur-[2px]">
                        <Loader2 className="w-7 h-7 animate-spin text-primary" />
                      </span>
                    )}
                  </div>
                  <p className="mt-2 text-sm font-medium leading-snug line-clamp-2">{item.title}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground truncate">{item.artist}</p>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── How it works + Feedback (shown when no search results) ── */}
      {!hasSearched && (
        <div className="flex-1 overflow-y-auto">
          <div className={`${CONTAINER} py-6 space-y-10`}>

            {/* How it works */}
            <section>
              <h2 className="text-base font-semibold mb-4">How it works</h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {[
                  {
                    step: '1',
                    icon: '🔍',
                    title: 'Search any song',
                    body: 'Type a song name. We search JioSaavn and Gaana simultaneously and show you the best match in seconds.',
                  },
                  {
                    step: '2',
                    icon: '🎵',
                    title: 'AI removes the vocals',
                    body: 'A GPU-powered AI model strips the original singer\'s voice, leaving you a clean instrumental track. Usually ready in under 30 seconds.',
                  },
                  {
                    step: '3',
                    icon: '🎤',
                    title: 'Sing and get scored',
                    body: 'Lyrics light up in sync. Your mic is compared to the original singer\'s pitch in real time. You get an Accuracy, Flow, and Expression score at the end.',
                  },
                ].map(({ step, icon, title, body }) => (
                  <div key={step} className="flex gap-3 p-4 rounded-xl border border-border bg-background">
                    <div className="shrink-0 w-8 h-8 rounded-full gradient-primary flex items-center justify-center text-primary-foreground text-sm font-bold">
                      {step}
                    </div>
                    <div>
                      <p className="text-sm font-medium mb-1">{icon} {title}</p>
                      <p className="text-xs text-muted-foreground leading-relaxed">{body}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* Feedback */}
            <section className="pb-6">
              <h2 className="text-base font-semibold mb-1">Share your feedback</h2>
              <p className="text-xs text-muted-foreground mb-3">
                Something broken? Have a feature idea? I read every message.
              </p>
              <a
                href="mailto:parag.airun@gmail.com"
                className="inline-flex items-center gap-2 h-9 px-4 rounded-full border border-border bg-background text-sm hover:bg-muted transition-colors"
              >
                <span>✉️</span>
                parag.airun@gmail.com
              </a>
            </section>

          </div>
        </div>
      )}

      {/* ── Results ── */}
      {hasSearched && (
      <div className="flex-1 overflow-y-auto">
        <div className={`${CONTAINER} py-3`}>
          {/* Language filter chips — only shown while results are on screen */}
          {!isLoading && langFilter && (
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <span className="text-xs text-muted-foreground">Filtered:</span>
              <span className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full bg-primary/10 text-primary border border-primary/30">
                🌐 {langFilter.charAt(0).toUpperCase() + langFilter.slice(1)}
                <button
                  onClick={() => { setLangFilter(''); if (user) { try { localStorage.setItem(`kp_lang_${user.id}`, ''); } catch {} } }}
                  className="ml-0.5 hover:opacity-70 transition-opacity"
                  aria-label="Clear language filter"
                >×</button>
              </span>
              <span className="text-xs text-muted-foreground">
                · {tracks.filter(t => !langFilter || !t.language || t.language.toLowerCase() === langFilter).length} matches
              </span>
            </div>
          )}
          {isLoading ? (
            <div className="py-10 text-center">
              <Loader2 className="w-6 h-6 animate-spin text-primary mx-auto mb-2" />
              <p className="text-sm text-muted-foreground">Searching...</p>
            </div>
          ) : hasSearched && tracks.length === 0 ? (
            <p className="text-center text-sm text-muted-foreground py-10">
              No results. Try different keywords.
            </p>
          ) : tracks.length > 0 ? (
            (() => {
              // Apply language filter — show all when no filter, or when a track
              // has no language tag (we don't hide tracks we can't classify).
              const filteredTracks = langFilter
                ? tracks.filter(t => !t.language || t.language.toLowerCase() === langFilter)
                : tracks;
              const displayTracks = filteredTracks.length > 0 ? filteredTracks : tracks; // fall back to unfiltered if 0 matches
              const showingFiltered = langFilter && filteredTracks.length > 0 && filteredTracks.length < tracks.length;
              return (
            <>
              <p className="text-xs text-muted-foreground mb-2">
                {showingFiltered ? `${filteredTracks.length} of ${tracks.length}` : tracks.length} result{tracks.length !== 1 ? 's' : ''}
                {showingFiltered && <span className="ml-1 text-primary">(language filtered)</span>}
              </p>
              {/* The same cards as the feed, so searching and browsing look
                  like one page. Each card is a single <button>, which is what
                  lets a keyboard or a TV remote's D-pad move through them. */}
              <div className={CARD_GRID}>
                {displayTracks.slice(0, visibleCount).map(track => {
                  const alts = track.altVersions ?? [];
                  const open = expandedRows.has(track.id);
                  return (
                    <div key={track.id} className="min-w-0">
                      <SongCard track={track} onSelect={handleSelectTrack} />
                      {alts.length > 0 && (
                        <div className="mt-1">
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setExpandedRows(prev => {
                              const next = new Set(prev);
                              if (next.has(track.id)) next.delete(track.id); else next.add(track.id);
                              return next;
                            })}
                            className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground hover:text-foreground rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          >
                            <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
                            {open ? 'Hide' : `+${alts.length}`} other version{alts.length !== 1 ? 's' : ''}
                          </button>
                          {/* Alternates stay compact rows inside the card's
                              cell: a second grid of artwork here would read
                              as more results rather than as versions of one. */}
                          {open && (
                            <div className="mt-1 space-y-0.5">
                              {alts.map(alt => (
                                <ResultButton key={alt.id} track={alt} onSelect={handleSelectTrack} compact />
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {displayTracks.length > visibleCount && (
                <div className="py-4 text-center">
                  <Button variant="outline" size="sm" className="rounded-full text-xs"
                    onClick={() => setVisibleCount(n => n + RESULTS_PAGE)}>
                    Show more ({displayTracks.length - visibleCount} more)
                  </Button>
                </div>
              )}
            </>
              );
            })()
          ) : null}
        </div>
      </div>
      )}
    </div>
  );
};

export default Index;
