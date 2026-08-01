-- ════════════════════════════════════════════════════════════════════
-- 018 — Divisions removed (product decision 2026-08-01).
--
-- No vest divisions, no treadmill recording path, no unbroken/partitioned
-- split. One way to Murph; sex / age-bracket / country remain as
-- demographic filters. Columns stay (additive-only convention) but become
-- inert: normalized here, never written by the app again.
--
--   • get_leaderboard: drop + recreate WITHOUT p_vest/p_partition params
--     and without vest/partition return columns (drop first — a changed
--     signature would otherwise create an overload).
--   • Normalize existing rows (vest → false, partition → 'partitioned',
--     treadmill run_source → 'none').
--   • app_config: min_total_seconds_novest → min_total_seconds (value
--     preserved); min_total_seconds_vest deleted.
-- Idempotent throughout.
-- ════════════════════════════════════════════════════════════════════

UPDATE murph_attempts SET
  division_vest = FALSE, vest_weight_lb = NULL, vest_standard = NULL,
  division_partition = 'partitioned'
WHERE division_vest OR vest_weight_lb IS NOT NULL
   OR vest_standard IS NOT NULL OR division_partition <> 'partitioned';

UPDATE murph_attempts SET run_source = 'none' WHERE run_source = 'treadmill';

INSERT INTO app_config (key, value)
SELECT 'min_total_seconds', value FROM app_config WHERE key = 'min_total_seconds_novest'
ON CONFLICT (key) DO NOTHING;
INSERT INTO app_config (key, value) VALUES ('min_total_seconds', '1680'::jsonb)
ON CONFLICT (key) DO NOTHING;   -- fallback if the old key was already gone
DELETE FROM app_config WHERE key IN ('min_total_seconds_vest', 'min_total_seconds_novest');

DROP FUNCTION IF EXISTS public.get_leaderboard(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INT, INT);

CREATE OR REPLACE FUNCTION public.get_leaderboard(
  p_board         TEXT DEFAULT 'all_time',   -- 'all_time' | 'rolling_30d' | 'event'
  p_event         TEXT DEFAULT NULL,         -- event slug when p_board='event'
  p_sex           TEXT DEFAULT NULL,         -- 'M' | 'F' | NULL (prefer-not excluded when set)
  p_bracket       TEXT DEFAULT NULL,         -- 'open'|'35-39'|… | NULL
  p_country       TEXT DEFAULT NULL,
  p_verified_only BOOLEAN DEFAULT FALSE,
  p_limit         INT DEFAULT 50,
  p_offset        INT DEFAULT 0
)
RETURNS TABLE (
  rank BIGINT,
  attempt_id UUID,
  user_id UUID,
  display_name TEXT,
  total_time_seconds NUMERIC,
  tier TEXT,
  sex TEXT,
  age_bracket TEXT,
  country TEXT,
  map_opt_in BOOLEAN,
  flags JSONB,
  effective_finish TIMESTAMPTZ,
  total_count BIGINT
)
LANGUAGE sql STABLE SECURITY INVOKER
AS $func$
  WITH scoped AS (
    SELECT
      a.id, a.user_id, a.display_name_snapshot, a.total_time_seconds, a.tier,
      a.sex, a.age_bracket, a.country, a.map_opt_in, a.flags,
      COALESCE(a.server_finished_at, a.finished_at, a.created_at) AS effective_finish
    FROM murph_attempts a
    LEFT JOIN events e ON e.id = a.event_id
    WHERE a.submitted_to_leaderboard = TRUE
      AND a.total_time_seconds IS NOT NULL
      AND a.tier IN ('honor','verified_pending','verified')
      AND (NOT p_verified_only OR a.tier = 'verified')
      AND (
        p_board = 'all_time'
        OR (p_board = 'rolling_30d'
            AND COALESCE(a.server_finished_at, a.finished_at, a.created_at) >= NOW() - INTERVAL '30 days')
        OR (p_board = 'event' AND e.slug = p_event)
      )
      AND (p_sex IS NULL OR a.sex = p_sex)
      AND (p_bracket IS NULL OR a.age_bracket = p_bracket)
      AND (p_country IS NULL OR a.country = p_country)
  ),
  best AS (
    SELECT DISTINCT ON (user_id) *
    FROM scoped
    ORDER BY user_id, total_time_seconds ASC, effective_finish ASC
  ),
  ranked AS (
    SELECT *,
      RANK() OVER (ORDER BY total_time_seconds ASC) AS rnk,
      COUNT(*) OVER () AS total_count
    FROM best
  )
  SELECT
    rnk, id, user_id, display_name_snapshot, total_time_seconds, tier,
    sex, age_bracket, country, map_opt_in, flags, effective_finish, total_count
  FROM ranked
  ORDER BY total_time_seconds ASC, effective_finish ASC
  LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$func$;
