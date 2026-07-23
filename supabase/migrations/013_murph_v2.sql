-- ════════════════════════════════════════════════════════════════════
-- 013 — Murph v2 schema (Spec §6.1, §6.2)
-- Additive migration. Never edits 001–012. Idempotent throughout
-- (IF NOT EXISTS / CREATE OR REPLACE / DROP…IF EXISTS + recreate /
-- guarded DO blocks) so it runs cleanly on a fresh project AND on the
-- existing one. 009 was inconsistent about this; this migration is not.
-- ════════════════════════════════════════════════════════════════════

-- NOTE: the RLS role helpers is_reviewer()/is_admin() are defined further
-- down, AFTER the `reviewers` table exists — SQL-language function bodies are
-- validated eagerly at CREATE time, so they cannot forward-reference it.

-- ── events (created first — murph_attempts.event_id references it) ────

CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,             -- 'founding-summer-2026','memorial-day-2027'
  name TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,        -- UTC window, padded to cover all local
  ends_at TIMESTAMPTZ NOT NULL           -- timezones of the intended local date(s)
);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;

-- ── murph_attempts: new columns (Spec §6.1) ──────────────────────────

ALTER TABLE murph_attempts
  ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'honor'
    CHECK (tier IN ('honor','verified_pending','verified','rejected')),
  ADD COLUMN IF NOT EXISTS division_vest BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS vest_weight_lb NUMERIC,
  ADD COLUMN IF NOT EXISTS division_partition TEXT NOT NULL DEFAULT 'partitioned'
    CHECK (division_partition IN ('partitioned','unbroken')),
  -- denormalized at submission; frozen thereafter (bracket integrity):
  ADD COLUMN IF NOT EXISTS sex TEXT CHECK (sex IN ('M','F')),         -- NULL = prefer-not
  ADD COLUMN IF NOT EXISTS vest_standard TEXT CHECK (vest_standard IN ('M','F')), -- E17
  ADD COLUMN IF NOT EXISTS age_bracket TEXT
    CHECK (age_bracket IN ('open','35-39','40-44','45-49','50-54','55+')),
  ADD COLUMN IF NOT EXISTS country TEXT,
  ADD COLUMN IF NOT EXISTS display_name_snapshot TEXT,
  -- rep accounting (claimed = athlete-final; ai = assistive; verified = reviewer-final):
  ADD COLUMN IF NOT EXISTS claimed_pullups INT,
  ADD COLUMN IF NOT EXISTS claimed_pushups INT,
  ADD COLUMN IF NOT EXISTS claimed_squats INT,
  ADD COLUMN IF NOT EXISTS ai_pullups INT,
  ADD COLUMN IF NOT EXISTS ai_pushups INT,
  ADD COLUMN IF NOT EXISTS ai_squats INT,
  ADD COLUMN IF NOT EXISTS verified_pullups INT,
  ADD COLUMN IF NOT EXISTS verified_pushups INT,
  ADD COLUMN IF NOT EXISTS verified_squats INT,
  ADD COLUMN IF NOT EXISTS run_source TEXT NOT NULL DEFAULT 'none'
    CHECK (run_source IN ('gps','treadmill','none')),
  ADD COLUMN IF NOT EXISTS transition1_seconds NUMERIC,
  ADD COLUMN IF NOT EXISTS transition2_seconds NUMERIC,
  ADD COLUMN IF NOT EXISTS server_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS server_finished_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS event_id UUID REFERENCES events(id),
  ADD COLUMN IF NOT EXISTS flags JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{code,severity,detail,at}]
  ADD COLUMN IF NOT EXISTS map_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS video_sha256 TEXT,        -- combined hash over per-part hashes
  ADD COLUMN IF NOT EXISTS hash_scheme TEXT,         -- e.g. 'chunked-sha256-v1'
  ADD COLUMN IF NOT EXISTS honor_capped BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;    -- set on verify/reject; blocks athlete edits

-- Lifecycle: widen 009's status domain; `tier` is the orthogonal trust level.
-- NOTE: the spec lists the re-ADD before the legacy UPDATE, but that order
-- fails when any 009-era 'verified' row exists (it would violate the new
-- domain at ADD time). Correct order: drop → normalize → re-add.
ALTER TABLE murph_attempts DROP CONSTRAINT IF EXISTS murph_attempts_status_check;

