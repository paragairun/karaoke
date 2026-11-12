// =============================================================================
// PartyStage.tsx — Host control screen
// =============================================================================
// CHANGELOG
// v1 — Original. Missing stageId in activePartyContext, audioUrl as cache key,
//      hardcoded source: "saavn", completedSongs list.
// v2 — Clean rewrite. stageId in context. track_id cache key. Dynamic source.
//      PartyLeaderboard wired in.
// v3 — num_participants in header; assigned_to free text; participant picker.
// v4 — CURRENT: real participant roster, tabs, bottom Add-song sheet.
//   ADDED:
//   - Roster panel: live participant list with claimed / not-yet-joined state,
//     inline add, remove. Count shown in the header.
//   - Up Next / Sung Tonight tabs (sung songs were previously invisible to the
//     host — the only record was the leaderboard).
//   - Per-song participant assignment via a dropdown on every queued row,
//     writing both participant_id (the link) and assigned_to (the display name
//     Sing.tsx and the leaderboard read).
//   - Reorder: move a queued song up one place. Positions are now written
//     explicitly on insert (max + 1) so ordering is deterministic.
//   - Sticky "+ Add song" bar at the bottom, opening a search sheet.
//   CHANGED:
//   - assigned_to is no longer free text typed per song; it is derived from the
//     chosen roster entry, so one singer is one name everywhere.
// =============================================================================

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useVocalSeparation, warmUpModal } from "@/hooks/useVocalSeparation";
import { fetchLyricsCached, parseDurationToSeconds } from "@/lib/lyricsClient";
import { getDeviceId } from "@/hooks/usePartyDevice";
import { PartyLeaderboard } from "@/components/PartyLeaderboard";
import {
  type Participant, fetchParticipants, addParticipants,
  colorFor, participantInitial,
} from "@/lib/partyParticipants";
import {
  ArrowLeft, Copy, Check, Play, X, Music, Loader2, Mic, Share2, HelpCircle,
  Search, Plus, Users, ChevronUp, Trophy, UserPlus, Trash2,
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
  source?: string;
}

interface QueueItem {
  id: string;
  track_id: string;
  song_title: string;
  song_artist: string | null;
  thumbnail_url: string | null;
  audio_url: string;
  duration_seconds: number | null;
  language: string | null;
  album: string | null;
  singer_name: string;
  device_id: string;
  position: number;
  status: 'queued' | 'ready' | 'singing' | 'completed' | 'skipped';
  score: number | null;
  rating: string | null;
  assigned_to: string | null;
  participant_id: string | null;
}

type Tab = 'queue' | 'sung';

const RATING_COLOR: Record<string, string> = {
  L: 'text-yellow-400', S: 'text-score-perfect', A: 'text-score-great',
  B: 'text-score-good', C: 'text-score-ok', D: 'text-score-ok', F: 'text-score-miss',
};

// ─── Participant chip ─────────────────────────────────────────────────────────

