// =============================================================================
// CreateParty.tsx — Host Party creation
// =============================================================================
// CHANGELOG
// v1 — Original. Card-heavy layout, no stageId in context.
// v2 — Clean rewrite. stageId stored in sessionStorage. handleCreate useCallback.
// v3 — num_participants field: how many people will be singing.
// v4 — CURRENT: participant NAMES instead of a bare count.
//   CHANGED:
//   - The "how many people" number input is replaced by a name entry list.
//     The host types each singer's name; they appear as removable chips.
//     num_participants is still written (= names.length) so nothing that
//     reads it breaks, but the roster itself is the real data now.
//   - The host's own display name is seeded into the roster automatically and
//     marked is_host, so the host never has to claim a name on their own party.
//   ADDED:
//   - Roster rows written to stage_participants right after the stage insert.
//     A roster failure is non-fatal: the party still opens and the host can
//     add names from the stage screen.
// =============================================================================

import { useState, useCallback, useRef } from "react";
import { useNavigate, Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { addParticipants, colorFor, participantInitial } from "@/lib/partyParticipants";
import { ArrowLeft, Mic, Loader2, Plus, X, Users } from "lucide-react";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O — avoids confusion with 1/0
const MAX_PARTICIPANTS = 50;

function generateCode(): string {
  return Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function CreateParty() {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();

  const [partyName, setPartyName] = useState('');
  const [names, setNames] = useState<string[]>([]);
  const [nameDraft, setNameDraft] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const hostName = user?.user_metadata?.username || user?.user_metadata?.full_name || 'Host';

  // ── Roster entry ──────────────────────────────────────────────────────────
  const addName = useCallback(() => {
    const n = nameDraft.trim();
    if (!n) return;
    if (names.length >= MAX_PARTICIPANTS) {
      toast({ title: `Up to ${MAX_PARTICIPANTS} singers`, variant: 'destructive' });
      return;
    }
    // Case-insensitive duplicate check — the DB enforces this too, but catching
    // it here keeps the host from losing the whole roster to one repeated name.
    if (names.some(x => x.toLowerCase() === n.toLowerCase()) || n.toLowerCase() === hostName.toLowerCase()) {
      toast({ title: 'That name is already in the list', variant: 'destructive' });
      return;
    }
    setNames(prev => [...prev, n]);
    setNameDraft('');
    nameInputRef.current?.focus();
  }, [nameDraft, names, hostName, toast]);

  const removeName = useCallback((n: string) => {
    setNames(prev => prev.filter(x => x !== n));
  }, []);

  // ── Create ────────────────────────────────────────────────────────────────
  const handleCreate = useCallback(async () => {
    if (!user || !partyName.trim()) return;
    setIsCreating(true);

    // The host is always singer #1 on the roster.
    const roster = [hostName, ...names];

    try {
      // Retry up to 5 times on code collision (unique constraint violation)
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateCode();
        const { data, error } = await supabase
          .from('stages')
          .insert({
            code,
            name: partyName.trim(),
            host_user_id: user.id,
            num_participants: roster.length >= 2 ? roster.length : null,
          })
          .select('id')
          .single();

        if (!error && data) {
          // Seed the roster. Non-fatal: if this fails the party still opens and
          // the host can add names from the stage screen, so we warn rather
          // than block on it.
          const { error: rosterError } = await addParticipants(data.id, roster, {
            hostUserId: user.id,
            hostName,
          });
          if (rosterError) console.warn('[CreateParty] roster seed failed:', rosterError);

          // Store stageId so Sing.tsx can link scores to this party
          sessionStorage.setItem('pendingPartyStageId', data.id);
          navigate(`/party/${code}/stage`);
          return;
        }
        if (error?.code !== '23505') {
          // Not a collision — real error, stop retrying
          console.error('[CreateParty] Failed:', error);
          toast({ title: 'Could not start party', description: 'Please try again', variant: 'destructive' });
          return;
        }
      }
      toast({ title: 'Could not start party', description: 'Please try again', variant: 'destructive' });
    } finally {
      setIsCreating(false);
    }
  }, [user, partyName, names, hostName, navigate, toast]);

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">

        <Link to="/" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mb-6">
          <ArrowLeft className="w-4 h-4" /> Back
        </Link>

        <div className="rounded-2xl border border-border bg-card p-6">

          {/* Icon + title */}
          <div className="flex flex-col items-center mb-6">
            <div className="w-14 h-14 rounded-2xl gradient-primary flex items-center justify-center mb-3">
              <Mic className="w-7 h-7 text-primary-foreground" />
            </div>
            <h1 className="text-xl font-semibold">Host a party</h1>
            <p className="text-sm text-muted-foreground text-center mt-1">
              {user
                ? 'This device is the karaoke mic. Everyone takes turns singing on it.'
                : 'Sign in to host. This device becomes the shared mic everyone sings on.'}
            </p>
          </div>

          {/* How it works */}
          <div className="bg-muted/50 rounded-xl p-3 mb-5 space-y-1.5">
            <p className="text-xs font-medium">How hosting works</p>
            {[
              'Add everyone\'s name so songs can be assigned to the right singer',
              'You get a 4-letter code to share — friends join on their own phones',
              'Each person picks their name, then queues songs for their turn',
              'When it\'s someone\'s turn, they take this device and sing',
              'Scores and the leaderboard update live for everyone to see',
            ].map(line => (
              <p key={line} className="text-xs text-muted-foreground">· {line}</p>
            ))}
          </div>

          {/* Form or sign-in prompt */}
          {user ? (
            <div className="space-y-4">

              {/* Party name */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1.5 block">Party name</label>
                <Input
                  placeholder="e.g. Parag's Birthday Bash"
                  value={partyName}
                  onChange={e => setPartyName(e.target.value)}
                  maxLength={60}
                  className="h-11"
                />
              </div>

              {/* Participant names */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1.5 flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5" />
                  Who's singing? <span className="font-normal">({names.length + 1} {names.length === 0 ? 'singer' : 'singers'})</span>
                </label>

                {/* Host chip — always first, cannot be removed */}
                <div className="flex flex-wrap gap-1.5 mb-2">
                  <span className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full text-xs font-medium ${colorFor(0).bg} ${colorFor(0).text}`}>
                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${colorFor(0).dot}`}>
                      {participantInitial(hostName)}
                    </span>
                    {hostName}
                    <span className="opacity-60">· you</span>
                  </span>

                  {names.map((n, i) => {
                    const c = colorFor(i + 1);
                    return (
                      <span key={n} className={`inline-flex items-center gap-1.5 pl-1 pr-1 py-1 rounded-full text-xs font-medium ${c.bg} ${c.text}`}>
                        <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[0.625rem] font-bold text-white ${c.dot}`}>
                          {participantInitial(n)}
                        </span>
                        {n}
                        <button
                          onClick={() => removeName(n)}
                          aria-label={`Remove ${n}`}
                          className="w-4 h-4 rounded-full flex items-center justify-center hover:bg-black/10 dark:hover:bg-white/10 transition-colors"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>

                <div className="flex gap-2">
                  <Input
                    ref={nameInputRef}
                    placeholder="Type a name and press Enter"
                    value={nameDraft}
                    onChange={e => setNameDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addName(); } }}
                    maxLength={40}
                    className="h-11"
                  />
                  <Button
                    onClick={addName}
                    disabled={!nameDraft.trim()}
                    size="icon"
                    variant="outline"
                    className="h-11 w-11 shrink-0"
                    aria-label="Add name"
                  >
                    <Plus className="w-4 h-4" />
                  </Button>
                </div>
                <p className="text-[0.6875rem] text-muted-foreground mt-1.5">
                  You can add or change names later from the party screen.
                </p>
              </div>

              <Button
                className="w-full gradient-primary text-primary-foreground h-11"
                onClick={handleCreate}
                disabled={isCreating || !partyName.trim()}
              >
                {isCreating && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                Start party
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-center text-muted-foreground bg-muted/50 rounded-xl p-3">
                You'll be brought right back here after signing in — your party setup won't be lost.
              </p>
              <Link
                to="/auth"
                state={{ from: '/party/host' }}
                onClick={() => sessionStorage.setItem('authRedirectTo', '/party/host')}
              >
                <Button className="w-full gradient-primary text-primary-foreground h-11">
                  Sign in to host
                </Button>
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