-- Legacy rows (009-era, self-tracked, never video-verified): normalize to honor.
UPDATE murph_attempts SET tier = 'honor', status = 'completed'
  WHERE status IN ('verified','completed');

-- Backfill denormalized display name for legacy board rows (user_profiles is
-- no longer public-readable, so the SECURITY INVOKER RPC relies on the snapshot).
UPDATE murph_attempts a
  SET display_name_snapshot = p.display_name
  FROM user_profiles p
  WHERE p.user_id = a.user_id AND a.display_name_snapshot IS NULL;

ALTER TABLE murph_attempts ADD CONSTRAINT murph_attempts_status_check
  CHECK (status IN ('in_progress','draft','upload_pending','submitted',
                    'in_review','needs_info','completed','abandoned'));

-- ── attempt_segments ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS attempt_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  exercise TEXT NOT NULL CHECK (exercise IN ('pullups','pushups','squats','rest')),
  seq INT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ,
  video_part INT NOT NULL DEFAULT 0,
  video_offset_start_ms INT, video_offset_end_ms INT,
  ai_reps INT DEFAULT 0, ai_norep_count INT DEFAULT 0,
  pose_quality NUMERIC,                  -- 0–1 mean keypoint coverage
  keypoints_path TEXT,                   -- storage path of JSONL, only if training consent
  UNIQUE (attempt_id, seq)
);
ALTER TABLE attempt_segments ENABLE ROW LEVEL SECURITY;

-- ── attempt_videos (PRIVATE bucket; never publicly selectable) ───────

CREATE TABLE IF NOT EXISTS attempt_videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  part_index INT NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,            -- bucket 'murph-videos' (PRIVATE)
  mime TEXT NOT NULL, bytes BIGINT, duration_seconds NUMERIC,
  sha256 TEXT, hash_scheme TEXT,
  settings JSONB,                        -- actual capture settings (res/fps/bitrate), E14
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','uploading','complete','failed','deleted')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (attempt_id, part_index)
);
ALTER TABLE attempt_videos ENABLE ROW LEVEL SECURITY;

-- ── gps_tracks (samples never publicly selectable) ───────────────────

CREATE TABLE IF NOT EXISTS gps_tracks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  leg INT NOT NULL CHECK (leg IN (1,2)),
  distance_m NUMERIC NOT NULL, duration_seconds NUMERIC NOT NULL,
  sample_count INT, rejected_count INT,
  samples JSONB,                         -- [[t_offset_ms,lat,lng,acc,spd],...]
  flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (attempt_id, leg)
);
ALTER TABLE gps_tracks ENABLE ROW LEVEL SECURITY;

-- ── reviews ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES auth.users(id),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),  -- queue lock; expires after 30 min
  decided_at TIMESTAMPTZ,
  decision TEXT CHECK (decision IN ('verified','rejected','needs_info')),
  adjusted JSONB,                        -- {verified_pullups:..., division_vest:...}
  watched JSONB,                         -- [{part,start_ms,end_ms}] spot-check evidence
  notes TEXT,
  is_appeal BOOLEAN NOT NULL DEFAULT FALSE
);
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;

-- ── reviewers ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS reviewers (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('judge','admin')),
  added_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE reviewers ENABLE ROW LEVEL SECURITY;

-- ── consents (append-only ledger; latest row wins) ───────────────────

CREATE TABLE IF NOT EXISTS consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tos','video_license','training_data')),
  version TEXT NOT NULL,
  granted BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE consents ENABLE ROW LEVEL SECURITY;

-- ── app_config (plausibility thresholds etc.; admin-editable) ────────

CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE app_config ENABLE ROW LEVEL SECURITY;

-- ── entry_reports ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS entry_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  reporter_id UUID REFERENCES auth.users(id),
  reason TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
  resolved_by UUID REFERENCES auth.users(id), resolution TEXT
);
ALTER TABLE entry_reports ENABLE ROW LEVEL SECURITY;

-- ── video_access_log (§7.4; admin-only; 1-year retention §12.4) ──────

CREATE TABLE IF NOT EXISTS video_access_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL, accessor_id UUID NOT NULL,
  video_part INT, created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE video_access_log ENABLE ROW LEVEL SECURITY;

