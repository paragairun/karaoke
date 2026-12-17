// =============================================================================
// Profile.tsx — User profile page
// =============================================================================
// CHANGELOG
// v1 — Original. Card-heavy, no useCallback.
// v2 — Clean rewrite. Active parties, display name, password change.
// v3 — Song history, party history, tabs, username-based avatar initials.
// v4 — CURRENT: Full feature set.
//   NEW:
//   1. Favourite songs — star any song from history; persisted in localStorage
//      keyed by user.id; favourites tab shows them, starred state shown on each row.
//   2. Personal leaderboard rank — queries profiles ordered by total_score and
//      finds the user's position (shown in the stats row).
//   3. Achievements / badges — 8 badges computed client-side from loaded data:
//      First Song, Party Animal, Centurion, High Scorer, S-Rater, Streak Singer,
//      Social Sharer, Party Host. Shown with emoji + name + "locked" state.
//   4. Song streak — consecutive calendar-days on which ≥1 song was scored;
//      computed from scores[].created_at.
//   5. Social share card — Canvas PNG: stats (songs, best score, avg, streak),
//      latest 3 song thumbnails, branding. Shares via Web Share API or copies.
//   6. Preferred language filter — stored in localStorage; shown as chips below
//      the search bar on Index. Profile lets user pick or clear it. The chosen
//      language label is passed to Index via a custom DOM event.
//      (Index.tsx reads this from localStorage on mount.)
//   7. Delete score — trash icon on each score row; Supabase DELETE + local
//      state update + re-derives streak/stats.
//   8. Party invite link — copy button on every party row (active + past).
// =============================================================================

