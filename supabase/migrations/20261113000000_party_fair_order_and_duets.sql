-- =============================================================================
-- Fair turn rotation + duets
-- =============================================================================
-- Builds on 20261112000000_party_participant_roster.sql, which gave a party a
-- real roster. Two things that roster now makes possible:
--
-- 1. FAIR ORDER. The queue has always been pure insertion order, so whoever
--    queues fastest sings most and the people who came to listen-and-maybe-sing
--    get squeezed out. With a roster the app finally knows who everyone is, so
--    it can cycle turns. stages.fair_order is the host's toggle for it.
--
-- 2. DUETS. A song sung by two people. stage_queue.participant_id_2 is the
--    second singer. Deliberately a second column rather than a join table: a
--    duet is exactly two by definition, and a join table would cost a query on
--    every queue render to express a cardinality that never changes.
-- =============================================================================

-- ── Fair order ───────────────────────────────────────────────────────────────
-- Off by default: an existing party mid-session must not have its queue
-- silently reshuffled under the host when this ships.

ALTER TABLE public.stages
  ADD COLUMN IF NOT EXISTS fair_order boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.stages.fair_order IS
  'When true the host client rewrites stage_queue.position into round-robin '
  'order after every queue change, so all devices see the same fair order. '
  'Manual reordering is disabled in the UI while this is on.';

-- ── Duets ────────────────────────────────────────────────────────────────────
-- ON DELETE SET NULL, matching participant_id: removing someone from the roster
-- must not delete the songs they sang, it just unlinks them.

ALTER TABLE public.stage_queue
  ADD COLUMN IF NOT EXISTS participant_id_2 uuid
  REFERENCES public.stage_participants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS stage_queue_participant_id_2_idx
  ON public.stage_queue (participant_id_2)
  WHERE participant_id_2 IS NOT NULL;

-- A duet needs two DIFFERENT people, and a second singer without a first is
-- meaningless — the pair is set together or not at all.
ALTER TABLE public.stage_queue
  DROP CONSTRAINT IF EXISTS stage_queue_duet_distinct;
ALTER TABLE public.stage_queue
  ADD CONSTRAINT stage_queue_duet_distinct CHECK (
    participant_id_2 IS NULL
    OR (participant_id IS NOT NULL AND participant_id_2 <> participant_id)
  );

COMMENT ON COLUMN public.stage_queue.participant_id_2 IS
  'Second singer for a duet. assigned_to carries both names ("A & B") for the '
  'places that read a plain display string (Sing.tsx, PartyLeaderboard).';