-- ── user_profiles additions + RLS change (Spec §6.1) ─────────────────

ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS sex TEXT CHECK (sex IN ('M','F','prefer_not')),
  ADD COLUMN IF NOT EXISTS birthdate DATE,                       -- private
  ADD COLUMN IF NOT EXISTS country TEXT,
  ADD COLUMN IF NOT EXISTS units TEXT NOT NULL DEFAULT 'mi' CHECK (units IN ('mi','km')),
  ADD COLUMN IF NOT EXISTS birthdate_locked BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS integrity_strikes INT NOT NULL DEFAULT 0;  -- §8.5

-- ════════════════════════════════════════════════════════════════════
-- Indexes (Spec §6.1) — replace 009's stale partial index
-- ════════════════════════════════════════════════════════════════════
DROP INDEX IF EXISTS idx_murph_leaderboard;
CREATE INDEX IF NOT EXISTS idx_murph_board_v2 ON murph_attempts (tier, total_time_seconds)
  WHERE submitted_to_leaderboard = TRUE;
CREATE INDEX IF NOT EXISTS idx_segments_attempt ON attempt_segments (attempt_id, seq);
CREATE INDEX IF NOT EXISTS idx_videos_attempt ON attempt_videos (attempt_id, part_index);
CREATE INDEX IF NOT EXISTS idx_tracks_attempt ON gps_tracks (attempt_id, leg);
CREATE INDEX IF NOT EXISTS idx_reviews_queue ON reviews (attempt_id, claimed_at);
CREATE INDEX IF NOT EXISTS idx_attempts_event ON murph_attempts (event_id) WHERE event_id IS NOT NULL;

-- updated_at trigger for app_config (function defined in 001).
DROP TRIGGER IF EXISTS update_app_config_updated_at ON app_config;
CREATE TRIGGER update_app_config_updated_at
  BEFORE UPDATE ON app_config
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ════════════════════════════════════════════════════════════════════
-- Role helpers (RLS) — defined here, after `reviewers` exists.
-- SECURITY DEFINER so they bypass RLS on `reviewers` and never recurse
-- when used inside policies on that very table. search_path pinned.
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.is_reviewer()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $func$
  SELECT EXISTS (SELECT 1 FROM reviewers WHERE user_id = auth.uid());
$func$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $func$
  SELECT EXISTS (SELECT 1 FROM reviewers WHERE user_id = auth.uid() AND role = 'admin');
$func$;

-- ════════════════════════════════════════════════════════════════════
-- RLS policies (Spec §6.1). CREATE POLICY has no IF NOT EXISTS, so each
-- is DROP…IF EXISTS then CREATE for idempotency.
-- ════════════════════════════════════════════════════════════════════

-- events: public read, admin write
DROP POLICY IF EXISTS events_public_read ON events;
CREATE POLICY events_public_read ON events FOR SELECT USING (TRUE);
DROP POLICY IF EXISTS events_admin_write ON events;
CREATE POLICY events_admin_write ON events FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- murph_attempts: replace 009's public policy with the tier-aware one; add reviewer read.
DROP POLICY IF EXISTS "Anyone can view leaderboard entries" ON murph_attempts;
DROP POLICY IF EXISTS murph_public_read ON murph_attempts;
CREATE POLICY murph_public_read ON murph_attempts FOR SELECT
  USING (submitted_to_leaderboard = TRUE AND tier IN ('honor','verified_pending','verified'));
DROP POLICY IF EXISTS murph_reviewer_read ON murph_attempts;
CREATE POLICY murph_reviewer_read ON murph_attempts FOR SELECT USING (public.is_reviewer());
-- (009's "Users can manage their own attempts" owner-ALL policy is retained.)

-- Helper predicate: does the current user own the parent attempt?
-- Inlined per-table below (RLS can't call a parameterised helper cleanly).

-- attempt_segments
DROP POLICY IF EXISTS segments_owner ON attempt_segments;
CREATE POLICY segments_owner ON attempt_segments FOR ALL
  USING (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()));
DROP POLICY IF EXISTS segments_reviewer_read ON attempt_segments;
CREATE POLICY segments_reviewer_read ON attempt_segments FOR SELECT USING (public.is_reviewer());

-- attempt_videos (never public)
DROP POLICY IF EXISTS videos_owner ON attempt_videos;
CREATE POLICY videos_owner ON attempt_videos FOR ALL
  USING (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()));