import { useEffect, useState, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { createParty, rosterNamesOf } from '@/lib/createParty';
import { fetchHostedParties, type HostedParty } from '@/lib/hostedParties';
import { shareImageNative } from '@/lib/native';
import { useToast } from '@/hooks/use-toast';
import {
  ArrowLeft, Mic, Loader2, User, Lock, Save, X,
  Music2, Trophy, Calendar, Users, Star, ChevronRight,
  Heart, Trash2, Copy, Share2, Globe, Flame, Medal,
  CheckCircle2, RotateCcw, AlertCircle,
} from 'lucide-react';

// ── Types ─────────────────────────────────────────────────────────────────────

// The profile's view of a hosted party. Its column list lives in
// lib/hostedParties.ts, next to the note on why it is kept short.
type StageRow = HostedParty;

interface ScoreRow {
  id: string;
  song_title: string;
  song_artist: string | null;
  thumbnail_url: string | null;
  score: number;
  rating: string;
  timing_accuracy: number | null;
  rhythm_accuracy: number | null;
  expression_accuracy: number | null;
  duration_seconds: number | null;
  stage_id: string | null;
  created_at: string;
}

interface Badge {
  id: string;
  emoji: string;
  name: string;
  desc: string;
  earned: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const words = trimmed.split(/\s+/);
  if (words.length === 1) return words[0].charAt(0).toUpperCase();
  return (words[0].charAt(0) + words[words.length - 1].charAt(0)).toUpperCase();
}

function ratingColor(rating: string): string {
  switch (rating) {
    case 'L': return 'bg-purple-500 text-white';
    case 'S': return 'bg-pink-500 text-white';
    case 'A': return 'bg-emerald-500 text-white';
    case 'B': return 'bg-blue-500 text-white';
    case 'C': return 'bg-yellow-500 text-black';
    case 'D': return 'bg-orange-500 text-white';
    default:  return 'bg-muted text-muted-foreground';
  }
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function pct(v: number | null): string {
  if (v === null || v === undefined) return '—';
  return `${Math.round(v)}%`;
}

/** Consecutive calendar days (in user's TZ) on which at least one score was saved. */
function computeStreak(scores: ScoreRow[]): number {
  if (!scores.length) return 0;
  const days = new Set(
    scores.map(s => {
      const d = new Date(s.created_at);
      return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    }),
  );
  const today = new Date();
  let streak = 0;
  for (let i = 0; i < 365; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (days.has(key)) {
      streak++;
    } else if (i > 0) {
      break; // gap — streak ends
    }
    // If today has no entry, we still continue to yesterday (i===1 check would break
    // on first miss; allow today to be a "not sung yet today" without breaking streak).
    if (i === 0 && !days.has(key)) continue;
  }
  return streak;
}

function computeBadges(
  scores: ScoreRow[],
  stages: StageRow[],
  streak: number,
  hasShared: boolean,
): Badge[] {
  const partyCount = stages.length;
  const hasS = scores.some(s => s.rating === 'S' || s.rating === 'L');
  return [
    {
      id: 'first_song', emoji: '🎤', name: 'First Song',
      desc: 'Sang your first scored song',
      earned: scores.length >= 1,
    },
    {
      id: 'ten_songs', emoji: '🎵', name: 'Centurion',
      desc: 'Sang 10 or more songs',
      earned: scores.length >= 10,
    },
    {
      id: 'high_score', emoji: '🏆', name: 'High Scorer',
      desc: 'Scored 700 or more on a single song',
      earned: scores.some(s => s.score >= 700),
    },
    {
      id: 's_rating', emoji: '⭐', name: 'Star Performer',
      desc: 'Earned an S or L rating',
      earned: hasS,
    },
    {
      id: 'streak_3', emoji: '🔥', name: 'On a Streak',
      desc: 'Sang for 3 days in a row',
      earned: streak >= 3,
    },
    {
      id: 'party_host', emoji: '🎉', name: 'Party Host',
      desc: 'Hosted your first party',
      earned: partyCount >= 1,
    },
    {
      id: 'party_animal', emoji: '🦁', name: 'Party Animal',
      desc: 'Hosted 5 or more parties',
      earned: partyCount >= 5,
    },
    {
      id: 'sharer', emoji: '📸', name: 'Social Star',
      desc: 'Shared your stats card',
      earned: hasShared,
    },
  ];
}

const LANG_OPTS = [
  { code: 'hindi',   label: 'Hindi' },
  { code: 'english', label: 'English' },
  { code: 'punjabi', label: 'Punjabi' },
  { code: 'tamil',   label: 'Tamil' },
  { code: 'telugu',  label: 'Telugu' },
  { code: 'marathi', label: 'Marathi' },
  { code: 'bengali', label: 'Bengali' },
];

function getLangPref(userId: string): string {
  try { return localStorage.getItem(`kp_lang_${userId}`) || ''; } catch { return ''; }
}
function setLangPref(userId: string, lang: string) {
  try { localStorage.setItem(`kp_lang_${userId}`, lang); } catch {}
  // Notify Index.tsx on the same tab
  window.dispatchEvent(new CustomEvent('kp_lang_changed', { detail: lang }));
}

function getFavs(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`kp_favs_${userId}`);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
}
function saveFavs(userId: string, favs: Set<string>) {
  try { localStorage.setItem(`kp_favs_${userId}`, JSON.stringify([...favs])); } catch {}
}

// ── Sub-components ────────────────────────────────────────────────────────────

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-4 py-2 text-sm font-medium rounded-full transition-colors whitespace-nowrap ${
        active
          ? 'gradient-primary text-primary-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground hover:bg-muted/60'
      }`}
    >
      {children}
    </button>
  );
}

interface ScoreCardProps {
  row: ScoreRow;
  isFav: boolean;
  onToggleFav: (id: string) => void;
  onDelete: (id: string) => void;
  deleting: boolean;
}

function ScoreCard({ row, isFav, onToggleFav, onDelete, deleting }: ScoreCardProps) {
  return (
    <div className="flex items-start gap-3 p-3 rounded-xl bg-muted/40 hover:bg-muted/70 transition-colors">
      {row.thumbnail_url ? (
        <img src={row.thumbnail_url} alt="" className="w-12 h-12 rounded-lg object-cover shrink-0" loading="lazy" />
      ) : (
        <div className="w-12 h-12 rounded-lg bg-muted flex items-center justify-center shrink-0">
          <Music2 className="w-5 h-5 text-muted-foreground" />
        </div>
      )}

      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm truncate">{row.song_title}</p>
        {row.song_artist && <p className="text-xs text-muted-foreground truncate">{row.song_artist}</p>}
        <div className="flex gap-2 mt-1 flex-wrap">
          {row.timing_accuracy !== null && <span className="text-xs text-muted-foreground">Acc {pct(row.timing_accuracy)}</span>}
          {row.rhythm_accuracy !== null && <span className="text-xs text-muted-foreground">Flow {pct(row.rhythm_accuracy)}</span>}
          {row.expression_accuracy !== null && <span className="text-xs text-muted-foreground">Exp {pct(row.expression_accuracy)}</span>}
        </div>
        <p className="text-xs text-muted-foreground/60 mt-0.5">
          {formatDate(row.created_at)}{row.stage_id ? ' · 🎤 Party' : ''}
        </p>
      </div>

      <div className="flex flex-col items-end gap-1.5 shrink-0">
        <div className="flex items-center gap-1">
          <button
            onClick={() => onToggleFav(row.id)}
            aria-label={isFav ? 'Remove from favourites' : 'Add to favourites'}
            className="p-1 rounded-full hover:bg-muted/60 transition-colors"
          >
            <Heart className={`w-3.5 h-3.5 transition-colors ${isFav ? 'fill-pink-500 text-pink-500' : 'text-muted-foreground'}`} />
          </button>
          <button
            onClick={() => onDelete(row.id)}
            disabled={deleting}
            aria-label="Delete score"
            className="p-1 rounded-full hover:bg-destructive/10 transition-colors disabled:opacity-40"
          >
            {deleting
              ? <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />
              : <Trash2 className="w-3.5 h-3.5 text-muted-foreground hover:text-destructive transition-colors" />}
          </button>
        </div>
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${ratingColor(row.rating)}`}>{row.rating}</span>
        <span className="text-sm font-semibold tabular-nums">{row.score}</span>
      </div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