function ParticipantChip({ p, size = 'sm' }: { p: Participant | null; size?: 'sm' | 'xs' }) {
  if (!p) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <span className="w-5 h-5 rounded-full bg-muted flex items-center justify-center text-[0.625rem]">?</span>
        Unassigned
      </span>
    );
  }
  const c = colorFor(p.color_index);
  const dim = size === 'xs';
  return (
    <span className={`inline-flex items-center gap-1.5 ${dim ? 'text-[0.6875rem]' : 'text-xs'} font-medium ${c.text}`}>
      <span className={`${dim ? 'w-4 h-4 text-[0.5625rem]' : 'w-5 h-5 text-[0.625rem]'} rounded-full flex items-center justify-center font-bold text-white ${c.dot}`}>
        {participantInitial(p.name)}
      </span>
      {p.name}
    </span>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function PartyStage() {
  const { code } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();
  const { separateVocals } = useVocalSeparation();

  const [stageId, setStageId] = useState<string | null>(null);
  const [stageName, setStageName] = useState('');
  const [isHost, setIsHost] = useState<boolean | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [tab, setTab] = useState<Tab>('queue');

  // Add-song sheet
  const [addOpen, setAddOpen] = useState(false);
  const [addQuery, setAddQuery] = useState('');
  const [addResults, setAddResults] = useState<SearchTrack[]>([]);
  const [isAddSearching, setIsAddSearching] = useState(false);
  const [addedTrackId, setAddedTrackId] = useState<string | null>(null);
  const [addForParticipantId, setAddForParticipantId] = useState<string>('');

  // Roster editing
  const [rosterOpen, setRosterOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [addingName, setAddingName] = useState(false);

  const preSeparatedRef = useRef<Set<string>>(new Set());
  const deviceId = getDeviceId();

  // ── Load stage + verify host ────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading || !code) return;
    const load = async () => {
      const { data, error } = await supabase
        .from('stages')
        .select('id, name, host_user_id, is_active')
        .eq('code', code.toUpperCase())
        .maybeSingle();

      if (error || !data || !data.is_active) {
        toast({ title: 'Party not found', description: 'This party may have ended', variant: 'destructive' });
        navigate('/'); return;
      }
      if (!user || user.id !== data.host_user_id) {
        toast({ title: 'Not your party', description: 'Only the host can control this party', variant: 'destructive' });
        navigate('/'); return;
      }

      setStageId(data.id);
      setStageName(data.name);
      setIsHost(true);
      setLoading(false);
    };
    load();
  }, [code, user, authLoading, navigate, toast]);

  // ── Realtime queue ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!stageId) return;
    const fetchQueue = async () => {
      const { data } = await supabase
        .from('stage_queue')
        .select('*')
        .eq('stage_id', stageId)
        .order('position', { ascending: true })
        .order('created_at', { ascending: true });
      if (data) setQueue(data as QueueItem[]);
    };
    fetchQueue();
    const channel = supabase
      .channel(`stage-queue-${stageId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stage_queue', filter: `stage_id=eq.${stageId}` }, fetchQueue)
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [stageId]);

  // ── Realtime roster ─────────────────────────────────────────────────────────
  // A participant claiming their name on their own phone must show up here
  // without the host refreshing.
  useEffect(() => {
    if (!stageId) return;
    const load = async () => setParticipants(await fetchParticipants(stageId));
    load();
    const channel = supabase
      .channel(`stage-participants-${stageId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stage_participants', filter: `stage_id=eq.${stageId}` }, load)
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [stageId]);

  // ── Background pre-separation of next queued song ───────────────────────────
  // Caching lives server-side inside the separate-vocals edge function
  // (Supabase Storage, global cache) — no local IndexedDB check/save needed.
  useEffect(() => {
    const next = queue.find(q => q.status === 'queued');
    if (!next || preSeparatedRef.current.has(next.id)) return;
    preSeparatedRef.current.add(next.id);

    separateVocals(next.audio_url, 'background', next.track_id)
      .then(result => {
        if (result) console.log('[Party] Pre-separated:', next.song_title, result.fromCache ? '(Storage cache hit)' : '(fresh)');
      })
      .catch(e => console.warn('[Party] Pre-separation failed (non-fatal):', e));
  }, [queue, separateVocals]);

  // ── Derived ─────────────────────────────────────────────────────────────────
  const singingSong = queue.find(q => q.status === 'singing');
  const queuedSongs = useMemo(() => queue.filter(q => q.status === 'queued'), [queue]);
  const sungSongs = useMemo(
    () => queue.filter(q => q.status === 'completed').slice().reverse(),
    [queue],
  );
  const byId = useMemo(() => {
    const m = new Map<string, Participant>();
    participants.forEach(p => m.set(p.id, p));
    return m;
  }, [participants]);

  const joinedCount = participants.filter(p => p.user_id).length;

  // ── Handlers ────────────────────────────────────────────────────────────────

  const handleCopyCode = () => {
    if (!code) return;
    navigator.clipboard.writeText(code.toUpperCase());
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShareCode = async () => {
    if (!code) return;
    const shareUrl = `${window.location.origin}/party/join?code=${code.toUpperCase()}`;
    const text = `Join my KaraokeParty! Code: ${code.toUpperCase()}\n${shareUrl}`;
    if (navigator.share) {
      try { await navigator.share({ title: `${stageName} — KaraokeParty`, text, url: shareUrl }); }
      catch { /* user cancelled */ }
    } else {
      navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({ title: 'Link copied', description: 'Paste it to share with friends' });
    }
  };

  // ── Roster ──────────────────────────────────────────────────────────────────

  const handleAddParticipant = useCallback(async () => {
    const n = newName.trim();
    if (!n || !stageId) return;
    setAddingName(true);
    const { error } = await addParticipants(stageId, [n], { startIndex: participants.length });
    setAddingName(false);
    if (error) { toast({ title: error, variant: 'destructive' }); return; }
    setNewName('');
    setParticipants(await fetchParticipants(stageId));
  }, [newName, stageId, participants.length, toast]);

  const handleRemoveParticipant = useCallback(async (p: Participant) => {
    if (p.is_host) { toast({ title: "You can't remove yourself", variant: 'destructive' }); return; }
    const { error } = await supabase.from('stage_participants').delete().eq('id', p.id);
    if (error) { toast({ title: 'Could not remove', variant: 'destructive' }); return; }
    setParticipants(prev => prev.filter(x => x.id !== p.id));
  }, [toast]);

  // ── Queue ───────────────────────────────────────────────────────────────────

  const handleAddSearch = useCallback(async () => {
    if (!addQuery.trim()) return;
    setIsAddSearching(true);
    try {
      const { data, error } = await supabase.functions.invoke('search-music', { body: { query: addQuery.trim() } });
      if (error) throw error;
      setAddResults(data?.tracks ?? []);
    } catch {
      toast({ title: 'Search failed', description: 'Please try again', variant: 'destructive' });
    } finally {
      setIsAddSearching(false);
    }
  }, [addQuery, toast]);

  /** Next free position — explicit so reordering is deterministic. */
  const nextPosition = useCallback(() => {
    return queue.reduce((max, q) => Math.max(max, q.position ?? 0), 0) + 1;
  }, [queue]);

  const handleAddSong = async (track: SearchTrack) => {
    if (!stageId || !user) return;
    setAddedTrackId(track.id);

    const assignee = addForParticipantId ? byId.get(addForParticipantId) ?? null : null;
    const hostName = user.user_metadata?.username || user.user_metadata?.full_name || 'Host';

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
      singer_name: hostName,
      device_id: deviceId,
      status: 'queued',
      position: nextPosition(),
      participant_id: assignee?.id ?? null,
      assigned_to: assignee?.name ?? null,
    });

    if (error) {
      toast({ title: 'Could not add song', variant: 'destructive' });
      setAddedTrackId(null);
    } else {
      toast({ title: 'Added to queue', description: assignee ? `For ${assignee.name}` : undefined });
      setTimeout(() => setAddedTrackId(null), 1500);
    }
  };

  /** Reassign a queued song to a different singer. */
  const handleAssign = useCallback(async (item: QueueItem, participantId: string) => {
    const p = participantId ? byId.get(participantId) ?? null : null;
    // Optimistic — the realtime round trip would otherwise leave the dropdown
    // showing the old name for a beat.
    setQueue(prev => prev.map(q =>
      q.id === item.id ? { ...q, participant_id: p?.id ?? null, assigned_to: p?.name ?? null } : q));
    const { error } = await supabase
      .from('stage_queue')
      .update({ participant_id: p?.id ?? null, assigned_to: p?.name ?? null })
      .eq('id', item.id);
    if (error) toast({ title: 'Could not reassign', variant: 'destructive' });
  }, [byId, toast]);

  const handleRemove = async (id: string) => {
    await supabase.from('stage_queue').delete().eq('id', id);
  };

  /** Swap this song's position with the one above it in the queue. */
  const handleMoveUp = useCallback(async (item: QueueItem) => {
    const idx = queuedSongs.findIndex(q => q.id === item.id);
    if (idx <= 0) return;
    const above = queuedSongs[idx - 1];

    setQueue(prev => prev.map(q =>
      q.id === item.id ? { ...q, position: above.position }
        : q.id === above.id ? { ...q, position: item.position } : q));

    await Promise.all([
      supabase.from('stage_queue').update({ position: above.position }).eq('id', item.id),
      supabase.from('stage_queue').update({ position: item.position }).eq('id', above.id),
    ]);
  }, [queuedSongs]);

  const handlePlayNext = useCallback(async (item: QueueItem) => {
    setStartingId(item.id);
    await supabase.from('stage_queue').update({ status: 'singing' }).eq('id', item.id);

    const track = {
      id: item.track_id,
      title: item.song_title,
      artist: item.song_artist ?? '',
      thumbnail: item.thumbnail_url ?? '',
      duration: item.duration_seconds ? String(item.duration_seconds) : '',
      source: (item as any).source ?? 'saavn',
      audioUrl: item.audio_url,
      album: item.album ?? undefined,
      language: item.language ?? undefined,
    };

    sessionStorage.setItem('selectedTrack', JSON.stringify(track));
    sessionStorage.setItem('activePartyContext', JSON.stringify({
      code: code?.toUpperCase(),
      queueId: item.id,
      singerName: item.assigned_to || item.singer_name,
      stageId,
    }));
    sessionStorage.removeItem('prefetchedLyrics');

    fetchLyricsCached({ trackId: track.id, title: track.title, artist: track.artist, album: track.album, duration: parseDurationToSeconds(track.duration), language: track.language })
      .then(result => { if (result?.lyrics?.length > 0) sessionStorage.setItem('prefetchedLyrics', JSON.stringify({ ...result, trackId: track.id })); })
      .catch(() => {});

    warmUpModal();
    navigate(`/sing/${track.id}`);
  }, [code, navigate, stageId]);

  const handleEndParty = async () => {
    if (!stageId) return;
    await supabase.from('stages').update({ is_active: false }).eq('id', stageId);
    navigate('/');
  };

  // ── Render ──────────────────────────────────────────────────────────────────
  if (loading || isHost === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">

      {/* ── Header ── */}
      <header className="glass border-b border-border p-4 sticky top-0 z-40">
        <div className="max-w-3xl mx-auto flex items-center gap-3">
          <Link to="/"><Button variant="ghost" size="icon"><ArrowLeft className="w-5 h-5" /></Button></Link>
          <div className="flex-1 min-w-0">
            <p className="text-[0.625rem] font-semibold tracking-widest text-primary uppercase">Hosting</p>
            <h1 className="font-semibold text-base truncate leading-tight">{stageName}</h1>
          </div>
          <button
            onClick={() => setRosterOpen(true)}
            className="flex items-center gap-1.5 shrink-0 px-2.5 py-1.5 rounded-full border border-border hover:bg-muted transition-colors"
            title="Manage singers"
          >
            <Users className="w-3.5 h-3.5 text-muted-foreground" />
            <span className="text-sm font-semibold tabular-nums">{participants.length}</span>
          </button>
          <Button variant="outline" size="sm" onClick={handleEndParty} className="shrink-0">End</Button>
        </div>
      </header>

      {/* pb-24 clears the sticky Add-song bar */}
      <main className="max-w-3xl mx-auto p-4 pb-24 space-y-4">

        {/* ── Join code card ── */}
        <div className="rounded-2xl border border-border bg-card p-4">
          <div className="flex items-center justify-between mb-3 gap-3">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground mb-1">Share this code with friends</p>
              <p className="text-3xl font-bold tracking-[0.3em] text-gradient">{code?.toUpperCase()}</p>
            </div>
            <div className="flex gap-2 shrink-0">
              <Button variant="outline" size="sm" onClick={handleCopyCode}>
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              </Button>
              <Button size="sm" className="gradient-primary text-primary-foreground" onClick={handleShareCode}>
                <Share2 className="w-4 h-4 mr-1.5" />Share
              </Button>
            </div>
          </div>

          {/* Roster strip — who is in, who has joined */}
          <div className="flex items-center gap-2 flex-wrap pt-3 border-t border-border/60">
            {participants.map(p => {
              const c = colorFor(p.color_index);
              return (
                <span
                  key={p.id}
                  title={p.user_id ? `${p.name} — joined` : `${p.name} — not joined yet`}
                  className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full text-xs font-medium ${c.bg} ${c.text} ${p.user_id ? '' : 'opacity-50'}`}
                >
                  <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${c.dot}`}>
                    {participantInitial(p.name)}
                  </span>
                  {p.name}
                  {p.is_host && <span className="opacity-60">· you</span>}
                </span>
              );
            })}
            <button
              onClick={() => setRosterOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs border border-dashed border-border text-muted-foreground hover:text-foreground hover:border-solid transition-colors"
            >
              <UserPlus className="w-3 h-3" /> Add singer
            </button>
          </div>
          {participants.length > 0 && (
            <p className="text-[0.6875rem] text-muted-foreground mt-2">
              {joinedCount} of {participants.length} joined
            </p>
          )}

          <button onClick={() => setShowHelp(s => !s)} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mt-3">
            <HelpCircle className="w-3.5 h-3.5" /> How does this work?
          </button>
          {showHelp && (
            <div className="mt-2 text-xs text-muted-foreground space-y-1 bg-muted/50 rounded-lg p-3">
              <p>1. Share the code above — friends sign in and join on their own phones.</p>
              <p>2. Each person picks their name from the list, then queues songs.</p>
              <p>3. Songs they add are assigned to them automatically.</p>
              <p>4. When a song comes up, that person takes THIS device and sings.</p>
              <p>5. Scores post live — everyone sees the leaderboard from their phone.</p>
            </div>
          )}
        </div>

        {/* ── Now singing / up next ── */}
        {singingSong ? (
          <div className="rounded-2xl border-2 border-primary bg-card p-4">
            <p className="text-xs text-muted-foreground mb-1">On stage now</p>
            <p className="font-semibold truncate">{singingSong.song_title}</p>
            <div className="mt-1">
              <ParticipantChip p={singingSong.participant_id ? byId.get(singingSong.participant_id) ?? null : null} />
            </div>
          </div>
        ) : queuedSongs.length > 0 ? (
          <div className="rounded-2xl border-2 border-primary bg-card p-4 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground mb-1">Up next</p>
              <p className="font-semibold truncate">{queuedSongs[0].song_title}</p>
              <div className="mt-1">
                <ParticipantChip p={queuedSongs[0].participant_id ? byId.get(queuedSongs[0].participant_id) ?? null : null} />
              </div>
            </div>
            <Button
              className="gradient-primary text-primary-foreground shrink-0"
              onClick={() => handlePlayNext(queuedSongs[0])}
              disabled={startingId === queuedSongs[0].id}
            >
              {startingId === queuedSongs[0].id ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Play className="w-4 h-4 mr-2" />}
              Play
            </Button>
          </div>
        ) : (
          <p className="text-center text-sm text-muted-foreground py-6">
            No songs queued yet. Share the code so friends can add some!
          </p>
        )}

        {/* ── Tabs ── */}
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

        {/* ── Up Next ── */}
        {tab === 'queue' && (
          queuedSongs.length === 0 ? (
            <div className="text-center py-10">
              <Music className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">Nothing queued yet.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {queuedSongs.map((item, i) => (
                <div key={item.id} className="rounded-xl border border-border bg-card p-3">
                  <div className="flex items-start gap-3">
                    <div className="relative w-12 h-12 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                      {item.thumbnail_url
                        ? <img src={item.thumbnail_url} alt="" className="w-full h-full object-cover" loading="lazy" />
                        : <Music className="w-4 h-4 text-muted-foreground" />}
                      <span className="absolute top-0 left-0 w-5 h-5 rounded-br-lg bg-black/70 text-white text-[0.625rem] font-bold flex items-center justify-center">
                        {i + 1}
                      </span>
                    </div>

                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{item.song_title}</p>
                      <p className="text-xs text-muted-foreground truncate">{item.song_artist}</p>
                      <p className="text-[0.6875rem] text-muted-foreground/70 mt-0.5">added by {item.singer_name}</p>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {i > 0 && (
                        <button
                          onClick={() => handleMoveUp(item)}
                          title="Move up"
                          className="p-1.5 rounded-full hover:bg-muted transition-colors"
                        >
                          <ChevronUp className="w-4 h-4 text-muted-foreground" />
                        </button>
                      )}
                      {i > 0 && (
                        <button
                          onClick={() => handlePlayNext(item)}
                          title="Play this now"
                          className="p-1.5 rounded-full hover:bg-muted transition-colors"
                        >
                          <Play className="w-4 h-4 text-muted-foreground" />
                        </button>
                      )}
                      <button
                        onClick={() => handleRemove(item.id)}
                        title="Remove"
                        className="p-1.5 rounded-full hover:bg-destructive/10 transition-colors"
                      >
                        <X className="w-4 h-4 text-muted-foreground" />
                      </button>
                    </div>
                  </div>

                  {/* Assignment */}
                  <div className="flex items-center gap-2 mt-2.5 pt-2.5 border-t border-border/60">
                    <span className="text-[0.6875rem] text-muted-foreground shrink-0">Singing:</span>
                    <select
                      value={item.participant_id ?? ''}
                      onChange={e => handleAssign(item, e.target.value)}
                      className="flex-1 min-w-0 text-xs bg-muted/60 border border-border rounded-full px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">Unassigned</option>
                      {participants.map(p => (
                        <option key={p.id} value={p.id}>{p.name}{p.is_host ? ' (you)' : ''}</option>
                      ))}
                    </select>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {/* ── Sung Tonight ── */}
        {tab === 'sung' && (
          sungSongs.length === 0 ? (
            <div className="text-center py-10">
              <Trophy className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">Nothing sung yet tonight.</p>
              <p className="text-xs text-muted-foreground/60 mt-1">Songs appear here once they've been scored.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {sungSongs.map(item => (
                <div key={item.id} className="flex items-start gap-3 rounded-xl border border-border bg-card p-3">
                  <div className="w-12 h-12 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                    {item.thumbnail_url
                      ? <img src={item.thumbnail_url} alt="" className="w-full h-full object-cover" loading="lazy" />
                      : <Music className="w-4 h-4 text-muted-foreground" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{item.song_title}</p>
                    <p className="text-xs text-muted-foreground truncate">{item.song_artist}</p>
                    <div className="mt-1">
                      <ParticipantChip
                        p={item.participant_id ? byId.get(item.participant_id) ?? null : null}
                        size="xs"
                      />
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    {item.rating && (
                      <p className={`text-lg font-bold leading-none ${RATING_COLOR[item.rating] ?? 'text-muted-foreground'}`}>
                        {item.rating}
                      </p>
                    )}
                    {item.score !== null && (
                      <p className="text-sm font-semibold tabular-nums mt-0.5">{item.score}</p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {/* ── Party leaderboard ── */}
        {stageId && (
          <PartyLeaderboard
            stageId={stageId}
            currentSingerName={singingSong?.assigned_to ?? singingSong?.singer_name ?? null}
            isPartyActive={true}
          />
        )}

      </main>

      {/* ── Sticky Add song bar ── */}
      <div className="fixed bottom-0 left-0 right-0 z-30 p-4 bg-gradient-to-t from-background via-background to-transparent pointer-events-none">
        <div className="max-w-3xl mx-auto pointer-events-auto">
          <Button
            onClick={() => setAddOpen(true)}
            className="w-full h-14 rounded-full gradient-primary text-primary-foreground text-base font-semibold shadow-lg"
          >
            <Plus className="w-5 h-5 mr-2" /> Add song
          </Button>
        </div>
      </div>

      {/* ── Add song sheet ── */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Add a song
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            {/* Search */}
            <div className="flex gap-2">
              <Input
                placeholder="Search a song or artist..."
                value={addQuery}
                onChange={e => setAddQuery(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleAddSearch()}
                className="rounded-full h-11"
                autoFocus
              />
              <Button
                onClick={handleAddSearch}
                disabled={isAddSearching || !addQuery.trim()}
                size="icon"
                className="gradient-primary text-primary-foreground rounded-full h-11 w-11 shrink-0"
              >
                {isAddSearching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              </Button>
            </div>

            {/* Who is it for */}
            <div>
              <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1.5">
                <Mic className="w-3.5 h-3.5" /> Who's singing this?
              </p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  onClick={() => setAddForParticipantId('')}
                  className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${
                    addForParticipantId === ''
                      ? 'border-primary bg-primary/10 text-primary font-medium'
                      : 'border-border text-muted-foreground hover:bg-muted'
                  }`}
                >
                  Anyone
                </button>
                {participants.map(p => {
                  const c = colorFor(p.color_index);
                  const on = addForParticipantId === p.id;
                  return (
                    <button
                      key={p.id}
                      onClick={() => setAddForParticipantId(p.id)}
                      className={`inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full text-xs border transition-colors ${
                        on ? `${c.bg} ${c.text} border-transparent font-medium ring-2 ${c.ring}`
                           : 'border-border text-muted-foreground hover:bg-muted'
                      }`}
                    >
                      <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${c.dot}`}>
                        {participantInitial(p.name)}
                      </span>
                      {p.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Results */}
            {addResults.length > 0 ? (
              <div className="rounded-xl border border-border overflow-hidden">
                {addResults.map(track => (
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
                      onClick={() => handleAddSong(track)}
                      disabled={addedTrackId === track.id}
                    >
                      {addedTrackId === track.id ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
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

      {/* ── Roster sheet ── */}
      <Dialog open={rosterOpen} onOpenChange={setRosterOpen}>
        <DialogContent className="max-w-md max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Singers ({participants.length})
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            {/* Add */}
            <div className="flex gap-2">
              <Input
                placeholder="Add a singer's name"
                value={newName}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddParticipant(); } }}
                maxLength={40}
                className="h-11"
              />
              <Button
                onClick={handleAddParticipant}
                disabled={addingName || !newName.trim()}
                size="icon"
                className="h-11 w-11 shrink-0 gradient-primary text-primary-foreground"
              >
                {addingName ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              </Button>
            </div>

            {/* List */}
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
                        {p.name}{p.is_host && <span className="text-muted-foreground font-normal"> · you</span>}
                      </p>
                      <p className={`text-[0.6875rem] ${p.user_id ? 'text-emerald-500' : 'text-muted-foreground'}`}>
                        {p.user_id ? '● Joined' : '○ Not joined yet'}
                      </p>
                    </div>
                    {!p.is_host && (
                      <button
                        onClick={() => handleRemoveParticipant(p)}
                        aria-label={`Remove ${p.name}`}
                        className="p-2 rounded-full hover:bg-destructive/10 transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-muted-foreground hover:text-destructive" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <p className="text-[0.6875rem] text-muted-foreground">
              Removing a singer doesn't delete the songs they've already sung.
            </p>
          </div>
        </DialogContent>
      </Dialog>

    </div>
  );
}
