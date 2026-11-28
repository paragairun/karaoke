// =============================================================================
// PartyStage.tsx — Host control screen
// =============================================================================
// CHANGELOG
// v1 — Original. Missing stageId in activePartyContext, audioUrl as cache key.
// v2 — Clean rewrite. track_id cache key, dynamic source, PartyLeaderboard.
// v3 — num_participants in header; assigned_to free text.
// v4 — Real participant roster, Up Next / Sung Tonight tabs, bottom Add-song.
// v5 — CURRENT:
//   ADDED:
//   - Join QR code in the code card, tap to enlarge for scanning across a room.
//   - Fair order toggle (stages.fair_order). When on, the queue is rewritten
//     into round-robin order after every change so one person cannot monopolise
//     the night; manual reordering is hidden while it is on, because two
//     orderings fighting each other is worse than either alone.
//   - Duets: a second singer per song. Both names go into assigned_to, and the
//     rotation credits the turn to both.
//   - Skip: a queued song the singer has bailed on goes to status 'skipped'
//     instead of being deleted, so the night's record stays honest.
//   - Per-singer stats in the roster sheet: songs sung, best score, and who
//     has not had a turn yet — the thing a host actually needs to see.
//   - Recap card on End: podium, everyone's best song, totals, shareable.
//     Ending a party used to erase it with no record at all.
// =============================================================================

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { searchAllSources } from "@/lib/searchSources";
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
import { fairOrder, positionUpdates, type RotatableSong } from "@/lib/partyRotation";
import { drawRecap, shareRecap, standingsFor, type RecapSong } from "@/lib/partyRecap";
import {
  ArrowLeft, Copy, Check, Play, X, Music, Loader2, Mic, Share2, HelpCircle,
  Search, Plus, Users, ChevronUp, Trophy, UserPlus, Trash2, QrCode,
  Shuffle, SkipForward, UserPlus2, RotateCcw,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SearchTrack {
  id: string; title: string; artist: string; thumbnail: string;
  duration: string; audioUrl: string; album?: string; language?: string; source?: string;
}

interface QueueItem {
  id: string; track_id: string; song_title: string; song_artist: string | null;
  thumbnail_url: string | null; audio_url: string; duration_seconds: number | null;
  language: string | null; album: string | null; singer_name: string; device_id: string;
  position: number; status: 'queued' | 'ready' | 'singing' | 'completed' | 'skipped';
  score: number | null; rating: string | null;
  assigned_to: string | null; participant_id: string | null; participant_id_2: string | null;
}

type Tab = 'queue' | 'sung';

const RATING_COLOR: Record<string, string> = {
  L: 'text-yellow-400', S: 'text-score-perfect', A: 'text-score-great',
  B: 'text-score-good', C: 'text-score-ok', D: 'text-score-ok', F: 'text-score-miss',
};

/** Display name for a song's singers — "Amit" or "Amit & Bina". */
function singerLabel(a: Participant | null, b: Participant | null): string | null {
  if (a && b) return `${a.name} & ${b.name}`;
  return a?.name ?? b?.name ?? null;
}

// ─── Participant chip ─────────────────────────────────────────────────────────

function ParticipantChip({ p, p2, size = 'sm' }: { p: Participant | null; p2?: Participant | null; size?: 'sm' | 'xs' }) {
  if (!p && !p2) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <span className="w-5 h-5 rounded-full bg-muted flex items-center justify-center text-[0.625rem]">?</span>
        Unassigned
      </span>
    );
  }
  const dim = size === 'xs';
  const avatar = (x: Participant) => {
    const c = colorFor(x.color_index);
    return (
      <span key={x.id} className={`${dim ? 'w-4 h-4 text-[0.5625rem]' : 'w-5 h-5 text-[0.625rem]'} rounded-full flex items-center justify-center font-bold text-white ${c.dot}`}>
        {participantInitial(x.name)}
      </span>
    );
  };
  const main = p ?? p2!;
  const c = colorFor(main.color_index);
  return (
    <span className={`inline-flex items-center gap-1.5 ${dim ? 'text-[0.6875rem]' : 'text-xs'} font-medium ${c.text}`}>
      <span className="flex -space-x-1.5">{p && avatar(p)}{p2 && avatar(p2)}</span>
      {singerLabel(p ?? null, p2 ?? null)}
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
  const [fairOrderOn, setFairOrderOn] = useState(false);
  const [isHost, setIsHost] = useState<boolean | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [tab, setTab] = useState<Tab>('queue');

  // QR
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrOpen, setQrOpen] = useState(false);

  // Add-song sheet
  const [addOpen, setAddOpen] = useState(false);
  const [addQuery, setAddQuery] = useState('');
  const [addResults, setAddResults] = useState<SearchTrack[]>([]);
  const [isAddSearching, setIsAddSearching] = useState(false);
  const [addedTrackId, setAddedTrackId] = useState<string | null>(null);
  const [addForParticipantId, setAddForParticipantId] = useState('');
  const [addDuetPartnerId, setAddDuetPartnerId] = useState('');

  // Roster sheet
  const [rosterOpen, setRosterOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [addingName, setAddingName] = useState(false);

  // Recap / end
  const [recapOpen, setRecapOpen] = useState(false);
  const [recapImg, setRecapImg] = useState('');
  const [sharingRecap, setSharingRecap] = useState(false);
  const [endingParty, setEndingParty] = useState(false);

  const preSeparatedRef = useRef<Set<string>>(new Set());
  const reorderingRef = useRef(false);
  const deviceId = getDeviceId();

  const joinUrl = `${window.location.origin}/party/join?code=${(code ?? '').toUpperCase()}`;

  // ── Load stage + verify host ────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading || !code) return;
    const load = async () => {
      const { data, error } = await supabase
        .from('stages')
        .select('id, name, host_user_id, is_active, fair_order')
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
      setFairOrderOn(!!data.fair_order);
      setIsHost(true);
      setLoading(false);
    };
    load();
  }, [code, user, authLoading, navigate, toast]);

  // ── QR code ─────────────────────────────────────────────────────────────────
  // The encoder is ~40KB and nothing on this screen blocks on it, so it is
  // imported dynamically: it lands in its own chunk and loads alongside the
  // page instead of inflating it. A failure here costs only the QR — the code
  // and the share link still work.
  useEffect(() => {
    if (!code) return;
    let cancelled = false;

    import('qrcode')
      .then(({ default: QRCode }) => QRCode.toDataURL(joinUrl, {
        margin: 1,
        width: 480,
        errorCorrectionLevel: 'M',
        color: { dark: '#000000', light: '#ffffff' },
      }))
      .then(url => { if (!cancelled) setQrDataUrl(url); })
      .catch(e => console.warn('[Party] QR generation failed (non-fatal):', e));

    return () => { cancelled = true; };
  }, [code, joinUrl]);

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

  const joinedCount = participants.filter(p => p.user_id).length;

  /** Songs sung, best score and last turn, per singer — for the roster sheet. */
  const singerStats = useMemo(() => {
    const stats = new Map<string, { songs: number; best: number; lastAt: number }>();
    for (const q of queue) {
      if (q.status !== 'completed') continue;
      for (const pid of [q.participant_id, q.participant_id_2]) {
        if (!pid) continue;
        const row = stats.get(pid) ?? { songs: 0, best: 0, lastAt: 0 };
        row.songs += 1;
        if (q.score !== null && q.score > row.best) row.best = q.score;
        stats.set(pid, row);
      }
    }
    return stats;
  }, [queue]);

  // ── Fair order ──────────────────────────────────────────────────────────────
  // Rewrites position so every device sees the same order. positionUpdates
  // returns [] once the queue is already fair, so the realtime echo of our own
  // writes settles instead of looping.
  const applyFairOrder = useCallback(async () => {
    if (!stageId || reorderingRef.current) return;
    const rotatable: RotatableSong[] = queuedSongs.map(q => ({
      id: q.id,
      participant_id: q.participant_id,
      participant_id_2: q.participant_id_2,
      position: q.position,
      created_at: (q as any).created_at ?? new Date().toISOString(),
    }));
    const history = queue
      .filter(q => q.status === 'completed' || q.status === 'skipped')
      .map(q => ({
        participant_id: q.participant_id,
        participant_id_2: q.participant_id_2,
        created_at: (q as any).created_at ?? new Date().toISOString(),
      }));

    const updates = positionUpdates(fairOrder(rotatable, history));
    if (updates.length === 0) return;

    reorderingRef.current = true;
    try {
      await Promise.all(updates.map(u =>
        supabase.from('stage_queue').update({ position: u.position }).eq('id', u.id)));
    } finally {
      reorderingRef.current = false;
    }
  }, [stageId, queuedSongs, queue]);

  useEffect(() => {
    if (fairOrderOn) void applyFairOrder();
  }, [fairOrderOn, applyFairOrder]);

  const toggleFairOrder = useCallback(async () => {
    if (!stageId) return;
    const next = !fairOrderOn;
    setFairOrderOn(next);
    const { error } = await supabase.from('stages').update({ fair_order: next }).eq('id', stageId);
    if (error) {
      setFairOrderOn(!next);
      toast({ title: 'Could not change turn order', variant: 'destructive' });
      return;
    }
    toast({
      title: next ? 'Fair turns on' : 'Fair turns off',
      description: next
        ? 'Everyone sings once before anyone sings twice'
        : 'Back to the order songs were added',
    });
  }, [stageId, fairOrderOn, toast]);

  // ── Handlers ────────────────────────────────────────────────────────────────

  const handleCopyCode = () => {
    if (!code) return;
    navigator.clipboard.writeText(code.toUpperCase());
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShareCode = async () => {
    if (!code) return;
    const text = `Join my KaraokeParty! Code: ${code.toUpperCase()}\n${joinUrl}`;
    if (navigator.share) {
      try { await navigator.share({ title: `${stageName} — KaraokeParty`, text, url: joinUrl }); }
      catch { /* cancelled */ }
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

  // Both sources queried independently, each rendered as it lands — see the
  // note on the same change in PartyQueue. The combined endpoint this used to
  // call waits for both server-side, so a cold source froze the host's own
  // "add a song" for the length of its timeout.
  const handleAddSearch = useCallback(async () => {
    if (!addQuery.trim()) return;
    setIsAddSearching(true);
    setAddResults([]);

    const { total, failed } = await searchAllSources<SearchTrack>({
      query: addQuery,
      invoke: (tier, q) => supabase.functions.invoke('search-music', { body: { query: q, tier } }),
      onTracks: setAddResults,
    });

    setIsAddSearching(false);
    if (total === 0 && failed.length > 0) {
      toast({ title: 'Search failed', description: 'Please try again', variant: 'destructive' });
    }
  }, [addQuery, toast]);

  const nextPosition = useCallback(
    () => queue.reduce((max, q) => Math.max(max, q.position ?? 0), 0) + 1,
    [queue],
  );

  const handleAddSong = async (track: SearchTrack) => {
    if (!stageId || !user) return;
    setAddedTrackId(track.id);

    const a = addForParticipantId ? byId.get(addForParticipantId) ?? null : null;
    const b = addDuetPartnerId && addDuetPartnerId !== addForParticipantId
      ? byId.get(addDuetPartnerId) ?? null : null;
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
      participant_id: a?.id ?? null,
      participant_id_2: b?.id ?? null,
      assigned_to: singerLabel(a, b),
    });

    if (error) {
      toast({ title: 'Could not add song', variant: 'destructive' });
      setAddedTrackId(null);
    } else {
      toast({ title: 'Added to queue', description: singerLabel(a, b) ? `For ${singerLabel(a, b)}` : undefined });
      setTimeout(() => setAddedTrackId(null), 1500);
    }
  };

  /** Reassign a queued song's singer, or its duet partner. */
  const handleAssign = useCallback(async (item: QueueItem, slot: 1 | 2, participantId: string) => {
    const chosen = participantId ? byId.get(participantId) ?? null : null;

    let pid = item.participant_id;
    let pid2 = item.participant_id_2;
    if (slot === 1) {
      pid = chosen?.id ?? null;
      if (!pid) pid2 = null;                 // no lead singer means no duet
      else if (pid2 === pid) pid2 = null;    // can't duet with yourself
    } else {
      pid2 = chosen?.id ?? null;
      if (pid2 && pid2 === pid) pid2 = null;
    }

    const a = pid ? byId.get(pid) ?? null : null;
    const b = pid2 ? byId.get(pid2) ?? null : null;

    setQueue(prev => prev.map(q =>
      q.id === item.id ? { ...q, participant_id: pid, participant_id_2: pid2, assigned_to: singerLabel(a, b) } : q));

    const { error } = await supabase
      .from('stage_queue')
      .update({ participant_id: pid, participant_id_2: pid2, assigned_to: singerLabel(a, b) })
      .eq('id', item.id);
    if (error) toast({ title: 'Could not reassign', variant: 'destructive' });
  }, [byId, toast]);

  const handleRemove = async (id: string) => {
    await supabase.from('stage_queue').delete().eq('id', id);
  };

  /** Singer bailed — keep the row so the night's record stays honest. */
  const handleSkip = useCallback(async (item: QueueItem) => {
    const { error } = await supabase.from('stage_queue').update({ status: 'skipped' }).eq('id', item.id);
    if (error) { toast({ title: 'Could not skip', variant: 'destructive' }); return; }
    toast({ title: 'Skipped', description: item.song_title });
  }, [toast]);

  /**
   * Puts the song currently on stage back at the front of the queue.
   *
   * The singing device normally releases its own song when the singer leaves,
   * but it cannot if the tab was closed, the phone died, or it went offline
   * mid-song. Without a control here the party would be stuck showing "On
   * stage now" with no Play button and no way forward, so the host always
   * needs a way to take the stage back.
   */
  const handleReclaim = useCallback(async (item: QueueItem) => {
    const { error } = await supabase
      .from('stage_queue')
      .update({ status: 'queued' })
      .eq('id', item.id);
    if (error) { toast({ title: 'Could not return the song to the queue', variant: 'destructive' }); return; }
    toast({ title: 'Back in the queue', description: item.song_title });
  }, [toast]);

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

  // ── Background pre-separation of the next queued song ───────────────────────
  useEffect(() => {
    const next = queuedSongs[0];
    if (!next || preSeparatedRef.current.has(next.id)) return;
    preSeparatedRef.current.add(next.id);
    separateVocals(next.audio_url, 'background', next.track_id)
      .then(result => { if (result) console.log('[Party] Pre-separated:', next.song_title, result.fromCache ? '(cache)' : '(fresh)'); })
      .catch(e => console.warn('[Party] Pre-separation failed (non-fatal):', e));
  }, [queuedSongs, separateVocals]);

  // ── Recap / end ─────────────────────────────────────────────────────────────

  const recapInput = useCallback(() => ({
    partyName: stageName,
    code: (code ?? '').toUpperCase(),
    songs: queue.map(q => ({
      song_title: q.song_title,
      participant_id: q.participant_id,
      participant_id_2: q.participant_id_2,
      score: q.score,
      rating: q.rating,
      status: q.status,
    })) as RecapSong[],
    participants,
  }), [stageName, code, queue, participants]);

  const openRecap = useCallback(() => {
    try {
      const canvas = drawRecap(recapInput());
      setRecapImg(canvas.toDataURL('image/png'));
    } catch (e) {
      console.warn('[Party] recap draw failed:', e);
      setRecapImg('');
    }
    setRecapOpen(true);
  }, [recapInput]);

  const handleShareRecap = useCallback(async () => {
    setSharingRecap(true);
    const { ok, method } = await shareRecap(recapInput());
    setSharingRecap(false);
    if (ok && method === 'clipboard') toast({ title: 'Recap copied to clipboard' });
    else if (!ok) toast({ title: 'Could not share the recap', variant: 'destructive' });
  }, [recapInput, toast]);

  const handleEndParty = useCallback(async () => {
    if (!stageId) return;
    setEndingParty(true);
    await supabase.from('stages').update({ is_active: false }).eq('id', stageId);
    setEndingParty(false);
    navigate('/');
  }, [stageId, navigate]);

  // ── Render ──────────────────────────────────────────────────────────────────
  if (loading || isHost === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  const standings = standingsFor(recapInput().songs, participants);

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
          <Button variant="outline" size="sm" onClick={openRecap} className="shrink-0">End</Button>
        </div>
      </header>

      <main className="max-w-3xl mx-auto p-4 pb-24 space-y-4">

        {/* ── Join card ── */}
        <div className="rounded-2xl border border-border bg-card p-4">
          <div className="flex items-start gap-4">
            <div className="flex-1 min-w-0">
              <p className="text-xs text-muted-foreground mb-1">Share this code with friends</p>
              <p className="text-3xl font-bold tracking-[0.3em] text-gradient">{code?.toUpperCase()}</p>
              <div className="flex gap-2 mt-3">
                <Button variant="outline" size="sm" onClick={handleCopyCode}>
                  {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                </Button>
                <Button size="sm" className="gradient-primary text-primary-foreground" onClick={handleShareCode}>
                  <Share2 className="w-4 h-4 mr-1.5" />Share
                </Button>
              </div>
            </div>

            {/* QR — tap to enlarge for scanning across a room */}
            {qrDataUrl && (
              <button
                onClick={() => setQrOpen(true)}
                className="shrink-0 rounded-xl bg-white p-1.5 border border-border hover:scale-105 transition-transform"
                title="Tap to enlarge"
              >
                <img src={qrDataUrl} alt="QR code to join this party" className="w-20 h-20 block" />
                <span className="flex items-center justify-center gap-0.5 text-[0.5625rem] text-black/60 pt-0.5 font-medium">
                  <QrCode className="w-2.5 h-2.5" /> Scan
                </span>
              </button>
            )}
          </div>

          {/* Roster strip */}
          <div className="flex items-center gap-2 flex-wrap pt-3 mt-3 border-t border-border/60">
            {participants.map(p => {
              const c = colorFor(p.color_index);
              const stat = singerStats.get(p.id);
              return (
                <span
                  key={p.id}
                  title={`${p.name} — ${p.user_id ? 'joined' : 'not joined yet'}${stat ? `, ${stat.songs} sung` : ''}`}
                  className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full text-xs font-medium ${c.bg} ${c.text} ${p.user_id ? '' : 'opacity-50'}`}
                >
                  <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${c.dot}`}>
                    {participantInitial(p.name)}
                  </span>
                  {p.name}
                  {p.is_host && <span className="opacity-60">· you</span>}
                  {stat && stat.songs > 0 && <span className="opacity-60">· {stat.songs}</span>}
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
            <p className="text-[0.6875rem] text-muted-foreground mt-2">{joinedCount} of {participants.length} joined</p>
          )}

          <button onClick={() => setShowHelp(s => !s)} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mt-3">
            <HelpCircle className="w-3.5 h-3.5" /> How does this work?
          </button>
          {showHelp && (
            <div className="mt-2 text-xs text-muted-foreground space-y-1 bg-muted/50 rounded-lg p-3">
              <p>1. Share the code or let friends scan the QR — they sign in and join on their phones.</p>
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
              <ParticipantChip
                p={singingSong.participant_id ? byId.get(singingSong.participant_id) ?? null : null}
                p2={singingSong.participant_id_2 ? byId.get(singingSong.participant_id_2) ?? null : null}
              />
            </div>
            {/* Escape hatch: if the singing device never came back — closed tab,
                dead battery, lost signal — this is the only way the party moves
                on, so it is always available rather than hidden behind a timer. */}
            <div className="flex gap-2 mt-3 pt-3 border-t border-border/60">
              <Button variant="outline" size="sm" className="flex-1 h-9" onClick={() => handleReclaim(singingSong)}>
                <RotateCcw className="w-3.5 h-3.5 mr-1.5" /> Back to queue
              </Button>
              <Button variant="outline" size="sm" className="flex-1 h-9" onClick={() => handleSkip(singingSong)}>
                <SkipForward className="w-3.5 h-3.5 mr-1.5" /> Skip
              </Button>
            </div>
            <p className="text-[0.6875rem] text-muted-foreground mt-2">
              Nobody singing? Put it back or skip it to free the stage.
            </p>
          </div>
        ) : queuedSongs.length > 0 ? (
          <div className="rounded-2xl border-2 border-primary bg-card p-4 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground mb-1">Up next</p>
              <p className="font-semibold truncate">{queuedSongs[0].song_title}</p>
              <div className="mt-1">
                <ParticipantChip
                  p={queuedSongs[0].participant_id ? byId.get(queuedSongs[0].participant_id) ?? null : null}
                  p2={queuedSongs[0].participant_id_2 ? byId.get(queuedSongs[0].participant_id_2) ?? null : null}
                />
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
                tab === key ? 'gradient-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* ── Up Next ── */}
        {tab === 'queue' && (
          <>
            {/* Fair turns toggle */}
            <button
              onClick={toggleFairOrder}
              className={`w-full flex items-center gap-3 p-3 rounded-xl border transition-colors text-left ${
                fairOrderOn ? 'border-primary/50 bg-primary/5' : 'border-border bg-card hover:bg-muted/40'
              }`}
            >
              <Shuffle className={`w-4 h-4 shrink-0 ${fairOrderOn ? 'text-primary' : 'text-muted-foreground'}`} />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium">Fair turns {fairOrderOn ? 'on' : 'off'}</p>
                <p className="text-xs text-muted-foreground">
                  {fairOrderOn
                    ? 'Everyone sings once before anyone sings twice'
                    : 'Songs play in the order they were added'}
                </p>
              </div>
              <span className={`shrink-0 w-10 h-6 rounded-full transition-colors relative ${fairOrderOn ? 'bg-primary' : 'bg-muted'}`}>
                <span className={`absolute top-1 w-4 h-4 rounded-full bg-white transition-all ${fairOrderOn ? 'left-5' : 'left-1'}`} />
              </span>
            </button>

            {queuedSongs.length === 0 ? (
              <div className="text-center py-10">
                <Music className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
                <p className="text-sm text-muted-foreground">Nothing queued yet.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {queuedSongs.map((item, i) => {
                  const a = item.participant_id ? byId.get(item.participant_id) ?? null : null;
                  const b = item.participant_id_2 ? byId.get(item.participant_id_2) ?? null : null;
                  return (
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

                        <div className="flex items-center gap-0.5 shrink-0">
                          {/* Manual reorder is hidden while fair turns runs the order */}
                          {!fairOrderOn && i > 0 && (
                            <button onClick={() => handleMoveUp(item)} title="Move up" className="p-1.5 rounded-full hover:bg-muted transition-colors">
                              <ChevronUp className="w-4 h-4 text-muted-foreground" />
                            </button>
                          )}
                          {i > 0 && (
                            <button onClick={() => handlePlayNext(item)} title="Play this now" className="p-1.5 rounded-full hover:bg-muted transition-colors">
                              <Play className="w-4 h-4 text-muted-foreground" />
                            </button>
                          )}
                          <button onClick={() => handleSkip(item)} title="Skip — singer passed" className="p-1.5 rounded-full hover:bg-muted transition-colors">
                            <SkipForward className="w-4 h-4 text-muted-foreground" />
                          </button>
                          <button onClick={() => handleRemove(item.id)} title="Remove" className="p-1.5 rounded-full hover:bg-destructive/10 transition-colors">
                            <X className="w-4 h-4 text-muted-foreground" />
                          </button>
                        </div>
                      </div>

                      {/* Assignment + duet */}
                      <div className="flex items-center gap-2 mt-2.5 pt-2.5 border-t border-border/60 flex-wrap">
                        <span className="text-[0.6875rem] text-muted-foreground shrink-0">Singing:</span>
                        <select
                          value={item.participant_id ?? ''}
                          onChange={e => handleAssign(item, 1, e.target.value)}
                          className="flex-1 min-w-[7rem] text-xs bg-muted/60 border border-border rounded-full px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary"
                        >
                          <option value="">Unassigned</option>
                          {participants.map(p => (
                            <option key={p.id} value={p.id}>{p.name}{p.is_host ? ' (you)' : ''}</option>
                          ))}
                        </select>

                        {a && (
                          <>
                            <UserPlus2 className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                            <select
                              value={item.participant_id_2 ?? ''}
                              onChange={e => handleAssign(item, 2, e.target.value)}
                              className="flex-1 min-w-[7rem] text-xs bg-muted/60 border border-border rounded-full px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary"
                            >
                              <option value="">Solo</option>
                              {participants.filter(p => p.id !== item.participant_id).map(p => (
                                <option key={p.id} value={p.id}>Duet with {p.name}</option>
                              ))}
                            </select>
                          </>
                        )}
                      </div>
                      {b && (
                        <p className="text-[0.6875rem] text-primary mt-1.5">🎤 Duet — counts as a turn for both</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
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
              {sungSongs.map(item => {
                const skipped = item.status === 'skipped';
                return (
                  <div key={item.id} className={`flex items-start gap-3 rounded-xl border border-border bg-card p-3 ${skipped ? 'opacity-60' : ''}`}>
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
                          p2={item.participant_id_2 ? byId.get(item.participant_id_2) ?? null : null}
                          size="xs"
                        />
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      {skipped ? (
                        <span className="text-[0.6875rem] text-muted-foreground border border-border rounded-full px-2 py-0.5">skipped</span>
                      ) : (
                        <>
                          {item.rating && (
                            <p className={`text-lg font-bold leading-none ${RATING_COLOR[item.rating] ?? 'text-muted-foreground'}`}>{item.rating}</p>
                          )}
                          {item.score !== null && <p className="text-sm font-semibold tabular-nums mt-0.5">{item.score}</p>}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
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

      {/* ── QR enlarge ── */}
      <Dialog open={qrOpen} onOpenChange={setQrOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Scan to join
            </DialogTitle>
          </DialogHeader>
          <div className="flex flex-col items-center gap-3">
            {qrDataUrl && (
              <div className="rounded-2xl bg-white p-4">
                <img src={qrDataUrl} alt="QR code to join this party" className="w-full max-w-[260px] block" />
              </div>
            )}
            <p className="text-3xl font-bold tracking-[0.3em] text-gradient">{code?.toUpperCase()}</p>
            <p className="text-xs text-muted-foreground text-center">
              Point a phone camera at this, or enter the code at karaokeparty.in/party/join
            </p>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Add song sheet ── */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">Add a song</DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex gap-2">
              <Input
                placeholder="Search a song or artist..."
                value={addQuery}
                onChange={e => setAddQuery(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleAddSearch()}
                className="rounded-full h-11"
                autoFocus
              />
              <Button onClick={handleAddSearch} disabled={isAddSearching || !addQuery.trim()} size="icon" className="gradient-primary text-primary-foreground rounded-full h-11 w-11 shrink-0">
                {isAddSearching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              </Button>
            </div>

            {/* Who's singing */}
            <div>
              <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1.5"><Mic className="w-3.5 h-3.5" /> Who's singing this?</p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  onClick={() => { setAddForParticipantId(''); setAddDuetPartnerId(''); }}
                  className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${
                    addForParticipantId === '' ? 'border-primary bg-primary/10 text-primary font-medium' : 'border-border text-muted-foreground hover:bg-muted'
                  }`}
                >Anyone</button>
                {participants.map(p => {
                  const c = colorFor(p.color_index);
                  const on = addForParticipantId === p.id;
                  return (
                    <button
                      key={p.id}
                      onClick={() => { setAddForParticipantId(p.id); if (addDuetPartnerId === p.id) setAddDuetPartnerId(''); }}
                      className={`inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full text-xs border transition-colors ${
                        on ? `${c.bg} ${c.text} border-transparent font-medium ring-2 ${c.ring}` : 'border-border text-muted-foreground hover:bg-muted'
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

            {/* Duet partner — only meaningful once a lead singer is chosen */}
            {addForParticipantId && (
              <div>
                <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1.5"><UserPlus2 className="w-3.5 h-3.5" /> Make it a duet?</p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    onClick={() => setAddDuetPartnerId('')}
                    className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${
                      addDuetPartnerId === '' ? 'border-primary bg-primary/10 text-primary font-medium' : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                  >Solo</button>
                  {participants.filter(p => p.id !== addForParticipantId).map(p => {
                    const c = colorFor(p.color_index);
                    const on = addDuetPartnerId === p.id;
                    return (
                      <button
                        key={p.id}
                        onClick={() => setAddDuetPartnerId(on ? '' : p.id)}
                        className={`inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full text-xs border transition-colors ${
                          on ? `${c.bg} ${c.text} border-transparent font-medium ring-2 ${c.ring}` : 'border-border text-muted-foreground hover:bg-muted'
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
            )}

            {/* Results */}
            {addResults.length > 0 ? (
              <div className="rounded-xl border border-border overflow-hidden">
                {addResults.map(track => (
                  <div key={track.id} className="flex items-center gap-3 p-2 hover:bg-muted/50 border-b border-border/50 last:border-0">
                    <div className="w-10 h-10 rounded-lg bg-muted shrink-0 overflow-hidden flex items-center justify-center">
                      {track.thumbnail ? <img src={track.thumbnail} alt="" className="w-full h-full object-cover" loading="lazy" /> : <Music className="w-4 h-4 text-muted-foreground" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{track.title}</p>
                      <p className="text-xs text-muted-foreground truncate">{track.artist}</p>
                    </div>
                    <Button size="icon" className="h-9 w-9 shrink-0 rounded-full gradient-primary text-primary-foreground" onClick={() => handleAddSong(track)} disabled={addedTrackId === track.id}>
                      {addedTrackId === track.id ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-center text-xs text-muted-foreground py-6">Search for a song to add it to the queue.</p>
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
            <div className="flex gap-2">
              <Input
                placeholder="Add a singer's name"
                value={newName}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddParticipant(); } }}
                maxLength={40}
                className="h-11"
              />
              <Button onClick={handleAddParticipant} disabled={addingName || !newName.trim()} size="icon" className="h-11 w-11 shrink-0 gradient-primary text-primary-foreground">
                {addingName ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              </Button>
            </div>

            <div className="space-y-1.5">
              {participants.map(p => {
                const c = colorFor(p.color_index);
                const stat = singerStats.get(p.id);
                const notYet = !stat || stat.songs === 0;
                return (
                  <div key={p.id} className="flex items-center gap-3 p-2.5 rounded-xl bg-muted/40">
                    <span className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold text-white shrink-0 ${c.dot}`}>
                      {participantInitial(p.name)}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">
                        {p.name}{p.is_host && <span className="text-muted-foreground font-normal"> · you</span>}
                      </p>
                      <p className="text-[0.6875rem] text-muted-foreground">
                        <span className={p.user_id ? 'text-emerald-500' : ''}>{p.user_id ? '● Joined' : '○ Not joined'}</span>
                        {' · '}
                        {notYet
                          ? <span className="text-amber-600 dark:text-amber-500">hasn't sung yet</span>
                          : <>{stat!.songs} sung{stat!.best > 0 ? ` · best ${stat!.best}` : ''}</>}
                      </p>
                    </div>
                    {!p.is_host && (
                      <button onClick={() => handleRemoveParticipant(p)} aria-label={`Remove ${p.name}`} className="p-2 rounded-full hover:bg-destructive/10 transition-colors shrink-0">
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

      {/* ── Recap / end party ── */}
      <Dialog open={recapOpen} onOpenChange={setRecapOpen}>
        <DialogContent className="max-w-md max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold tracking-widest uppercase text-muted-foreground">
              Tonight's recap
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            {recapImg ? (
              <img src={recapImg} alt="Party recap card" className="w-full rounded-xl border border-border" />
            ) : (
              <p className="text-sm text-muted-foreground text-center py-6">
                Nothing was scored tonight, so there's no recap to show.
              </p>
            )}

            {standings.length > 0 && (
              <p className="text-sm text-center">
                <span className="font-semibold">{standings[0].participant.name}</span> took it with{' '}
                <span className="font-semibold text-primary">{standings[0].best}</span>
              </p>
            )}

            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1 h-11"
                onClick={handleShareRecap}
                disabled={sharingRecap || standings.length === 0}
              >
                {sharingRecap ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Share2 className="w-4 h-4 mr-2" />}
                Share
              </Button>
              <Button variant="outline" className="flex-1 h-11" onClick={() => setRecapOpen(false)}>
                Keep going
              </Button>
            </div>

            <Button
              className="w-full h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={handleEndParty}
              disabled={endingParty}
            >
              {endingParty && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              End party
            </Button>
            <p className="text-[0.6875rem] text-muted-foreground text-center">
              Ending closes the party for everyone. Scores stay on the leaderboard.
            </p>
          </div>
        </DialogContent>
      </Dialog>

    </div>
  );
}