type Tab = 'overview' | 'songs' | 'favourites' | 'parties' | 'achievements' | 'settings';

/**
 * Shown in place of an empty state when a list failed to load.
 *
 * The distinction matters: "you have no parties" and "we could not read your
 * parties" look identical otherwise, and the second one used to be reported as
 * the first — by the person, days later, as a missing feature.
 */
function LoadError({ what, detail }: { what: string; detail: string }) {
  return (
    <div className="text-center py-6">
      <AlertCircle className="w-9 h-9 text-destructive/60 mx-auto mb-3" />
      <p className="text-sm text-foreground">Couldn't load your {what}.</p>
      <p className="text-xs text-muted-foreground mt-1 break-words px-4">{detail}</p>
      <Button size="sm" variant="outline" className="mt-4" onClick={() => window.location.reload()}>
        Try again
      </Button>
    </div>
  );
}

export default function Profile() {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();
  const shareCanvasRef = useRef<HTMLCanvasElement>(null);

  // ── Identity ─────────────────────────────────────────────────────────────
  const [username, setUsername] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  // ── Parties ───────────────────────────────────────────────────────────────
  const [stages, setStages] = useState<StageRow[]>([]);
  const [loadingStages, setLoadingStages] = useState(true);
  const [stagesError, setStagesError] = useState<string | null>(null);
  const [endingCode, setEndingCode] = useState<string | null>(null);
  const [rehostingCode, setRehostingCode] = useState<string | null>(null);

  // ── Scores ────────────────────────────────────────────────────────────────
  const [scores, setScores] = useState<ScoreRow[]>([]);
  const [loadingScores, setLoadingScores] = useState(true);
  const [scoresError, setScoresError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // ── Rank ─────────────────────────────────────────────────────────────────
  const [myRank, setMyRank] = useState<number | null>(null);

  // ── Favourites ────────────────────────────────────────────────────────────
  const [favIds, setFavIds] = useState<Set<string>>(new Set());

  // ── Language filter ───────────────────────────────────────────────────────
  const [langPref, setLangPrefState] = useState('');

  // ── Sharing ───────────────────────────────────────────────────────────────
  const [sharing, setSharing] = useState(false);
  const [hasShared, setHasShared] = useState(false);

  // ── UI ────────────────────────────────────────────────────────────────────
  const [tab, setTab] = useState<Tab>('overview');

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading) return;
    if (!user) { navigate('/auth', { state: { from: '/profile' } }); return; }
    setUsername(user.user_metadata?.username || user.user_metadata?.full_name || '');
    setFavIds(getFavs(user.id));
    setLangPrefState(getLangPref(user.id));
  }, [user, authLoading, navigate]);

  // Refetched when the tab regains focus as well as on mount: a party is
  // created on another route, and the browser can keep this page alive behind
  // it, which left a freshly hosted party missing until a manual reload.
  useEffect(() => {
    if (!user) return;
    let alive = true;

    const load = async () => {
      const { parties, error } = await fetchHostedParties(user.id);
      if (!alive) return;
      setStagesError(error);
      if (!error) setStages(parties);
      setLoadingStages(false);
    };

    load();
    const onFocus = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('scores')
      .select('id, song_title, song_artist, thumbnail_url, score, rating, timing_accuracy, rhythm_accuracy, expression_accuracy, duration_seconds, stage_id, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(100)
      .then(({ data, error }) => {
        if (error) {
          console.warn('[profile] scores query failed:', error);
          setScoresError(error.message);
        } else {
          setScoresError(null);
          setScores((data ?? []) as ScoreRow[]);
        }
        setLoadingScores(false);
      });
  }, [user]);

  // Personal rank — fetch profiles ordered by total_score, find position
  useEffect(() => {
    if (!user) return;
    supabase
      .from('profiles')
      .select('user_id, total_score')
      .order('total_score', { ascending: false })
      .limit(500)
      .then(({ data, error }) => {
        if (error) { console.warn('[profile] rank query failed:', error); return; }
        if (!data) return;
        const idx = data.findIndex((p: any) => p.user_id === user.id);
        if (idx >= 0) setMyRank(idx + 1);
      });
  }, [user]);

  // ── Derived ───────────────────────────────────────────────────────────────
  const activeStages = stages.filter(s => s.is_active);
  const pastStages   = stages.filter(s => !s.is_active);
  const streak       = computeStreak(scores);
  const badges       = user ? computeBadges(scores, stages, streak, hasShared) : [];
  const favScores    = scores.filter(s => favIds.has(s.id));
  const bestScore    = scores.length ? Math.max(...scores.map(s => s.score)) : null;
  const avgScore     = scores.length ? Math.round(scores.reduce((a, s) => a + s.score, 0) / scores.length) : null;
  const displayName  = username.trim() || user?.email?.split('@')[0] || '';
  const initials     = getInitials(displayName);

  // ── Actions ───────────────────────────────────────────────────────────────

  const handleToggleFav = useCallback((id: string) => {
    if (!user) return;
    setFavIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      saveFavs(user.id, next);
      return next;
    });
  }, [user]);

  const handleDeleteScore = useCallback(async (id: string) => {
    if (!user) return;
    setDeletingId(id);
    const { error } = await supabase.from('scores').delete().eq('id', id).eq('user_id', user.id);
    setDeletingId(null);
    if (error) {
      toast({ title: 'Could not delete', description: error.message, variant: 'destructive' });
    } else {
      setScores(prev => prev.filter(s => s.id !== id));
      setFavIds(prev => { const next = new Set(prev); next.delete(id); if (user) saveFavs(user.id, next); return next; });
      toast({ title: 'Score deleted' });
    }
  }, [user, toast]);

  const handleEndParty = useCallback(async (code: string) => {
    if (!user) return;
    setEndingCode(code);
    const { error } = await supabase.from('stages').update({ is_active: false }).eq('code', code).eq('host_user_id', user.id);
    setEndingCode(null);
    if (error) {
      toast({ title: 'Could not end party', description: error.message, variant: 'destructive' });
    } else {
      setStages(prev => prev.map(s => s.code === code ? { ...s, is_active: false } : s));
      toast({ title: 'Party ended' });
    }
  }, [user, toast]);

  /**
   * Starts a fresh party carrying the same name and roster. A group that sings
   * together every week should not retype five names every week.
   */
  const handleHostAgain = useCallback(async (stage: StageRow) => {
    if (!user) return;
    setRehostingCode(stage.code);
    try {
      const names = await rosterNamesOf(stage.id);
      const result = await createParty({
        name: stage.name,
        hostUserId: user.id,
        hostName: displayName || 'Host',
        participantNames: names,
      });

      if (!result.ok || !result.data) {
        toast({ title: result.error ?? 'Could not start party', variant: 'destructive' });
        return;
      }
      sessionStorage.setItem('pendingPartyStageId', result.data.stageId);
      navigate(`/party/${result.data.code}/stage`);
    } finally {
      setRehostingCode(null);
    }
  }, [user, displayName, navigate, toast]);

  const handleCopyPartyLink = useCallback((code: string) => {
    const url = `${window.location.origin}/party/${code}/queue`;
    try {
      navigator.clipboard.writeText(url);
      toast({ title: 'Invite link copied!', description: url });
    } catch {
      toast({ title: 'Copy failed', description: url });
    }
  }, [toast]);

  const handleSaveName = useCallback(async () => {
    if (!username.trim() || !user) return;
    setSavingName(true);
    try {
      const { error: authError } = await supabase.auth.updateUser({ data: { username: username.trim() } });
      if (authError) throw authError;
      const { error: profileError } = await supabase.from('profiles').update({ username: username.trim() }).eq('user_id', user.id);
      if (profileError) console.warn('[Profile] profiles sync failed:', profileError.message);
      toast({ title: 'Name updated' });
    } catch (e) {
      toast({ title: 'Could not update name', description: (e as Error).message, variant: 'destructive' });
    } finally {
      setSavingName(false);
    }
  }, [username, user, toast]);

  const handleSavePassword = useCallback(async () => {
    if (newPassword.length < 6) {
      toast({ title: 'Password too short', description: 'At least 6 characters', variant: 'destructive' });
      return;
    }
    if (newPassword !== confirmPassword) {
      toast({ title: "Passwords don't match", variant: 'destructive' });
      return;
    }
    setSavingPassword(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      toast({ title: 'Password updated' });
      setNewPassword('');
      setConfirmPassword('');
    } catch (e) {
      toast({ title: 'Could not update password', description: (e as Error).message, variant: 'destructive' });
    } finally {
      setSavingPassword(false);
    }
  }, [newPassword, confirmPassword, toast]);

  const handleSetLang = useCallback((code: string) => {
    if (!user) return;
    const next = langPref === code ? '' : code;
    setLangPrefState(next);
    setLangPref(user.id, next);
    toast({ title: next ? `Language filter: ${LANG_OPTS.find(l => l.code === next)?.label}` : 'Language filter cleared' });
  }, [user, langPref, toast]);

  // ── Share stats card ──────────────────────────────────────────────────────
  const handleShareStats = useCallback(async () => {
    if (!user) return;
    setSharing(true);
    try {
      const canvas = document.createElement('canvas');
      const W = 1080; const H = 1080;
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d')!;

      // Background gradient
      const grad = ctx.createLinearGradient(0, 0, W, H);
      grad.addColorStop(0, '#0f0a1e');
      grad.addColorStop(1, '#1a0a2e');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);

      // Decorative circles
      ctx.fillStyle = 'rgba(236,72,153,0.12)';
      ctx.beginPath(); ctx.arc(W * 0.85, H * 0.15, 220, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(139,92,246,0.10)';
      ctx.beginPath(); ctx.arc(W * 0.1, H * 0.8, 180, 0, Math.PI * 2); ctx.fill();

      // Branding
      ctx.fillStyle = '#f472b6';
      ctx.font = 'bold 36px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('KaraokeParty', 60, 70);
      ctx.fillStyle = '#a1a1aa';
      ctx.font = '24px sans-serif';
      ctx.fillText('karaokeparty.in', 60, 108);

      // Avatar circle
      const ax = W / 2, ay = 230, ar = 72;
      ctx.beginPath(); ctx.arc(ax, ay, ar, 0, Math.PI * 2);
      const avatarGrad = ctx.createLinearGradient(ax - ar, ay - ar, ax + ar, ay + ar);
      avatarGrad.addColorStop(0, '#ec4899'); avatarGrad.addColorStop(1, '#8b5cf6');
      ctx.fillStyle = avatarGrad; ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 56px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(initials, ax, ay + 20);

      // Name
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 52px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(displayName || 'Singer', W / 2, 360);

      // Stats grid
      const stats = [
        { label: 'Songs Sung', val: String(scores.length) },
        { label: 'Best Score', val: bestScore !== null ? String(bestScore) : '—' },
        { label: 'Avg Score',  val: avgScore !== null ? String(avgScore) : '—' },
        { label: 'Day Streak', val: streak > 0 ? `${streak} 🔥` : '—' },
      ];
      stats.forEach(({ label, val }, i) => {
        const col = i % 2, row = Math.floor(i / 2);
        const x = col === 0 ? W * 0.25 : W * 0.75;
        const y = 480 + row * 160;
        // Box
        ctx.fillStyle = 'rgba(255,255,255,0.07)';
        const bw = 380, bh = 120;
        ctx.beginPath();
        ctx.roundRect(x - bw / 2, y - bh / 2, bw, bh, 16);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 56px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(val, x, y + 14);
        ctx.fillStyle = '#a1a1aa';
        ctx.font = '24px sans-serif';
        ctx.fillText(label, x, y + 50);
      });

      // Footer
      ctx.fillStyle = '#a1a1aa'; ctx.font = '26px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('Can you beat my score? 🎤', W / 2, 940);

      // Rank badge
      if (myRank) {
        ctx.fillStyle = '#f472b6';
        ctx.font = 'bold 28px sans-serif'; ctx.textAlign = 'left';
        ctx.fillText(`Global rank #${myRank}`, 60, H - 50);
      }

      const text = `I've sung ${scores.length} songs on KaraokeParty! My best score is ${bestScore ?? '—'}. Can you beat it? karaokeparty.in`;

      // The Android WebView has no navigator.share; the app uses the native
      // share sheet instead and falls through to the web paths otherwise.
      if (await shareImageNative(canvas.toDataURL('image/png'), 'karaokeparty-stats.png', text, 'My KaraokeParty Stats')) {
        setHasShared(true);
        try { localStorage.setItem(`kp_shared_${user.id}`, '1'); } catch {}
        return;
      }

      const blob: Blob = await new Promise(res => canvas.toBlob(b => res(b!), 'image/png'));
      const file = new File([blob], 'karaokeparty-stats.png', { type: 'image/png' });
      let shared = false;
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'My KaraokeParty Stats', text });
        shared = true;
      } else if (navigator.share) {
        await navigator.share({ title: 'My KaraokeParty Stats', text, url: 'https://karaokeparty.in' });
        shared = true;
      } else {
        await navigator.clipboard.writeText(text);
        toast({ title: 'Stats copied to clipboard!' });
        shared = true;
      }
      if (shared) {
        setHasShared(true);
        try { localStorage.setItem(`kp_shared_${user.id}`, '1'); } catch {}
      }
    } catch (err) {
      if ((err as any)?.name !== 'AbortError')
        toast({ title: 'Could not share', variant: 'destructive' });
    } finally {
      setSharing(false);
    }
  }, [user, initials, displayName, scores, bestScore, avgScore, streak, myRank, toast]);

  // ── Loading guard ─────────────────────────────────────────────────────────

  if (authLoading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  // Load hasShared from localStorage once user is known
  // (run once — no dep array change needed after mount)
  const storedShared = (() => { try { return !!localStorage.getItem(`kp_shared_${user.id}`); } catch { return false; } })();
  if (storedShared && !hasShared) setHasShared(true);

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-background">
      <canvas ref={shareCanvasRef} className="hidden" />

      {/* Header */}
      <header className="glass border-b border-border p-4 sticky top-0 z-50">
        <div className="max-w-xl mx-auto flex items-center gap-3">
          <Link to="/"><Button variant="ghost" size="icon"><ArrowLeft className="w-5 h-5" /></Button></Link>
          <div className="flex-1 min-w-0">
            <h1 className="font-semibold text-base">Your profile</h1>
            <p className="text-xs text-muted-foreground truncate">{user.email}</p>
          </div>
          {/* Share stats */}
          <Button
            variant="outline" size="sm"
            onClick={handleShareStats}
            disabled={sharing || scores.length === 0}
            className="h-8 gap-1.5 text-xs rounded-full"
          >
            {sharing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Share2 className="w-3.5 h-3.5" />}
            Share
          </Button>
        </div>
      </header>

      <main className="max-w-xl mx-auto p-4 space-y-4">

        {/* Avatar + name hero */}
        <div className="rounded-2xl border border-border bg-card p-5 flex items-center gap-4">
          <div className="w-16 h-16 rounded-full gradient-primary flex items-center justify-center shrink-0 shadow-lg">
            <span className="text-2xl font-bold text-primary-foreground select-none">{initials}</span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-lg truncate">{displayName || 'No name set'}</p>
            <p className="text-xs text-muted-foreground truncate">{user.email}</p>
            <div className="flex items-center gap-3 mt-1 flex-wrap">
              {scores.length > 0 && (
                <span className="text-xs text-muted-foreground">{scores.length} song{scores.length !== 1 ? 's' : ''}</span>
              )}
              {streak > 0 && (
                <span className="text-xs text-orange-500 font-medium flex items-center gap-0.5">
                  <Flame className="w-3 h-3" /> {streak}-day streak
                </span>
              )}
              {myRank && (
                <span className="text-xs text-primary font-medium flex items-center gap-0.5">
                  <Trophy className="w-3 h-3" /> #{myRank} globally
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Stats row */}
        {(scores.length > 0 || stages.length > 0) && (
          <div className="grid grid-cols-4 gap-2">
            {[
              { label: 'Songs', val: scores.length },
              { label: 'Best',  val: bestScore ?? '—' },
              { label: 'Avg',   val: avgScore ?? '—' },
              { label: 'Rank',  val: myRank ? `#${myRank}` : '—' },
            ].map(({ label, val }) => (
              <div key={label} className="rounded-xl border border-border bg-card p-2.5 text-center">
                <p className="text-lg font-bold text-primary">{val}</p>
                <p className="text-[0.65rem] text-muted-foreground">{label}</p>
              </div>
            ))}
          </div>
        )}

        {/* Tabs */}
        <div className="flex gap-2 overflow-x-auto pb-1 -mx-4 px-4">
          <TabButton active={tab === 'overview'}      onClick={() => setTab('overview')}>Overview</TabButton>
          <TabButton active={tab === 'songs'}         onClick={() => setTab('songs')}>
            Songs{scores.length > 0 ? ` (${scores.length})` : ''}
          </TabButton>
          <TabButton active={tab === 'favourites'}    onClick={() => setTab('favourites')}>
            Favs{favScores.length > 0 ? ` (${favScores.length})` : ''}
          </TabButton>
          <TabButton active={tab === 'parties'}       onClick={() => setTab('parties')}>
            Parties{stages.length > 0 ? ` (${stages.length})` : ''}
          </TabButton>
          <TabButton active={tab === 'achievements'}  onClick={() => setTab('achievements')}>Badges</TabButton>
          <TabButton active={tab === 'settings'}      onClick={() => setTab('settings')}>Settings</TabButton>
        </div>

        {/* ── Overview tab ── */}
        {tab === 'overview' && (
          <div className="space-y-4">

            {/* Active parties quick-resume */}
            {!loadingStages && activeStages.length > 0 && (
              <div className="rounded-2xl border border-primary/40 bg-card p-4">
                <div className="flex items-center gap-2 mb-3">
                  <Mic className="w-4 h-4 text-primary" />
                  <p className="font-medium text-sm">Active parties</p>
                </div>
                <div className="space-y-2">
                  {activeStages.map(stage => (
                    <PartyRow
                      key={stage.code} stage={stage}
                      onEnd={handleEndParty} onCopy={handleCopyPartyLink}
                      endingCode={endingCode}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Recent songs */}
            {scores.length > 0 && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <Music2 className="w-4 h-4 text-primary" />
                    <p className="font-medium text-sm">Recent songs</p>
                  </div>
                  <button onClick={() => setTab('songs')} className="text-xs text-primary flex items-center gap-0.5">
                    See all <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
                <div className="space-y-2">
                  {scores.slice(0, 3).map(row => (
                    <ScoreCard
                      key={row.id} row={row}
                      isFav={favIds.has(row.id)}
                      onToggleFav={handleToggleFav}
                      onDelete={handleDeleteScore}
                      deleting={deletingId === row.id}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Badges preview */}
            {badges.some(b => b.earned) && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <Medal className="w-4 h-4 text-primary" />
                    <p className="font-medium text-sm">Badges</p>
                  </div>
                  <button onClick={() => setTab('achievements')} className="text-xs text-primary flex items-center gap-0.5">
                    See all <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {badges.filter(b => b.earned).map(b => (
                    <span key={b.id} title={b.desc} className="text-xl" role="img" aria-label={b.name}>{b.emoji}</span>
                  ))}
                </div>
              </div>
            )}

            {/* Empty state */}
            {scores.length === 0 && stages.length === 0 && !loadingScores && !loadingStages && !scoresError && !stagesError && (
              <div className="text-center py-10">
                <span className="text-5xl">🎤</span>
                <p className="text-sm text-muted-foreground mt-3">Nothing here yet — sing a song to get started!</p>
                <Link to="/"><Button size="sm" className="mt-4 gradient-primary text-primary-foreground">Pick a song</Button></Link>
              </div>
            )}
          </div>
        )}

        {/* ── Songs tab ── */}
        {tab === 'songs' && (
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="flex items-center gap-2 mb-4">
              <Music2 className="w-4 h-4 text-primary" />
              <p className="font-medium text-sm">Song history</p>
              {scores.length > 0 && <span className="text-xs text-muted-foreground ml-auto">{scores.length} songs</span>}
            </div>
            {loadingScores ? (
              <div className="flex justify-center py-8"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
            ) : scoresError ? (
              <LoadError what="song history" detail={scoresError} />
            ) : scores.length === 0 ? (
              <div className="text-center py-8">
                <Music2 className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
                <p className="text-sm text-muted-foreground">No songs sung yet.</p>
                <Link to="/"><Button size="sm" className="mt-4 gradient-primary text-primary-foreground">Pick a song</Button></Link>
              </div>
            ) : (
              <div className="space-y-2">
                {scores.map(row => (
                  <ScoreCard
                    key={row.id} row={row}
                    isFav={favIds.has(row.id)}
                    onToggleFav={handleToggleFav}
                    onDelete={handleDeleteScore}
                    deleting={deletingId === row.id}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* ── Favourites tab ── */}
        {tab === 'favourites' && (
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="flex items-center gap-2 mb-4">
              <Heart className="w-4 h-4 text-pink-500" />
              <p className="font-medium text-sm">Favourite songs</p>
            </div>
            {favScores.length === 0 ? (
              <div className="text-center py-8">
                <Heart className="w-10 h-10 text-muted-foreground/30 mx-auto mb-3" />
                <p className="text-sm text-muted-foreground">No favourites yet.</p>
                <p className="text-xs text-muted-foreground/60 mt-1">Tap the ♡ on any song in your history to star it.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {favScores.map(row => (
                  <ScoreCard
                    key={row.id} row={row}
                    isFav={true}
                    onToggleFav={handleToggleFav}
                    onDelete={handleDeleteScore}
                    deleting={deletingId === row.id}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* ── Parties tab ── */}
        {tab === 'parties' && (
          <div className="space-y-4">
            {/* Active */}
            {activeStages.length > 0 && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center gap-2 mb-3">
                  <Mic className="w-4 h-4 text-green-500" />
                  <p className="font-medium text-sm">Active now</p>
                </div>
                <div className="space-y-2">
                  {activeStages.map(stage => (
                    <PartyRow key={stage.code} stage={stage} onEnd={handleEndParty} onCopy={handleCopyPartyLink} endingCode={endingCode} />
                  ))}
                </div>
              </div>
            )}
            {/* Past */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-3">
                <Calendar className="w-4 h-4 text-primary" />
                <p className="font-medium text-sm">Past parties</p>
              </div>
              {loadingStages ? (
                <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
              ) : stagesError ? (
                <LoadError what="parties" detail={stagesError} />
              ) : pastStages.length === 0 && activeStages.length === 0 ? (
                <div className="text-center py-6">
                  <Users className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
                  <p className="text-sm text-muted-foreground">No parties hosted yet.</p>
                  <Link to="/party/host"><Button size="sm" className="mt-4 gradient-primary text-primary-foreground">Host a party</Button></Link>
                </div>
              ) : pastStages.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-4">No past parties — your active party is above.</p>
              ) : (
                <div className="space-y-2">
                  {pastStages.map(stage => (
                    <PartyRow key={stage.code} stage={stage} onEnd={handleEndParty} onCopy={handleCopyPartyLink} onHostAgain={handleHostAgain} endingCode={endingCode} rehostingCode={rehostingCode} past />
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Achievements tab ── */}
        {tab === 'achievements' && (
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="flex items-center gap-2 mb-4">
              <Medal className="w-4 h-4 text-primary" />
              <p className="font-medium text-sm">Badges</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {badges.map(b => (
                <div
                  key={b.id}
                  className={`p-3 rounded-xl border transition-colors ${
                    b.earned
                      ? 'border-primary/40 bg-primary/5'
                      : 'border-border bg-muted/20 opacity-50'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <span className="text-2xl">{b.emoji}</span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium flex items-center gap-1">
                        {b.name}
                        {b.earned && <CheckCircle2 className="w-3.5 h-3.5 text-primary shrink-0" />}
                      </p>
                      <p className="text-xs text-muted-foreground leading-snug mt-0.5">{b.desc}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground/60 text-center mt-4">
              {badges.filter(b => b.earned).length}/{badges.length} earned
            </p>
          </div>
        )}

        {/* ── Settings tab ── */}
        {tab === 'settings' && (
          <div className="space-y-4">

            {/* Display name */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-1">
                <User className="w-4 h-4" />
                <p className="font-medium text-sm">Display name</p>
              </div>
              <p className="text-xs text-muted-foreground mb-3">Shown on the leaderboard and in parties you host</p>
              <div className="flex gap-2">
                <Input
                  value={username} onChange={e => setUsername(e.target.value)}
                  maxLength={30} onKeyDown={e => e.key === 'Enter' && handleSaveName()}
                  className="h-11 flex-1"
                />
                <Button onClick={handleSaveName} disabled={savingName || !username.trim()} className="h-11 w-11 p-0 shrink-0">
                  {savingName ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                </Button>
              </div>
            </div>

            {/* Language filter */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-1">
                <Globe className="w-4 h-4" />
                <p className="font-medium text-sm">Preferred language</p>
              </div>
              <p className="text-xs text-muted-foreground mb-3">
                Filter search results by language on the home page. Tap to toggle; tap again to clear.
              </p>
              <div className="flex flex-wrap gap-2">
                {LANG_OPTS.map(opt => (
                  <button
                    key={opt.code}
                    onClick={() => handleSetLang(opt.code)}
                    className={`px-3 py-1.5 text-sm rounded-full border transition-colors ${
                      langPref === opt.code
                        ? 'gradient-primary text-primary-foreground border-transparent'
                        : 'border-border text-muted-foreground hover:bg-muted/60'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {langPref && (
                <button
                  onClick={() => handleSetLang(langPref)}
                  className="mt-2 text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
                >
                  Clear filter
                </button>
              )}
            </div>

            {/* Change password */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-3">
                <Lock className="w-4 h-4" />
                <p className="font-medium text-sm">Change password</p>
              </div>
              <div className="space-y-2">
                <Input type="password" placeholder="New password" value={newPassword} onChange={e => setNewPassword(e.target.value)} className="h-11" />
                <Input type="password" placeholder="Confirm new password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleSavePassword()} className="h-11" />
                <Button onClick={handleSavePassword} disabled={savingPassword || !newPassword || !confirmPassword} className="w-full h-11 gradient-primary text-primary-foreground">
                  {savingPassword && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                  Update password
                </Button>
              </div>
            </div>

          </div>
        )}

      </main>
    </div>
  );
}

// ── Party row (shared across overview + parties tab) ───────────────────────────

interface PartyRowProps {
  stage: StageRow;
  onEnd: (code: string) => void;
  onCopy: (code: string) => void;
  onHostAgain?: (stage: StageRow) => void;
  endingCode: string | null;
  rehostingCode?: string | null;
  past?: boolean;
}

function PartyRow({ stage, onEnd, onCopy, onHostAgain, endingCode, rehostingCode, past }: PartyRowProps) {
  return (
    <div className="flex items-center justify-between p-3 rounded-xl bg-muted/40">
      <div className="min-w-0">
        <p className="font-medium text-sm truncate">{stage.name}</p>
        <p className="text-xs text-muted-foreground tracking-widest">{stage.code} · {formatDate(stage.created_at)}</p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {/* Copy invite link */}
        <button
          onClick={() => onCopy(stage.code)}
          title="Copy invite link"
          className="p-1.5 rounded-full hover:bg-muted transition-colors"
        >
          <Copy className="w-3.5 h-3.5 text-muted-foreground" />
        </button>
        {past ? (
          onHostAgain && (
            <Button
              size="sm" variant="outline" className="h-8 gap-1.5"
              onClick={() => onHostAgain(stage)}
              disabled={rehostingCode === stage.code}
              title="Start a new party with the same singers"
            >
              {rehostingCode === stage.code
                ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                : <RotateCcw className="w-3.5 h-3.5" />}
              Host again
            </Button>
          )
        ) : (
          <>
            <Button
              size="sm" variant="outline"
              className="text-destructive hover:text-destructive h-8 w-8 p-0"
              onClick={() => onEnd(stage.code)}
              disabled={endingCode === stage.code}
              title="End party"
            >
              {endingCode === stage.code ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
            </Button>
            <Link to={`/party/${stage.code}/stage`}>
              <Button size="sm" className="gradient-primary text-primary-foreground h-8">Resume</Button>
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
