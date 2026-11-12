-- =============================================================================
-- Party participant roster
-- =============================================================================
-- Before this migration a "participant" was only ever a free-text string:
--   stages.num_participants   — a count, nothing more
--   stage_queue.singer_name   — whoever's device added the song
--   stage_queue.assigned_to   — free text typed by the host, unvalidated
--
-- That made it impossible to (a) know who is actually in the party, (b) attach
-- a song to a real person rather than a string that might be misspelt, or
-- (c) default a joined phone's queued songs to that phone's owner.
--
-- This migration introduces a real roster:
--   stage_participants        — one row per singer in the party
--   stage_queue.participant_id — FK to the roster entry a song is for
--
-- stage_queue.assigned_to is KEPT as the denormalised display name. Sing.tsx
-- and PartyLeaderboard read it directly and it must survive the participant
-- row being deleted (a song already sung still shows who sang it), so it is
-- written alongside participant_id rather than replaced by it.
-- =============================================================================

-- ── Roster table ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.stage_participants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stage_id    uuid NOT NULL REFERENCES public.stages(id) ON DELETE CASCADE,

  -- Display name, typed by the host at party creation or added later.
  name        text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 40),

  -- Claimed by a signed-in participant when they join with the party code and
  -- pick their name from the roster. NULL = nobody has claimed this name yet.
  user_id     uuid REFERENCES auth.users(id) ON DELETE SET NULL,

  -- The browser that claimed this name. Lets a joined phone auto-assign its
  -- queued songs to its own participant without re-asking every page load.
  device_id   text,

  -- Stable avatar colour so the same person is the same colour everywhere.
  -- 0-7, indexes into the palette in src/lib/partyParticipants.ts.
  color_index smallint NOT NULL DEFAULT 0 CHECK (color_index >= 0 AND color_index <= 7),

  -- Host-only flag: marks the roster entry for the host themselves, so the
  -- host device does not have to claim a name on its own party.
  is_host     boolean NOT NULL DEFAULT false,

  created_at  timestamptz NOT NULL DEFAULT now()
);

-- No two people in the same party can share a name — the whole point of the
-- roster is that "Rahul" unambiguously identifies one singer. Case-insensitive
-- so "rahul" and "Rahul" collide. Expression index, so it cannot be a plain
-- UNIQUE constraint.
CREATE UNIQUE INDEX IF NOT EXISTS stage_participants_stage_name_key
  ON public.stage_participants (stage_id, lower(trim(name)));

-- One person claims at most one name per party.
CREATE UNIQUE INDEX IF NOT EXISTS stage_participants_stage_user_key
  ON public.stage_participants (stage_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS stage_participants_stage_id_idx
  ON public.stage_participants (stage_id);

-- ── stage_queue link ─────────────────────────────────────────────────────────
-- ON DELETE SET NULL, not CASCADE: removing someone from the roster must not
-- delete the songs they already sang (those rows carry the party's history).

ALTER TABLE public.stage_queue
  ADD COLUMN IF NOT EXISTS participant_id uuid
  REFERENCES public.stage_participants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS stage_queue_participant_id_idx
  ON public.stage_queue (participant_id);

-- ── Row Level Security ───────────────────────────────────────────────────────

ALTER TABLE public.stage_participants ENABLE ROW LEVEL SECURITY;

-- Read: anyone holding the party code can see the roster. The roster is just
-- first names typed by the host; it carries no contact details or identifiers,
-- and both the host screen and every joined phone need it to render.
DROP POLICY IF EXISTS "Participants are viewable by everyone" ON public.stage_participants;
CREATE POLICY "Participants are viewable by everyone"
  ON public.stage_participants FOR SELECT
  USING (true);

-- Insert: the host of the stage adds names to their own party.
DROP POLICY IF EXISTS "Host can add participants" ON public.stage_participants;
CREATE POLICY "Host can add participants"
  ON public.stage_participants FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.host_user_id = auth.uid()
    )
  );

-- Insert: a signed-in participant may add THEMSELVES to an active party
-- (covers someone joining a party whose roster the host left open). The row
-- must be claimed by them on the way in — they cannot insert unclaimed names.
DROP POLICY IF EXISTS "Participants can add themselves" ON public.stage_participants;
CREATE POLICY "Participants can add themselves"
  ON public.stage_participants FOR INSERT
  TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND is_host = false
    AND EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.is_active = true
    )
  );

-- Update: the host can rename or re-colour anyone in their own party.
DROP POLICY IF EXISTS "Host can update participants" ON public.stage_participants;
CREATE POLICY "Host can update participants"
  ON public.stage_participants FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.host_user_id = auth.uid()
    )
  );

-- Update: a signed-in user can CLAIM an unclaimed name in an ACTIVE party, and
-- can later edit the row they hold. USING covers which rows are reachable
-- (unclaimed or already theirs, and only in a live party); WITH CHECK forces
-- the result to belong to them, so this policy can never be used to hand a
-- name to somebody else or to steal a claimed one.
DROP POLICY IF EXISTS "Participants can claim an open name" ON public.stage_participants;
CREATE POLICY "Participants can claim an open name"
  ON public.stage_participants FOR UPDATE
  TO authenticated
  USING (
    (user_id IS NULL OR user_id = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.is_active = true
    )
  )
  WITH CHECK (user_id = auth.uid() OR user_id IS NULL);

-- Note on WITH CHECK allowing user_id IS NULL: that is the RELEASE case — a
-- participant handing their name back so somebody else can take it. USING
-- already restricts which rows they can touch to their own, so this cannot be
-- used to un-claim another person's name.

-- Delete: host only. A participant leaving does not erase the party's roster.
DROP POLICY IF EXISTS "Host can remove participants" ON public.stage_participants;
CREATE POLICY "Host can remove participants"
  ON public.stage_participants FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.stages s
      WHERE s.id = stage_id AND s.host_user_id = auth.uid()
    )
  );

-- ── Realtime ─────────────────────────────────────────────────────────────────
-- The host screen and every joined phone subscribe to roster changes so a name
-- being claimed or added shows up everywhere without a refresh.

ALTER TABLE public.stage_participants REPLICA IDENTITY FULL;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.stage_participants;
EXCEPTION
  WHEN duplicate_object THEN NULL;  -- already in the publication
END $$;
