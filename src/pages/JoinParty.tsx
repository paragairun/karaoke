// =============================================================================
// JoinParty.tsx — Join Party flow
// =============================================================================
// CHANGELOG
// v1 — Original. setIsJoining(false) before navigation block.
// v2 — Clean rewrite. setIsJoining in finally block. Validation before DB call.
// v3 — Descriptions updated to reflect join device = song queue device model.
// v4 — CURRENT: sign-in is required to join.
//   CHANGED:
//   - The guest-name path is gone. Previously anyone could join by typing a
//     name, which meant scores could not be attributed to an account, the same
//     person appeared as a new singer every time they re-joined, and a name
//     typed twice with different spellings looked like two people. Joining now
//     requires an account; identity comes from the party roster instead.
//   - The typed code survives the sign-in round trip (sessionStorage), so a
//     signed-out user who types a code and signs in lands straight back here
//     with it still filled in.
//   - After the code is validated the participant goes to the queue screen,
//     where they pick their name from the host's roster.
// =============================================================================

import { useState, useCallback, useEffect } from "react";
import { useNavigate, Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeft, Users, Loader2, Lock } from "lucide-react";

// Survives the sign-in redirect so a typed code is not lost.
const PENDING_CODE_KEY = 'kp_pending_join_code';

export default function JoinParty() {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { toast } = useToast();
  const [searchParams] = useSearchParams();

  const [code, setCode] = useState('');
  const [isJoining, setIsJoining] = useState(false);

  // ── Restore a code typed before signing in, or one from a shared link ─────
  useEffect(() => {
    const fromUrl = searchParams.get('code');
    if (fromUrl) { setCode(fromUrl.toUpperCase().slice(0, 4)); return; }
    try {
      const pending = sessionStorage.getItem(PENDING_CODE_KEY);
      if (pending) { setCode(pending); sessionStorage.removeItem(PENDING_CODE_KEY); }
    } catch { /* private mode */ }
  }, [searchParams]);

  const handleJoin = useCallback(async () => {
    const trimCode = code.trim().toUpperCase();
    if (!trimCode || !user) return;

    setIsJoining(true);
    try {
      const { data, error } = await supabase
        .from('stages')
        .select('code, is_active')
        .eq('code', trimCode)
        .eq('is_active', true)
        .maybeSingle();

      if (error || !data) {
        toast({ title: 'Party not found', description: 'Check the code and try again', variant: 'destructive' });
        return;
      }

      // Identity is picked on the queue screen from the host's roster.
      navigate(`/party/${trimCode}/queue`);
    } finally {
      setIsJoining(false);
    }
  }, [code, user, navigate, toast]);

  // Stash the code so it survives the auth round trip.
  const handleSignInClick = useCallback(() => {
    const trimCode = code.trim().toUpperCase();
    try {
      if (trimCode) sessionStorage.setItem(PENDING_CODE_KEY, trimCode);
      sessionStorage.setItem('authRedirectTo', '/party/join');
    } catch { /* private mode */ }
  }, [code]);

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
              <Users className="w-7 h-7 text-primary-foreground" />
            </div>
            <h1 className="text-xl font-semibold">Join a party</h1>
            <p className="text-sm text-muted-foreground text-center mt-1">
              Use your phone to queue songs — take the host's device when it's your turn to sing
            </p>
          </div>

          {/* How it works */}
          <div className="bg-muted/50 rounded-xl p-3 mb-5 space-y-1.5">
            <p className="text-xs font-medium">How joining works</p>
            {[
              'Enter the 4-letter code your host shared with you',
              'Pick your name from the party list so songs land on your turn',
              'Browse and queue songs from your phone',
              'When it\'s your turn, walk up and take the host\'s device to sing',
              'Your score posts to the party leaderboard live',
            ].map(line => (
              <p key={line} className="text-xs text-muted-foreground">· {line}</p>
            ))}
          </div>

          {/* Code entry — always shown so the code is not lost on sign-in */}
          <div className="space-y-3">
            <Input
              placeholder="ABCD"
              value={code}
              onChange={e => setCode(e.target.value.toUpperCase())}
              maxLength={4}
              className="text-center text-2xl tracking-[0.3em] font-semibold h-14"
              onKeyDown={e => e.key === 'Enter' && user && handleJoin()}
              autoCapitalize="characters"
              autoCorrect="off"
            />

            {user ? (
              <Button
                className="w-full gradient-primary text-primary-foreground h-11"
                onClick={handleJoin}
                disabled={isJoining || !code.trim()}
              >
                {isJoining && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                Join party
              </Button>
            ) : (
              <>
                <div className="flex items-start gap-2 text-xs text-muted-foreground bg-muted/50 rounded-xl p-3">
                  <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <p>
                    Sign in to join — it keeps your scores on your account and on the
                    party leaderboard. Your code stays filled in.
                  </p>
                </div>
                <Link
                  to="/auth"
                  state={{ from: '/party/join' }}
                  onClick={handleSignInClick}
                >
                  <Button className="w-full gradient-primary text-primary-foreground h-11">
                    Sign in to join
                  </Button>
                </Link>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
