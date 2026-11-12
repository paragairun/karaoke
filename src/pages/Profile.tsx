// =============================================================================
// Profile.tsx — User profile page
// =============================================================================
// CHANGELOG
// v1 — Original. Card-heavy, no useCallback, profiles update error swallowed.
// v2 — Clean rewrite. Active parties, display name, password change.
// v3 — CURRENT: Full profile rebuild.
//   ADDED:
//   - Avatar initials from username (falls back to email, never blank)
//   - Song history: last 50 scores for this user, with rating badge, thumbnail,
//     score, accuracy/flow/expression breakdown, date — from scores table
//   - Party history: past hosted parties (is_active=false) with date and code
//   - Tab layout: Overview / Songs / Parties — keeps page scannable
//   FIXED:
//   - Avatar acronym now uses display name, not email
// =============================================================================

import { useEffect, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { useToast } from '@/hooks/use-toast';
import {
  ArrowLeft, Mic, Loader2, User, Lock, Save, X,
  Music2, Trophy, Calendar, Users, Star, ChevronRight,
} from 'lucide-react';

// ── Types ─────────────────────────────────────────────────────────────────────

interface ActiveStage {
  code: string;
  name: string;
  created_at: string;
}

interface PastStage {
  code: string;
  name: string;
  created_at: string;
  updated_at: string;
}

interface ScoreRow {
  id: string;
  song_title: string;
  song_artist: string | null;
  thumbnail_url: string | null;
  score: number;
  rating: string;
  timing_accuracy: number | null;   // Accuracy (pitch)
  rhythm_accuracy: number | null;   // Flow
  expression_accuracy: number | null;
  duration_seconds: number | null;
  stage_id: string | null;
  created_at: string;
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

// ── Sub-components ────────────────────────────────────────────────────────────

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-4 py-2 text-sm font-medium rounded-full transition-colors ${
        active
          ? 'gradient-primary text-primary-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground hover:bg-muted/60'
      }`}
    >
      {children}
    </button>
  );
}

function ScoreCard({ row }: { row: ScoreRow }) {
  return (
    <div className="flex items-start gap-3 p-3 rounded-xl bg-muted/40 hover:bg-muted/70 transition-colors">
      {/* Thumbnail */}
      {row.thumbnail_url ? (
        <img
          src={row.thumbnail_url}
          alt=""
          className="w-12 h-12 rounded-lg object-cover shrink-0"
          loading="lazy"
        />
      ) : (
        <div className="w-12 h-12 rounded-lg bg-muted flex items-center justify-center shrink-0">
          <Music2 className="w-5 h-5 text-muted-foreground" />
        </div>
      )}

      {/* Title + artist */}
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm truncate">{row.song_title}</p>
        {row.song_artist && (
          <p className="text-xs text-muted-foreground truncate">{row.song_artist}</p>
        )}
        {/* Breakdown */}
        <div className="flex gap-2 mt-1 flex-wrap">
          {row.timing_accuracy !== null && (
            <span className="text-xs text-muted-foreground">Acc {pct(row.timing_accuracy)}</span>
          )}
          {row.rhythm_accuracy !== null && (
            <span className="text-xs text-muted-foreground">Flow {pct(row.rhythm_accuracy)}</span>
          )}
          {row.expression_accuracy !== null && (
            <span className="text-xs text-muted-foreground">Exp {pct(row.expression_accuracy)}</span>
          )}
        </div>
        <p className="text-xs text-muted-foreground/60 mt-0.5">{formatDate(row.created_at)}{row.stage_id ? ' · 🎤 Party' : ''}</p>
      </div>

      {/* Score + rating */}
      <div className="flex flex-col items-end gap-1 shrink-0">
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${ratingColor(row.rating)}`}>
          {row.rating}
        </span>
        <span className="text-sm font-semibold tabular-nums">{row.score}</span>
      </div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

type Tab = 'overview' | 'songs' | 'parties';

export default function Profile() {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();

  // ── Identity ─────────────────────────────────────────────────────────────
  const [username, setUsername] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  // ── Parties ───────────────────────────────────────────────────────────────
  const [activeStages, setActiveStages] = useState<ActiveStage[]>([]);
  const [pastStages, setPastStages] = useState<PastStage[]>([]);
  const [loadingStages, setLoadingStages] = useState(true);
  const [endingCode, setEndingCode] = useState<string | null>(null);

  // ── Scores ────────────────────────────────────────────────────────────────
  const [scores, setScores] = useState<ScoreRow[]>([]);
  const [loadingScores, setLoadingScores] = useState(true);

  // ── UI ────────────────────────────────────────────────────────────────────
  const [tab, setTab] = useState<Tab>('overview');

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading) return;
    if (!user) { navigate('/auth', { state: { from: '/profile' } }); return; }
    setUsername(user.user_metadata?.username || user.user_metadata?.full_name || '');
  }, [user, authLoading, navigate]);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('stages')
      .select('code, name, created_at, updated_at, is_active')
      .eq('host_user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50)
      .then(({ data }) => {
        if (data) {
          setActiveStages((data as any[]).filter(s => s.is_active));
          setPastStages((data as any[]).filter(s => !s.is_active));
        }
        setLoadingStages(false);
      });
  }, [user]);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('scores')
      .select('id, song_title, song_artist, thumbnail_url, score, rating, timing_accuracy, rhythm_accuracy, expression_accuracy, duration_seconds, stage_id, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50)
      .then(({ data }) => {
        if (data) setScores(data as ScoreRow[]);
        setLoadingScores(false);
      });
  }, [user]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const handleEndParty = useCallback(async (code: string) => {
    if (!user) return;
    setEndingCode(code);
    const { error } = await supabase
      .from('stages')
      .update({ is_active: false })
      .eq('code', code)
      .eq('host_user_id', user.id);
    setEndingCode(null);
    if (error) {
      toast({ title: 'Could not end party', description: error.message, variant: 'destructive' });
    } else {
      const ended = activeStages.find(s => s.code === code);
      setActiveStages(prev => prev.filter(s => s.code !== code));
      if (ended) setPastStages(prev => [{ ...ended, updated_at: new Date().toISOString() }, ...prev]);
      toast({ title: 'Party ended' });
    }
  }, [user, toast, activeStages]);

  const handleSaveName = useCallback(async () => {
    if (!username.trim() || !user) return;
    setSavingName(true);
    try {
      const { error: authError } = await supabase.auth.updateUser({ data: { username: username.trim() } });
      if (authError) throw authError;
      const { error: profileError } = await supabase
        .from('profiles')
        .update({ username: username.trim() })
        .eq('user_id', user.id);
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

  // ── Loading guard ─────────────────────────────────────────────────────────

  if (authLoading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  // ── Derived display name for avatar ──────────────────────────────────────
  const displayName = username.trim() || user.email?.split('@')[0] || '';
  const initials = getInitials(displayName);

  // ── Stats ─────────────────────────────────────────────────────────────────
  const totalPartiesHosted = activeStages.length + pastStages.length;
  const bestScore = scores.length ? Math.max(...scores.map(s => s.score)) : null;
  const avgScore = scores.length
    ? Math.round(scores.reduce((a, s) => a + s.score, 0) / scores.length)
    : null;

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-background">

      {/* Header */}
      <header className="glass border-b border-border p-4 sticky top-0 z-50">
        <div className="max-w-xl mx-auto flex items-center gap-3">
          <Link to="/"><Button variant="ghost" size="icon"><ArrowLeft className="w-5 h-5" /></Button></Link>
          <div className="flex-1 min-w-0">
            <h1 className="font-semibold text-base">Your profile</h1>
            <p className="text-xs text-muted-foreground truncate">{user.email}</p>
          </div>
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
            {scores.length > 0 && (
              <p className="text-xs text-muted-foreground mt-0.5">{scores.length} song{scores.length !== 1 ? 's' : ''} sung</p>
            )}
          </div>
        </div>

        {/* Stats row */}
        {(scores.length > 0 || totalPartiesHosted > 0) && (
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-border bg-card p-3 text-center">
              <p className="text-xl font-bold text-primary">{scores.length}</p>
              <p className="text-xs text-muted-foreground">Songs</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3 text-center">
              <p className="text-xl font-bold text-primary">{bestScore ?? '—'}</p>
              <p className="text-xs text-muted-foreground">Best</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3 text-center">
              <p className="text-xl font-bold text-primary">{totalPartiesHosted}</p>
              <p className="text-xs text-muted-foreground">Parties</p>
            </div>
          </div>
        )}

        {/* Tabs */}
        <div className="flex gap-2 overflow-x-auto pb-1">
          <TabButton active={tab === 'overview'} onClick={() => setTab('overview')}>Overview</TabButton>
          <TabButton active={tab === 'songs'} onClick={() => setTab('songs')}>
            Songs {scores.length > 0 ? `(${scores.length})` : ''}
          </TabButton>
          <TabButton active={tab === 'parties'} onClick={() => setTab('parties')}>
            Parties {totalPartiesHosted > 0 ? `(${totalPartiesHosted})` : ''}
          </TabButton>
        </div>

        {/* ── Overview tab ── */}
        {tab === 'overview' && (
          <div className="space-y-4">

            {/* Active parties */}
            {!loadingStages && activeStages.length > 0 && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center gap-2 mb-3">
                  <Mic className="w-4 h-4 text-primary" />
                  <p className="font-medium text-sm">Active parties</p>
                </div>
                <p className="text-xs text-muted-foreground mb-3">Jump back into a party you left without ending</p>
                <div className="space-y-2">
                  {activeStages.map(stage => (
                    <div key={stage.code} className="flex items-center justify-between p-3 rounded-xl bg-muted/50">
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{stage.name}</p>
                        <p className="text-xs text-muted-foreground tracking-widest">{stage.code}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          size="sm" variant="outline"
                          className="text-destructive hover:text-destructive h-8 w-8 p-0"
                          onClick={() => handleEndParty(stage.code)}
                          disabled={endingCode === stage.code}
                          title="End party for everyone"
                        >
                          {endingCode === stage.code ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                        </Button>
                        <Link to={`/party/${stage.code}/stage`}>
                          <Button size="sm" className="gradient-primary text-primary-foreground h-8">Resume</Button>
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Recent songs preview */}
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
                  {scores.slice(0, 3).map(row => <ScoreCard key={row.id} row={row} />)}
                </div>
              </div>
            )}

            {/* Avg score */}
            {avgScore !== null && (
              <div className="rounded-2xl border border-border bg-card p-4 flex items-center gap-3">
                <Star className="w-5 h-5 text-yellow-500 shrink-0" />
                <div>
                  <p className="font-medium text-sm">Average score</p>
                  <p className="text-2xl font-bold text-primary">{avgScore}</p>
                </div>
              </div>
            )}

            {/* Display name */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-1">
                <User className="w-4 h-4" />
                <p className="font-medium text-sm">Display name</p>
              </div>
              <p className="text-xs text-muted-foreground mb-3">Shown on the leaderboard and in parties you host</p>
              <div className="flex gap-2">
                <Input
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  maxLength={30}
                  onKeyDown={e => e.key === 'Enter' && handleSaveName()}
                  className="h-11 flex-1"
                />
                <Button onClick={handleSaveName} disabled={savingName || !username.trim()} className="h-11 w-11 p-0 shrink-0">
                  {savingName ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                </Button>
              </div>
            </div>

            {/* Change password */}
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-3">
                <Lock className="w-4 h-4" />
                <p className="font-medium text-sm">Change password</p>
              </div>
              <div className="space-y-2">
                <Input
                  type="password" placeholder="New password"
                  value={newPassword} onChange={e => setNewPassword(e.target.value)}
                  className="h-11"
                />
                <Input
                  type="password" placeholder="Confirm new password"
                  value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleSavePassword()}
                  className="h-11"
                />
                <Button
                  onClick={handleSavePassword}
                  disabled={savingPassword || !newPassword || !confirmPassword}
                  className="w-full h-11 gradient-primary text-primary-foreground"
                >
                  {savingPassword && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                  Update password
                </Button>
              </div>
            </div>

          </div>
        )}

        {/* ── Songs tab ── */}
        {tab === 'songs' && (
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="flex items-center gap-2 mb-4">
              <Music2 className="w-4 h-4 text-primary" />
              <p className="font-medium text-sm">Song history</p>
            </div>
            {loadingScores ? (
              <div className="flex justify-center py-8">
                <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
              </div>
            ) : scores.length === 0 ? (
              <div className="text-center py-8">
                <Music2 className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
                <p className="text-sm text-muted-foreground">No songs sung yet.</p>
                <p className="text-xs text-muted-foreground/60 mt-1">Your scored performances will show up here.</p>
                <Link to="/">
                  <Button size="sm" className="mt-4 gradient-primary text-primary-foreground">
                    Pick a song
                  </Button>
                </Link>
              </div>
            ) : (
              <div className="space-y-2">
                {scores.map(row => <ScoreCard key={row.id} row={row} />)}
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
                    <div key={stage.code} className="flex items-center justify-between p-3 rounded-xl bg-muted/50">
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{stage.name}</p>
                        <p className="text-xs text-muted-foreground tracking-widest">{stage.code} · {formatDate(stage.created_at)}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          size="sm" variant="outline"
                          className="text-destructive hover:text-destructive h-8 w-8 p-0"
                          onClick={() => handleEndParty(stage.code)}
                          disabled={endingCode === stage.code}
                          title="End party"
                        >
                          {endingCode === stage.code ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                        </Button>
                        <Link to={`/party/${stage.code}/stage`}>
                          <Button size="sm" className="gradient-primary text-primary-foreground h-8">Resume</Button>
                        </Link>
                      </div>
                    </div>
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
                <div className="flex justify-center py-6">
                  <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                </div>
              ) : pastStages.length === 0 && activeStages.length === 0 ? (
                <div className="text-center py-6">
                  <Users className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
                  <p className="text-sm text-muted-foreground">No parties hosted yet.</p>
                  <Link to="/create-party">
                    <Button size="sm" className="mt-4 gradient-primary text-primary-foreground">
                      Host a party
                    </Button>
                  </Link>
                </div>
              ) : pastStages.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-4">No past parties — your active party is above.</p>
              ) : (
                <div className="space-y-2">
                  {pastStages.map(stage => (
                    <div key={stage.code} className="flex items-center justify-between p-3 rounded-xl bg-muted/40">
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{stage.name}</p>
                        <p className="text-xs text-muted-foreground tracking-widest">{stage.code}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-xs text-muted-foreground">{formatDate(stage.created_at)}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

          </div>
        )}

      </main>
    </div>
  );
}
