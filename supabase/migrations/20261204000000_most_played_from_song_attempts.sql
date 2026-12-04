-- Most Played is based on one persisted song_attempts row per click.
-- Keep historical attempts and add artwork for new click records.
ALTER TABLE public.song_attempts ADD COLUMN IF NOT EXISTS thumbnail_url text;
CREATE INDEX IF NOT EXISTS song_attempts_clicked_at_idx ON public.song_attempts (clicked_at DESC);
CREATE INDEX IF NOT EXISTS song_attempts_track_clicked_idx ON public.song_attempts (track_id, clicked_at DESC);

CREATE OR REPLACE FUNCTION public.most_played_tracks(row_limit integer DEFAULT 24)
RETURNS TABLE (track_id text, song_title text, song_artist text, thumbnail_url text, track_source text, track_language text, plays bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT a.track_id, max(a.title), max(a.artist), max(a.thumbnail_url), max(a.source), NULL::text, count(*)
  FROM public.song_attempts a
  WHERE a.track_id IS NOT NULL AND a.track_id <> ''
  GROUP BY a.track_id
  ORDER BY count(*) DESC, max(a.title) ASC
  LIMIT least(greatest(coalesce(row_limit, 24), 1), 100);
$$;
GRANT EXECUTE ON FUNCTION public.most_played_tracks(integer) TO anon, authenticated;
COMMENT ON FUNCTION public.most_played_tracks(integer) IS 'Most selected tracks, counted once per persisted song_attempts click row.';
