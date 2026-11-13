-- =============================================================================
-- Let joined devices add singers
-- =============================================================================
-- Two problems with the policies from 20261112000000.
--
-- 1. A joined phone could only ever insert a row it claimed for itself, so
--    there was no way to add a friend who was in the room but had not joined.
--    Only the host could grow the roster.
--
-- 2. A BUG in the same policy. "Participants can add themselves" requires
--    user_id = auth.uid(), but addParticipants() inserts non-host names with
--    user_id NULL and claims them in a second step. NULL = auth.uid() is NULL,
--    not true, so the insert was refused: the "Not on the list? Add your name"
--    box on the join screen could never have worked for anyone but the host.
--    The client now inserts that row already claimed (see partyParticipants.ts
--    `claimFor`), which satisfies the existing policy and removes the claim
--    round-trip — and with it the window where two people could race for the
--    same new name.
-- =============================================================================

-- ── Membership check ─────────────────────────────────────────────────────────
-- A policy ON stage_participants cannot itself SELECT stage_participants: the
-- policy would be evaluated again for that read, and Postgres aborts with
-- infinite recursion. SECURITY DEFINER runs the body as the function owner,
-- with RLS bypassed inside, which breaks the cycle.
--
-- search_path is pinned so the function cannot be redirected at a schema a
-- caller controls.

CREATE OR REPLACE FUNCTION public.is_party_participant(p_stage_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.stage_participants
    WHERE stage_id = p_stage_id
      AND user_id = auth.uid()
  );
$$;

COMMENT ON FUNCTION public.is_party_participant(uuid) IS
  'True when the calling user has claimed a name in this party. SECURITY '
  'DEFINER so RLS policies on stage_participants can call it without '
  'recursing into themselves.';

REVOKE ALL ON FUNCTION public.is_party_participant(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.is_party_participant(uuid) TO authenticated;

-- ── Participants may add other singers ───────────────────────────────────────
-- Gated on already being in the party, so this is not an open door into any
-- active stage for every signed-in account — you have to be at the party to
-- add someone to it. Added names are left unclaimed (user_id NULL) so the
-- person they are for can claim them from their own phone.

DROP POLICY IF EXISTS "Participants can add other singers" ON public.stage_participants;
CREATE POLICY "Participants can add other singers"
  ON public.stage_participants FOR INSERT
  TO authenticated
  WITH CHECK (
    is_host = false
    AND public.is_party_participant(stage_id)
    AND EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.is_active = true
    )
  );

-- Deleting stays host-only: someone who joined should not be able to remove
-- other people from the party.