DROP POLICY IF EXISTS videos_reviewer_read ON attempt_videos;
CREATE POLICY videos_reviewer_read ON attempt_videos FOR SELECT USING (public.is_reviewer());

-- gps_tracks (samples never public; map polyline served via get_attempt_map RPC)
DROP POLICY IF EXISTS tracks_owner ON gps_tracks;
CREATE POLICY tracks_owner ON gps_tracks FOR ALL
  USING (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()));
DROP POLICY IF EXISTS tracks_reviewer_read ON gps_tracks;
CREATE POLICY tracks_reviewer_read ON gps_tracks FOR SELECT USING (public.is_reviewer());

-- reviews: reviewers manage; attempt owner reads (watched-redaction view is a Task-2 polish)
DROP POLICY IF EXISTS reviews_reviewer ON reviews;
CREATE POLICY reviews_reviewer ON reviews FOR ALL USING (public.is_reviewer()) WITH CHECK (public.is_reviewer());
DROP POLICY IF EXISTS reviews_owner_read ON reviews;
CREATE POLICY reviews_owner_read ON reviews FOR SELECT
  USING (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()));

-- reviewers: self-read; admin manage
DROP POLICY IF EXISTS reviewers_self_read ON reviewers;
CREATE POLICY reviewers_self_read ON reviewers FOR SELECT USING (user_id = auth.uid());
DROP POLICY IF EXISTS reviewers_admin_manage ON reviewers;
CREATE POLICY reviewers_admin_manage ON reviewers FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- consents: owner-manage only (service role bypasses for finalize/export)
DROP POLICY IF EXISTS consents_owner ON consents;
CREATE POLICY consents_owner ON consents FOR ALL
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- app_config: public read, admin write
DROP POLICY IF EXISTS app_config_public_read ON app_config;
CREATE POLICY app_config_public_read ON app_config FOR SELECT USING (TRUE);
DROP POLICY IF EXISTS app_config_admin_write ON app_config;
CREATE POLICY app_config_admin_write ON app_config FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- entry_reports: reporter inserts/reads own; admin manage
DROP POLICY IF EXISTS entry_reports_insert ON entry_reports;
CREATE POLICY entry_reports_insert ON entry_reports FOR INSERT WITH CHECK (reporter_id = auth.uid());
DROP POLICY IF EXISTS entry_reports_owner_read ON entry_reports;
CREATE POLICY entry_reports_owner_read ON entry_reports FOR SELECT USING (reporter_id = auth.uid());
DROP POLICY IF EXISTS entry_reports_admin ON entry_reports;
CREATE POLICY entry_reports_admin ON entry_reports FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- video_access_log: admin-only (inserts via service-role edge function)
DROP POLICY IF EXISTS video_access_log_admin ON video_access_log;
CREATE POLICY video_access_log_admin ON video_access_log FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- user_profiles: drop public read; keep owner-manage (009); add reviewer read
DROP POLICY IF EXISTS "Profiles are publicly readable" ON user_profiles;
DROP POLICY IF EXISTS user_profiles_reviewer_read ON user_profiles;
CREATE POLICY user_profiles_reviewer_read ON user_profiles FOR SELECT USING (public.is_reviewer());

