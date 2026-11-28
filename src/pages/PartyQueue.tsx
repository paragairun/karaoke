// =============================================================================
// PartyQueue.tsx — Participant view for a Party
// =============================================================================
// CHANGELOG
// v1 — Original. audioUrl as cache key, no isPartyActive state.
// v2 — Clean rewrite. Realtime stages listener. PartyLeaderboard wired in.
// v3 — assigned_to shown in queue items.
// v4 — CURRENT: sign-in required, roster identity, auto-assignment, tabs.
//   ADDED:
//   - Identity gate: a signed-in participant picks their name from the host's
//     roster before they can queue anything. The claim is stored server-side
//     (stage_participants.user_id) so it follows them across devices, with a
//     localStorage fast path so the picker is not shown again on reload.
//   - Songs this device queues are assigned to the claimed participant by
//     default — both participant_id and assigned_to are written, so the host
//     screen, Sing.tsx and the leaderboard all agree on who is singing.
//   - Up Next / Sung Tonight tabs, matching the host screen.
//   - Sticky "+ Add song" bar at the bottom.
//   CHANGED:
//   - Guests are gone. getGuestName/setGuestName are no longer used here;
//     identity comes from the roster, not from a name typed at join time.
// =============================================================================

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { searchAllSources } from "@/lib/searchSources";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { getDeviceId } from "@/hooks/usePartyDevice";
import { parseDurationToSeconds } from "@/lib/lyricsClient";
import { PartyLeaderboard } from "@/components/PartyLeaderboard";
import {
  type Participant, fetchParticipants, addParticipants, claimParticipant,
  releaseParticipant, colorFor, participantInitial,
  getClaimedParticipantId, setClaimedParticipantId, clearClaimedParticipant,
} from "@/lib/partyParticipants";
import {
  ArrowLeft, Search, Music, Plus, X, Loader2, Mic, Check, Users,
  Trophy, Lock, UserPlus, RefreshCw,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SearchTrack {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: string;
  audioUrl: string;
  album?: string;
  language?: string;
}

interface QueueItem {
  id: string;
  song_title: string;
  song_artist: string | null;
  thumbnail_url: string | null;
  singer_name: string;
  device_id: string;
  position: number;
  status: 'queued' | 'ready' | 'singing' | 'completed' | 'skipped';
  score: number | null;
  rating: string | null;
  assigned_to: string | null;
  participant_id: string | null;
  participant_id_2: string | null;
}

type Tab = 'queue' | 'sung';

const RATING_COLOR: Record<string, string> = {
  L: 'text-yellow-400', S: 'text-score-perfect', A: 'text-score-great',
  B: 'text-score-good', C: 'text-score-ok', D: 'text-score-ok', F: 'text-score-miss',
};

/**
 * The signed-in user's own name. Email signup requires a username; Google
 * sign-in supplies full_name instead, and the email prefix is the last resort
 * so this never returns empty.
 */
function accountDisplayName(user: { user_metadata?: Record<string, unknown>; email?: string | null } | null): string {
  const meta = user?.user_metadata ?? {};
  const candidate =
    (typeof meta.username === 'string' && meta.username) ||
    (typeof meta.full_name === 'string' && meta.full_name) ||
    (typeof meta.name === 'string' && meta.name) ||
    (user?.email ? user.email.split('@')[0] : '');
  return String(candidate).trim().slice(0, 40) || 'Singer';
}

/**
 * Finds the unclaimed roster entry that belongs to this person.
 *
 * Hosts type first names ("Rahul"), while accounts carry full ones ("Rahul
 * Sharma"), so an exact match is tried first and then the account's first name
 * against the roster entry. Matching the other way round is deliberately not
 * attempted: it would hand "Rahul Sharma" to an account called just "Rahul",
 * which is wrong whenever two people share a first name.
 */
function matchRosterName(displayName: string, list: Participant[]): Participant | null {
  const open = list.filter(p => !p.user_id);
  if (open.length === 0) return null;
  const full = displayName.trim().toLowerCase();
  const first = full.split(/\s+/)[0];
  const norm = (p: Participant) => p.name.trim().toLowerCase();
  return open.find(p => norm(p) === full)
      ?? (first ? open.find(p => norm(p) === first) ?? null : null);
}

// ─── Singer chip ──────────────────────────────────────────────────────────────

/** One singer, or two overlapping avatars for a duet. */
function SingerChip({ a, b, fallback }: { a: Participant | null; b: Participant | null; fallback?: string | null }) {
  if (!a && !b) {
    return fallback ? <p className="text-xs text-muted-foreground truncate">{fallback}</p> : null;
  }
  const main = (a ?? b)!;
  const c = colorFor(main.color_index);
  const avatar = (x: Participant) => {
    const cc = colorFor(x.color_index);
    return (
      <span key={x.id} className={`w-3.5 h-3.5 rounded-full flex items-center justify-center text-[0.5rem] font-bold text-white ${cc.dot}`}>
        {participantInitial(x.name)}
      </span>
    );
  };
  return (
    <span className={`inline-flex items-center gap-1 mt-0.5 text-[0.6875rem] font-medium ${c.text}`}>
      <span className="flex -space-x-1">{a && avatar(a)}{b && avatar(b)}</span>
      {a && b ? `${a.name} & ${b.name}` : main.name}
    </span>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function PartyQueue() {
  const { code } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();

  const [stageId, setStageId] = useState<string | null>(null);
  const [stageName, setStageName] = useState('');
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);
  const [isPartyActive, setIsPartyActive] = useState(true);

  const [participants, setParticipants] = useState<Participant[]>([]);
  const [me, setMe] = useState<Participant | null>(null);
  const [joining, setJoining] = useState(false);
  // Set only when the person asks to choose a different name. While false the
  // screen never asks who they are — they are signed in, so we already know.
  const [showPicker, setShowPicker] = useState(false);
  const showPickerRef = useRef(false);
  const autoJoinRef = useRef(false);
  const [claiming, setClaiming] = useState<string | null>(null);
  const [ownNameDraft, setOwnNameDraft] = useState('');
  const [addingOwnName, setAddingOwnName] = useState(false);
  const [otherNameDraft, setOtherNameDraft] = useState('');
  const [addingOther, setAddingOther] = useState(false);
  const [rosterOpen, setRosterOpen] = useState(false);

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [tab, setTab] = useState<Tab>('queue');

  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchTrack[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [addedId, setAddedId] = useState<string | null>(null);

  const deviceId = getDeviceId();
  const upperCode = (code ?? '').toUpperCase();
  const displayName = accountDisplayName(user);

  // ── Load stage ──────────────────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading || !code) return;

    // Sign-in is required to join a party (v4). Send them to auth and bring
    // them straight back to this party afterwards.
    if (!user) {
      try {
        sessionStorage.setItem('authRedirectTo', `/party/${upperCode}/queue`);
      } catch { /* private mode */ }
      navigate('/auth', { state: { from: `/party/${upperCode}/queue` } });
      return;
    }

    const load = async () => {
      const { data } = await supabase
        .from('stages')
        .select('id, name, is_active')
        .eq('code', upperCode)
        .maybeSingle();

      if (!data || !data.is_active) { setNotFound(true); setLoading(false); return; }
      setStageId(data.id);
      setStageName(data.name);
      setLoading(false);
    };
    load();
  }, [code, upperCode, user, authLoading, navigate]);

  // ── Roster + identity ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!stageId || !user) return;

    /**
     * Joins the party as the signed-in user, without asking.
     *
     * The screen used to present a name picker to somebody who had just signed
     * in — their name was sitting in the session the whole time. Now it is only
     * shown when we genuinely cannot resolve an identity, or when the person
     * asks to switch.
     *
     * Order matters: claim a matching roster name before creating a new one,
     * so a host who typed "Rahul" gets that entry claimed rather than a
     * duplicate "Rahul Sharma" appearing beside it.
     */
    const autoJoin = async (list: Participant[]) => {
      setJoining(true);
      try {
        // A name this browser claimed before and that is still open.
        const cachedId = getClaimedParticipantId(upperCode);
        const cached = cachedId ? list.find(x => x.id === cachedId && !x.user_id) ?? null : null;

        const target = cached ?? matchRosterName(displayName, list);
        if (target) {
          const { ok } = await claimParticipant(target.id, user.id, deviceId);
          if (ok) {
            setClaimedParticipantId(upperCode, target.id);
            setMe({ ...target, user_id: user.id, device_id: deviceId });
            return;
          }
          // Someone took it between the read and the write — fall through and
          // add this person under their own name instead.
        }

        const { added, error } = await addParticipants(stageId, [displayName], {
          startIndex: list.length,
          claimFor: { userId: user.id, deviceId },
        });
        if (!error && added.length > 0) {
          setClaimedParticipantId(upperCode, added[0].id);
          setMe(added[0]);
          return;
        }

        // Could not resolve one — most likely their name is already on the
        // roster and claimed by somebody else. Ask, rather than guessing.
        setShowPicker(true);
        showPickerRef.current = true;
        setMe(null);
      } finally {
        setJoining(false);
      }
    };

    const load = async () => {
      const list = await fetchParticipants(stageId);
      setParticipants(list);

      // Server truth first: a row already claimed by this account.
      const mine = list.find(p => p.user_id === user.id);
      if (mine) {
        setMe(mine);
        setClaimedParticipantId(upperCode, mine.id);
        return;
      }

      // They asked to pick a different name, so leave the choice to them.
      if (showPickerRef.current) { setMe(null); return; }

      // Auto-join runs once. This also fires on every realtime roster change,
      // and claiming a name is itself a roster change.
      if (autoJoinRef.current) return;
      autoJoinRef.current = true;
      await autoJoin(list);
    };

    load();
    const channel = supabase
      .channel(`stage-participants-q-${stageId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stage_participants', filter: `stage_id=eq.${stageId}` }, load)
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [stageId, user, upperCode, displayName, deviceId]);

  // ── Realtime queue + party-ended listener ───────────────────────────────────
  useEffect(() => {
    if (!stageId) return;

    const fetchQueue = async () => {
      const { data } = await supabase
        .from('stage_queue')
        .select('id, song_title, song_artist, thumbnail_url, singer_name, device_id, position, status, score, rating, assigned_to, participant_id, participant_id_2')
        .eq('stage_id', stageId)
        .order('position', { ascending: true })
        .order('created_at', { ascending: true });
      if (data) setQueue(data as QueueItem[]);
    };
    fetchQueue();

    const queueChannel = supabase
      .channel(`stage-queue-participant-${stageId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stage_queue', filter: `stage_id=eq.${stageId}` }, fetchQueue)
      .subscribe();

    const stageChannel = supabase
      .channel(`stage-active-${stageId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'stages', filter: `id=eq.${stageId}` },
        (payload) => { if ((payload.new as any)?.is_active === false) setIsPartyActive(false); })
      .subscribe();

    return () => {
      supabase.removeChannel(queueChannel);
      supabase.removeChannel(stageChannel);
    };
  }, [stageId]);

  // ── Derived ─────────────────────────────────────────────────────────────────
  const singingSong = queue.find(q => q.status === 'singing');
  const queuedSongs = useMemo(() => queue.filter(q => q.status === 'queued'), [queue]);
  const sungSongs = useMemo(
    () => queue.filter(q => q.status === 'completed' || q.status === 'skipped').slice().reverse(),
    [queue],
  );
  const byId = useMemo(() => {
    const m = new Map<string, Participant>();
    participants.forEach(p => m.set(p.id, p));
    return m;
  }, [participants]);
  const openNames = participants.filter(p => !p.user_id);

  // ── Identity actions ────────────────────────────────────────────────────────

  const handleClaim = useCallback(async (p: Participant) => {
    if (!user) return;
    setClaiming(p.id);
    const { ok, error } = await claimParticipant(p.id, user.id, deviceId);
    setClaiming(null);
    if (!ok) {
      toast({ title: error ?? 'Could not take that name', variant: 'destructive' });
      if (stageId) setParticipants(await fetchParticipants(stageId));
      return;
    }
    setClaimedParticipantId(upperCode, p.id);
    setMe({ ...p, user_id: user.id, device_id: deviceId });
    setShowPicker(false);
    showPickerRef.current = false;
    toast({ title: `You're in as ${p.name}` });
  }, [user, deviceId, upperCode, stageId, toast]);

  /**
   * Hands this name back to the party so somebody else can take it, and
   * returns to the picker. Without this, tapping the wrong name on the way in
   * would strand you as that person for the rest of the night.
   */
  const handleSwitchName = useCallback(async () => {
    if (!me || !user) return;
    await releaseParticipant(me.id, user.id);
    clearClaimedParticipant(upperCode);
    setShowPicker(true);
    showPickerRef.current = true;
    setMe(null);
    if (stageId) setParticipants(await fetchParticipants(stageId));
  }, [me, user, upperCode, stageId]);

  /** For someone whose name the host didn't add — they add themselves. */
  const handleAddOwnName = useCallback(async () => {
    const n = ownNameDraft.trim();
    if (!n || !stageId || !user) return;
    setAddingOwnName(true);
    // Inserted already claimed. Inserting unclaimed and claiming afterwards
    // was refused by RLS (the policy requires user_id = auth.uid()), and it
    // also left a window for two people to race for the same new name.
    const { added, error } = await addParticipants(stageId, [n], {
      startIndex: participants.length,
      claimFor: { userId: user.id, deviceId },
    });
    setAddingOwnName(false);
    if (error || added.length === 0) {
      toast({ title: error ?? 'Could not add your name', variant: 'destructive' });
      return;
    }
    const row = added[0];
    setClaimedParticipantId(upperCode, row.id);
    setMe(row);
    setShowPicker(false);
    showPickerRef.current = false;
    setOwnNameDraft('');
    toast({ title: `You're in as ${row.name}` });
    setParticipants(await fetchParticipants(stageId));
  }, [ownNameDraft, stageId, user, participants.length, deviceId, upperCode, toast]);

  /**
   * Add somebody else to the party from this phone — a friend in the room who
   * hasn't joined. Left unclaimed so they can take the name on their own
   * device. Previously only the host could grow the roster, which meant
   * passing the host's phone around just to type a name.
   */
  const handleAddOtherSinger = useCallback(async () => {
    const n = otherNameDraft.trim();
    if (!n || !stageId) return;
    setAddingOther(true);
    const { error } = await addParticipants(stageId, [n], { startIndex: participants.length });
    setAddingOther(false);
    if (error) { toast({ title: error, variant: 'destructive' }); return; }
    setOtherNameDraft('');
    toast({ title: `${n} added`, description: 'They can claim the name on their own phone' });
    setParticipants(await fetchParticipants(stageId));
  }, [otherNameDraft, stageId, participants.length, toast]);

  // ── Queue actions ───────────────────────────────────────────────────────────

  // Both sources queried independently, each rendered as it lands. This used
  // to call search-music with no tier, which takes the legacy combined path
  // and Promise.alls both sources server-side — so nothing appeared until the
  // slower one finished. Both run on Render's free tier, which takes 30-50s to
  // wake from idle, so one cold source froze "add a song" for its whole
  // timeout even when the other had answered in a second.
  const handleSearch = useCallback(async () => {
    if (!query.trim()) return;
    setIsSearching(true);
    setResults([]);

    const { total, failed } = await searchAllSources<SearchTrack>({
      query,
      invoke: (tier, q) => supabase.functions.invoke('search-music', { body: { query: q, tier } }),
      onTracks: setResults,
    });

    setIsSearching(false);
    // Only a complete failure is worth interrupting someone for: a search that
    // found songs did its job whether or not both sources answered.
    if (total === 0 && failed.length > 0) {
      toast({ title: 'Search failed', description: 'Please try again', variant: 'destructive' });
    }
  }, [query, toast]);

  const handleAdd = async (track: SearchTrack) => {
    if (!stageId || !me) return;
    setAddedId(track.id);

    // A song queued from this phone belongs to this phone's participant by
    // default — that is the whole point of claiming a name on the way in.
    const nextPosition = queue.reduce((max, q) => Math.max(max, q.position ?? 0), 0) + 1;

    const { error } = await supabase.from('stage_queue').insert({
      stage_id: stageId,
      track_id: track.id,
      song_title: track.title,
      song_artist: track.artist,
      thumbnail_url: track.thumbnail,
      audio_url: track.audioUrl,
      duration_seconds: parseDurationToSeconds(track.duration) ?? null,
      language: track.language ?? null,
      album: track.album ?? null,
      singer_name: me.name,
      device_id: deviceId,
      status: 'queued',
      position: nextPosition,
      participant_id: me.id,
      participant_id_2: null,
      assigned_to: me.name,
    });

    if (error) {
      toast({ title: 'Could not add song', variant: 'destructive' });
      setAddedId(null);
    } else {
      toast({ title: 'Added to queue!', description: `For ${me.name}` });
      setTimeout(() => setAddedId(null), 1500);
    }
  };

  const handleRemove = async (id: string) => {
    await supabase.from('stage_queue').delete().eq('id', id);
  };

  // ── Early returns ───────────────────────────────────────────────────────────
  if (loading || authLoading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background gap-4 p-4">
        <p className="text-muted-foreground">This party doesn't exist or has ended.</p>
        <Link to="/"><Button variant="outline">Back to home</Button></Link>
      </div>
    );
  }

  // ── Joining ─────────────────────────────────────────────────────────────────
  // Auto-join is a couple of round trips; show who they are joining as rather
  // than a bare spinner, so the name is visible before the queue appears.
  if (!me && joining) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background gap-3 p-4">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">
          Joining as <span className="font-medium text-foreground">{displayName}</span>…
        </p>
      </div>
    );
  }

  // ── Identity gate ───────────────────────────────────────────────────────────
  // Only reached when auto-join could not resolve a name, or the person asked
  // to switch. A signed-in user is never asked who they are by default.
  if (!me) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md">
          <Link to="/" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ArrowLeft className="w-4 h-4" /> Back
          </Link>

          <div className="rounded-2xl border border-border bg-card p-6">
            <div className="flex flex-col items-center mb-5">
              <div className="w-14 h-14 rounded-2xl gradient-primary flex items-center justify-center mb-3">
                <Users className="w-7 h-7 text-primary-foreground" />
              </div>
              <h1 className="text-xl font-semibold text-center">Who are you?</h1>
              <p className="text-sm text-muted-foreground text-center mt-1">
                Pick your name in <span className="font-medium text-foreground">{stageName}</span> so your
                songs land on your turn.
              </p>
            </div>

            {openNames.length > 0 ? (
              <div className="space-y-1.5 mb-4">
                {openNames.map(p => {
                  const c = colorFor(p.color_index);
                  return (
                    <button
                      key={p.id}
                      onClick={() => handleClaim(p)}
                      disabled={claiming !== null}
                      className="w-full flex items-center gap-3 p-3 rounded-xl border border-border hover:border-primary hover:bg-muted/50 transition-colors disabled:opacity-50"
                    >
                      <span className={`w-10 h-10 rounded-full flex items-center justify-center text-base font-bold text-white shrink-0 ${c.dot}`}>
                        {participantInitial(p.name)}
                      </span>
                      <span className="flex-1 text-left font-medium">{p.name}</span>
                      {claiming === p.id
                        ? <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                        : <span className="text-xs text-primary font-medium">That's me</span>}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground text-center mb-4 bg-muted/50 rounded-xl p-3">
                {participants.length === 0
                  ? "The host hasn't added any names yet — add yours below."
                  : 'Every name on the list is taken. Add yours below.'}
              </p>
            )}

            {/* Add your own name */}
            <div className="pt-4 border-t border-border">
              <p className="text-xs text-muted-foreground mb-2 flex items-center gap-1.5">
                <UserPlus className="w-3.5 h-3.5" /> Not on the list?
              </p>
              <div className="flex gap-2">
                <Input
                  placeholder="Your name"
                  value={ownNameDraft}
                  onChange={e => setOwnNameDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddOwnName(); } }}
                  maxLength={40}
                  className="h-11"
                />
                <Button
                  onClick={handleAddOwnName}
                  disabled={addingOwnName || !ownNameDraft.trim()}
                  className="h-11 shrink-0 gradient-primary text-primary-foreground"
                >
                  {addingOwnName ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Join'}
                </Button>
              </div>
            </div>

            {/* Taken names, for orientation */}
            {participants.some(p => p.user_id) && (
              <div className="mt-4 pt-4 border-t border-border">
                <p className="text-xs text-muted-foreground mb-2">Already in the party</p>
                <div className="flex flex-wrap gap-1.5">
                  {participants.filter(p => p.user_id).map(p => {
                    const c = colorFor(p.color_index);
                    return (
                      <span key={p.id} className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full text-xs font-medium ${c.bg} ${c.text}`}>
                        <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${c.dot}`}>
                          {participantInitial(p.name)}
                        </span>
                        {p.name}
                        <Lock className="w-2.5 h-2.5 opacity-60" />
                      </span>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── Main render ─────────────────────────────────────────────────────────────
  const meColor = colorFor(me.color_index);

  return (
    <div className="min-h-screen bg-background">

      <header className="glass border-b border-border p-4 sticky top-0 z-40">
        <div className="max-w-xl mx-auto flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <h1 className="font-semibold text-base flex items-center gap-2 truncate">
              <Mic className="w-4 h-4 text-primary shrink-0" />{stageName}
            </h1>
            <p className="text-xs text-muted-foreground flex items-center gap-1.5 flex-wrap">
              Singing as
              <span className={`inline-flex items-center gap-1 font-medium ${meColor.text}`}>
                <span className={`w-3.5 h-3.5 rounded-full flex items-center justify-center text-[0.5rem] font-bold text-white ${meColor.dot}`}>
                  {participantInitial(me.name)}
                </span>
                {me.name}
              </span>
              <button
                onClick={handleSwitchName}
                title="Not you? Pick a different name"
                className="inline-flex items-center gap-0.5 text-[0.6875rem] underline underline-offset-2 hover:text-foreground transition-colors"
              >
                <RefreshCw className="w-2.5 h-2.5" /> switch
              </button>
            </p>
          </div>
          <button
            onClick={() => setRosterOpen(true)}
            className="flex items-center gap-1.5 shrink-0 px-2.5 py-1.5 rounded-full border border-border hover:bg-muted transition-colors"
            title="Singers in this party"
          >
            <Users className="w-3.5 h-3.5 text-muted-foreground" />
            <span className="text-sm font-semibold tabular-nums">{participants.length}</span>
          </button>
          <Link to="/"><Button variant="outline" size="sm" className="shrink-0 gap-1"><ArrowLeft className="w-4 h-4" />Leave</Button></Link>
        </div>
      </header>

      <main className="max-w-xl mx-auto p-4 pb-24 space-y-4">

        {/* Now singing */}
        {singingSong && (
          <div className="rounded-2xl border-2 border-primary bg-card p-4">
            <p className="text-xs text-muted-foreground mb-1">On stage now</p>
            <p className="font-semibold truncate">{singingSong.song_title}</p>
            <p className="text-sm text-muted-foreground">
              {singingSong.assigned_to || singingSong.singer_name}
            </p>
          </div>
        )}

        {/* Tabs */}
        <div className="flex gap-2 p-1 rounded-full bg-muted/50">
          {([
            { key: 'queue' as Tab, label: `Up Next (${queuedSongs.length})` },
            { key: 'sung'  as Tab, label: `Sung Tonight (${sungSongs.length})` },
          ]).map(({ key, label }) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              className={`flex-1 px-4 py-2 text-sm font-semibold rounded-full transition-colors ${
                tab === key
                  ? 'gradient-primary text-primary-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Up Next */}
        {tab === 'queue' && (
          queuedSongs.length === 0 ? (
            <div className="text-center py-10">
              <Music className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">Nothing queued yet.</p>
              <p className="text-xs text-muted-foreground/60 mt-1">Tap Add song to put one in.</p>
            </div>
          ) : (
            <div className="rounded-xl border border-border overflow-hidden">
              {queuedSongs.map((item, i) => {
                const p = item.participant_id ? byId.get(item.participant_id) ?? null : null;
                const p2 = item.participant_id_2 ? byId.get(item.participant_id_2) ?? null : null;
                // "mine" covers a duet you're the partner on, not just songs you queued
                const mine = item.participant_id === me.id
                  || item.participant_id_2 === me.id
                  || item.device_id === deviceId;
                return (
                  <div key={item.id} className={`flex items-center gap-3 p-3 hover:bg-muted/40 transition-colors ${i > 0 ? 'border-t border-border/50' : ''}`}>
                    <div className="relative w-10 h-10 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                      {item.thumbnail_url
                        ? <img src={item.thumbnail_url} alt="" className="w-full h-full object-cover" loading="lazy" />
                        : <Music className="w-3.5 h-3.5 text-muted-foreground" />}
                      <span className="absolute top-0 left-0 w-4 h-4 rounded-br-md bg-black/70 text-white text-[0.5625rem] font-bold flex items-center justify-center">
                        {i + 1}
                      </span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{item.song_title}</p>
                      <p className="text-xs text-muted-foreground truncate">{item.song_artist}</p>
                      <SingerChip a={p} b={p2} />
                    </div>
                    {mine && (
                      <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => handleRemove(item.id)}>
                        <X className="w-4 h-4" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )
        )}

        {/* Sung Tonight */}
        {tab === 'sung' && (
          sungSongs.length === 0 ? (
            <div className="text-center py-10">
              <Trophy className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">Nothing sung yet tonight.</p>
            </div>
          ) : (
            <div className="rounded-xl border border-border overflow-hidden">
              {sungSongs.map((item, i) => {
                const p = item.participant_id ? byId.get(item.participant_id) ?? null : null;
                const p2 = item.participant_id_2 ? byId.get(item.participant_id_2) ?? null : null;
                const skipped = item.status === 'skipped';
                return (
                  <div key={item.id} className={`flex items-center gap-3 p-3 ${i > 0 ? 'border-t border-border/50' : ''} ${skipped ? 'opacity-60' : ''}`}>
                    <div className="w-10 h-10 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                      {item.thumbnail_url
                        ? <img src={item.thumbnail_url} alt="" className="w-full h-full object-cover" loading="lazy" />
                        : <Music className="w-3.5 h-3.5 text-muted-foreground" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{item.song_title}</p>
                      <SingerChip a={p} b={p2} fallback={item.assigned_to || item.singer_name} />
                    </div>
                    <div className="text-right shrink-0">
                      {skipped ? (
                        <span className="text-[0.6875rem] text-muted-foreground border border-border rounded-full px-2 py-0.5">skipped</span>
                      ) : (
                        <>
                          {item.rating && (
                            <p className={`text-base font-bold leading-none ${RATING_COLOR[item.rating] ?? 'text-muted-foreground'}`}>
                              {item.rating}
                            </p>
                          )}
                          {item.score !== null && <p className="text-xs font-semibold tabular-nums mt-0.5">{item.score}</p>}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}

        {/* Party leaderboard */}
        {stageId && (
          <PartyLeaderboard
            stageId={stageId}
            currentSingerName={singingSong?.assigned_to ?? singingSong?.singer_name ?? null}
            isPartyActive={isPartyActive}
          />
        )}

      </main>

      {/* Sticky Add song bar */}
      <div className="fixed bottom-0 left-0 right-0 z-30 p-4 bg-gradient-to-t from-background via-background to-transparent pointer-events-none">
        <div className="max-w-xl mx-auto pointer-events-auto">
          <Button
            onClick={() => setAddOpen(true)}
            disabled={!isPartyActive}
            className="w-full h-14 rounded-full gradient-primary text-primary-foreground text-base font-semibold shadow-lg"
          >
            <Plus className="w-5 h-5 mr-2" /> Add song
          </Button>
        </div>
      </div>

      {/* Roster sheet — anyone in the party can add a singer */}
      <Dialog open={rosterOpen} onOpenChange={setRosterOpen}>
        <DialogContent className="max-w-md max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Singers ({participants.length})
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex gap-2">
              <Input
                placeholder="Add someone to the party"
                value={otherNameDraft}
                onChange={e => setOtherNameDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddOtherSinger(); } }}
                maxLength={40}
                className="h-11"
              />
              <Button
                onClick={handleAddOtherSinger}
                disabled={addingOther || !otherNameDraft.trim()}
                size="icon"
                className="h-11 w-11 shrink-0 gradient-primary text-primary-foreground"
              >
                {addingOther ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              </Button>
            </div>

            <div className="space-y-1.5">
              {participants.map(p => {
                const c = colorFor(p.color_index);
                return (
                  <div key={p.id} className="flex items-center gap-3 p-2.5 rounded-xl bg-muted/40">
                    <span className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold text-white shrink-0 ${c.dot}`}>
                      {participantInitial(p.name)}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">
                        {p.name}
                        {p.id === me.id && <span className="text-muted-foreground font-normal"> · you</span>}
                        {p.is_host && <span className="text-muted-foreground font-normal"> · host</span>}
                      </p>
                      <p className={`text-[0.6875rem] ${p.user_id ? 'text-emerald-500' : 'text-muted-foreground'}`}>
                        {p.user_id ? '● Joined' : '○ Not joined yet'}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>

            <p className="text-[0.6875rem] text-muted-foreground">
              Anyone you add can claim their name on their own phone. Only the host can remove singers.
            </p>
          </div>
        </DialogContent>
      </Dialog>

      {/* Add song sheet */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Add a song
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex gap-2">
              <Input
                placeholder="Search a song or artist..."
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleSearch()}
                className="rounded-full h-11"
                autoFocus
              />
              <Button
                onClick={handleSearch}
                disabled={isSearching || !query.trim()}
                size="icon"
                className="gradient-primary text-primary-foreground rounded-full h-11 w-11 shrink-0"
              >
                {isSearching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              </Button>
            </div>

            <p className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Mic className="w-3.5 h-3.5" /> Singing as
              <span className={`inline-flex items-center gap-1 font-medium ${meColor.text}`}>
                <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[0.5625rem] font-bold text-white ${meColor.dot}`}>
                  {participantInitial(me.name)}
                </span>
                {me.name}
              </span>
            </p>

            {results.length > 0 ? (
              <div className="rounded-xl border border-border overflow-hidden">
                {results.map(track => (
                  <div key={track.id} className="flex items-center gap-3 p-2 hover:bg-muted/50 border-b border-border/50 last:border-0">
                    <div className="w-10 h-10 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                      {track.thumbnail
                        ? <img src={track.thumbnail} alt="" className="w-full h-full object-cover" loading="lazy" />
                        : <Music className="w-4 h-4 text-muted-foreground" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{track.title}</p>
                      <p className="text-xs text-muted-foreground truncate">{track.artist}</p>
                    </div>
                    <Button
                      size="icon"
                      className="h-9 w-9 shrink-0 rounded-full gradient-primary text-primary-foreground"
                      onClick={() => handleAdd(track)}
                      disabled={addedId === track.id}
                    >
                      {addedId === track.id ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-center text-xs text-muted-foreground py-6">
                Search for a song to add it to the queue.
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

    </div>
  );
}
