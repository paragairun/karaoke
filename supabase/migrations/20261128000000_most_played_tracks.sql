-- =============================================================================
-- most_played_tracks — the platform's most-sung songs, counted in Postgres
-- =============================================================================
-- The home page shows a feed of the songs people here actually sing. Grouping
-- and counting belongs in the database, not on a phone.
--
-- src/lib/mostPlayed.ts calls this and falls back to aggregating the most
-- recent 1000 score rows in JavaScript when it is absent, so the feature works
-- before this migration is applied and keeps working if it is ever dropped.
-- Applying it changes the answer from "most sung lately" to "most sung ever",
-- and moves the work off the client.
--
-- SECURITY DEFINER, deliberately
-- ------------------------------
-- Aggregate play counts are public information — they are what the feed shows
-- everyone. The scores table's row-level security governs who can read
-- individual scores, and that is a different question from how often a song
-- has been sung. Running as the definer lets the count include every row while
-- the function returns nothing that identifies a singer: no user_id, no
-- display_name, no city, no score.
--
-- search_path is pinned, because a SECURITY DEFINER function without one can
-- be hijacked by a caller-controlled search_path.
-- =============================================================================

-- Counting by track_id is the whole query, and scores grows with every song
-- sung. Without this it is a full scan on every home page load.
CREATE INDEX IF NOT EXISTS scores_track_id_idx ON public.scores (track_id);

CREATE OR REPLACE FUNCTION public.most_played_tracks(row_limit integer DEFAULT 24)
RETURNS TABLE (
  track_id        text,
  song_title      text,
  song_artist     text,
  thumbnail_url   text,
  track_source    text,
  track_language  text,
  plays           bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    s.track_id,
    -- The same track can be recorded with slightly different metadata
    -- depending on which catalogue the singer found it through, and with
    -- artwork on one play and without on another. max() picks a non-null
    -- value where one exists rather than letting a single sparse row decide
    -- how the card looks.
    max(s.song_title)                                          AS song_title,
    max(s.song_artist)                                         AS song_artist,
    max(s.thumbnail_url)                                       AS thumbnail_url,
    max(s.track_source)                                        AS track_source,
    max(s.track_language)                                      AS track_language,
    count(*)                                                   AS plays
  FROM public.scores s
  WHERE s.track_id IS NOT NULL
    AND s.track_id <> ''
  GROUP BY s.track_id
  -- Title as the tiebreak, so equal counts come back in a stable order and
  -- the feed does not reshuffle itself between loads.
  ORDER BY count(*) DESC, max(s.song_title) ASC
  -- A caller asking for a silly number should not be able to make this
  -- expensive; the feed shows 24.
  LIMIT least(greatest(coalesce(row_limit, 24), 1), 100);
$$;

-- The feed is public: signed-out visitors see it too, which is the point of
-- putting it on the landing page.
GRANT EXECUTE ON FUNCTION public.most_played_tracks(integer) TO anon, authenticated;

COMMENT ON FUNCTION public.most_played_tracks(integer) IS
  'Most-sung tracks with aggregate play counts for the home feed. Returns no '
  'singer-identifying columns; see src/lib/mostPlayed.ts for the client that '
  'calls it and for the fallback used when it is absent.';