-- ════════════════════════════════════════════════════════════════════
-- get_leaderboard RPC (Spec §6.2) — best-per-user, RANK ties, filters,
-- pagination. SECURITY INVOKER: visibility comes from RLS alone.
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.get_leaderboard(
  p_board         TEXT DEFAULT 'all_time',   -- 'all_time' | 'rolling_30d' | 'event'
  p_event         TEXT DEFAULT NULL,         -- event slug when p_board='event'
  p_vest          TEXT DEFAULT NULL,         -- 'rx' | 'light' | 'none' | NULL(all)
  p_partition     TEXT DEFAULT NULL,         -- 'partitioned' | 'unbroken' | NULL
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
  division_vest BOOLEAN,
  vest_division TEXT,
  vest_weight_lb NUMERIC,
  division_partition TEXT,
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
      a.division_vest, a.vest_weight_lb, a.division_partition, a.sex,
      a.age_bracket, a.country, a.map_opt_in, a.flags,
      COALESCE(a.server_finished_at, a.finished_at, a.created_at) AS effective_finish,
      CASE
        WHEN NOT a.division_vest THEN 'none'
        WHEN COALESCE(a.vest_weight_lb, 0)
             >= CASE WHEN COALESCE(a.vest_standard, a.sex) = 'F' THEN 14 ELSE 20 END THEN 'rx'
        ELSE 'light'
      END AS vest_division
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
      AND (p_partition IS NULL OR a.division_partition = p_partition)
      AND (p_sex IS NULL OR a.sex = p_sex)
      AND (p_bracket IS NULL OR a.age_bracket = p_bracket)
      AND (p_country IS NULL OR a.country = p_country)
  ),
  filtered AS (
    SELECT * FROM scoped WHERE (p_vest IS NULL OR vest_division = p_vest)
  ),
  best AS (
    SELECT DISTINCT ON (user_id) *
    FROM filtered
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
    division_vest, vest_division, vest_weight_lb, division_partition, sex,
    age_bracket, country, map_opt_in, flags, effective_finish, total_count
  FROM ranked
  ORDER BY total_time_seconds ASC, effective_finish ASC
  LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$func$;

-- ════════════════════════════════════════════════════════════════════
-- get_attempt_map RPC — exposes a leg's polyline for the public attempt
-- page ONLY when the attempt is public AND map_opt_in; owner/reviewer
-- always. SECURITY DEFINER so it can read gps_tracks (no public policy on
-- the table — the "never publicly selectable" promise stays intact). §4.2/§8.3
-- ════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.get_attempt_map(p_attempt_id UUID, p_leg INT)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $func$
DECLARE
  v_samples JSONB;
  v_allowed BOOLEAN;
BEGIN
  SELECT
    (a.user_id = auth.uid())
    OR public.is_reviewer()
    OR (a.submitted_to_leaderboard = TRUE AND a.map_opt_in = TRUE
        AND a.tier IN ('honor','verified_pending','verified'))
  INTO v_allowed
  FROM murph_attempts a WHERE a.id = p_attempt_id;

  IF NOT COALESCE(v_allowed, FALSE) THEN
    RETURN NULL;
  END IF;

  SELECT t.samples INTO v_samples
  FROM gps_tracks t WHERE t.attempt_id = p_attempt_id AND t.leg = p_leg;
  RETURN v_samples;
END;
$func$;

-- ════════════════════════════════════════════════════════════════════
-- Seeds
-- ════════════════════════════════════════════════════════════════════

-- Plausibility / honor thresholds (Spec §6.3 defaults). Admin-tunable.
INSERT INTO app_config (key, value) VALUES
  ('min_total_seconds_vest',       '1920'::jsonb),                                  -- 32:00
  ('min_total_seconds_novest',     '1680'::jsonb),                                  -- 28:00
  ('min_leg_pace_s_per_mi',        '240'::jsonb),                                   -- 4:00/mi
  ('min_calisthenics_seconds',     '900'::jsonb),                                   -- 15:00
  ('max_rep_rate_per_min',         '{"pullups":35,"pushups":70,"squats":75}'::jsonb),
  ('max_claim_delta_pct',          '5'::jsonb),
  ('claim_delta_pose_quality_min', '0.6'::jsonb),
  ('max_rep_shortfall_pct',        '2'::jsonb),
  ('max_recording_gap_s',          '120'::jsonb),
  ('honor_min_seconds',            '900'::jsonb),                                   -- 15:00
  ('honor_max_seconds',            '21600'::jsonb),                                 -- 6:00:00
  ('honor_max_days_back',          '30'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Founding event: spans launch → Sept 30 2026. UTC window padded ±14 h to cover
-- every local timezone (UTC-12 … UTC+14) for the intended local date range.
INSERT INTO events (slug, name, starts_at, ends_at) VALUES
  ('founding-summer-2026', 'Founding Summer 2026',
   '2026-05-24T10:00:00Z',   -- May 25 local midnight in UTC+14, minus margin
   '2026-10-01T14:00:00Z')   -- Sep 30 local end in UTC-12, plus margin
ON CONFLICT (slug) DO NOTHING;
