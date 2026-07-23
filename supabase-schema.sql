-- ════════════════════════════════════════════════════════════════════
-- Murph — FULL REFERENCE SCHEMA (post-migration 013)
--
-- GENERATED, not hand-maintained. This is a point-in-time reference of the
-- public schema after applying migrations 001 → 013 (plus the pre-migration
-- baseline tables workout_entries / user_preferences). It is NOT applied by
-- `supabase db reset` — migrations are the source of truth. Regenerate with:
--
--   scripts/validate-migrations.sh --dump
--
-- (spins up a throwaway Postgres, applies the baseline + all migrations, and
--  pg_dumps the public schema here). Replaces the old stale tracker-only file.
--
-- Auth objects (auth.users, auth.uid(), auth.role()) and the roles anon /
-- authenticated / service_role are provided by Supabase at runtime.
-- ════════════════════════════════════════════════════════════════════

--
--

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

--
-- Name: get_attempt_map(uuid, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_attempt_map(p_attempt_id uuid, p_leg integer) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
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
$$;

--
-- Name: get_garmin_credentials(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_garmin_credentials(p_user_id uuid, p_key text) RETURNS TABLE(garmin_email text, garmin_password text, garth_tokens jsonb, status text)
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
begin
  return query
  select
    gc.garmin_email,
    pgp_sym_decrypt(
      (gc.encrypted_tokens->>'password')::bytea,
      p_key
    ) as garmin_password,
    case
      when gc.encrypted_tokens->>'garth_tokens' is not null
      then gc.encrypted_tokens->'garth_tokens'
      else null
    end as garth_tokens,
    gc.status
  from garmin_connections gc
  where gc.user_id = p_user_id;
end;
$$;

--
-- Name: get_leaderboard(text, text, text, text, text, text, text, boolean, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_leaderboard(p_board text DEFAULT 'all_time'::text, p_event text DEFAULT NULL::text, p_vest text DEFAULT NULL::text, p_partition text DEFAULT NULL::text, p_sex text DEFAULT NULL::text, p_bracket text DEFAULT NULL::text, p_country text DEFAULT NULL::text, p_verified_only boolean DEFAULT false, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0) RETURNS TABLE(rank bigint, attempt_id uuid, user_id uuid, display_name text, total_time_seconds numeric, tier text, division_vest boolean, vest_division text, vest_weight_lb numeric, division_partition text, sex text, age_bracket text, country text, map_opt_in boolean, flags jsonb, effective_finish timestamp with time zone, total_count bigint)
    LANGUAGE sql STABLE
    AS $$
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
$$;

--
-- Name: is_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (SELECT 1 FROM reviewers WHERE user_id = auth.uid() AND role = 'admin');
$$;

--
-- Name: is_reviewer(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_reviewer() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (SELECT 1 FROM reviewers WHERE user_id = auth.uid());
$$;

--
-- Name: store_garmin_credentials(uuid, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.store_garmin_credentials(p_user_id uuid, p_email text, p_password text, p_key text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
begin
  insert into garmin_connections (user_id, garmin_email, encrypted_tokens, status)
  values (
    p_user_id,
    p_email,
    jsonb_build_object(
      'password', pgp_sym_encrypt(p_password, p_key),
      'garth_tokens', null
    ),
    'pending'
  )
  on conflict (user_id) do update set
    garmin_email = excluded.garmin_email,
    encrypted_tokens = excluded.encrypted_tokens,
    status = 'pending',
    error_message = null,
    updated_at = now();
end;
$$;

--
-- Name: update_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;

--
-- Name: activities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.activities (
    activity_id bigint NOT NULL,
    date date NOT NULL,
    activity_type text,
    name text,
    start_time timestamp with time zone,
    duration_seconds real,
    distance_meters real,
    calories integer,
    avg_heart_rate integer,
    max_heart_rate integer,
    avg_pace real,
    elevation_gain_meters real,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL,
    aerobic_training_effect real,
    anaerobic_training_effect real,
    training_effect_label text
);

--
-- Name: activity_metrics; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.activity_metrics (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    activity_id bigint NOT NULL,
    activity_type text,
    duration_seconds real,
    distance_meters real,
    heart_rate_samples jsonb,
    pace_samples jsonb,
    elevation_samples jsonb,
    cadence_samples jsonb,
    splits jsonb,
    workout_classification text,
    classification_details jsonb,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: app_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_config (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: attempt_segments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attempt_segments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    exercise text NOT NULL,
    seq integer NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    video_part integer DEFAULT 0 NOT NULL,
    video_offset_start_ms integer,
    video_offset_end_ms integer,
    ai_reps integer DEFAULT 0,
    ai_norep_count integer DEFAULT 0,
    pose_quality numeric,
    keypoints_path text,
    CONSTRAINT attempt_segments_exercise_check CHECK ((exercise = ANY (ARRAY['pullups'::text, 'pushups'::text, 'squats'::text, 'rest'::text])))
);

--
-- Name: attempt_videos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attempt_videos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    part_index integer DEFAULT 0 NOT NULL,
    storage_path text NOT NULL,
    mime text NOT NULL,
    bytes bigint,
    duration_seconds numeric,
    sha256 text,
    hash_scheme text,
    settings jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT attempt_videos_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'uploading'::text, 'complete'::text, 'failed'::text, 'deleted'::text])))
);

--
-- Name: body_composition; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.body_composition (
    date date NOT NULL,
    weight_kg real,
    bmi real,
    body_fat_pct real,
    muscle_mass_kg real,
    bone_mass_kg real,
    body_water_pct real,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: consents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    kind text NOT NULL,
    version text NOT NULL,
    granted boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT consents_kind_check CHECK ((kind = ANY (ARRAY['tos'::text, 'video_license'::text, 'training_data'::text])))
);

--
-- Name: daily_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.daily_summaries (
    date date NOT NULL,
    steps integer,
    floors_climbed integer,
    calories_total integer,
    calories_active integer,
    calories_bmr integer,
    distance_meters real,
    intensity_minutes integer,
    stress_avg integer,
    stress_max integer,
    stress_qualifier text,
    avg_heart_rate integer,
    max_heart_rate integer,
    resting_heart_rate integer,
    min_heart_rate integer,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: entry_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entry_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    reporter_id uuid,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    resolved_by uuid,
    resolution text
);

--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL
);

--
-- Name: garmin_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.garmin_connections (
    user_id uuid NOT NULL,
    garmin_email text NOT NULL,
    encrypted_tokens jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    last_sync_at timestamp with time zone,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT garmin_connections_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'sync_requested'::text, 'error'::text])))
);

--
-- Name: gps_tracks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gps_tracks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    leg integer NOT NULL,
    distance_m numeric NOT NULL,
    duration_seconds numeric NOT NULL,
    sample_count integer,
    rejected_count integer,
    samples jsonb,
    flags jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT gps_tracks_leg_check CHECK ((leg = ANY (ARRAY[1, 2])))
);

--
-- Name: heart_rate_intraday; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.heart_rate_intraday (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    date date NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    heart_rate integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: hrv_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hrv_summaries (
    date date NOT NULL,
    weekly_avg real,
    last_night real,
    last_night_avg real,
    last_night_5_min_high real,
    baseline_low real,
    baseline_balanced real,
    baseline_upper real,
    status text,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: murph_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.murph_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    total_time_seconds numeric,
    mile1_garmin_activity_id bigint,
    mile1_start_at timestamp with time zone,
    mile1_end_at timestamp with time zone,
    mile1_time_seconds numeric,
    mile1_distance_meters numeric,
    mile1_avg_pace text,
    mile1_avg_hr integer,
    mile2_garmin_activity_id bigint,
    mile2_start_at timestamp with time zone,
    mile2_end_at timestamp with time zone,
    mile2_time_seconds numeric,
    mile2_distance_meters numeric,
    mile2_avg_pace text,
    mile2_avg_hr integer,
    pullups_completed integer DEFAULT 0,
    pushups_completed integer DEFAULT 0,
    squats_completed integer DEFAULT 0,
    cv_session_data jsonb,
    status text DEFAULT 'in_progress'::text NOT NULL,
    submitted_to_leaderboard boolean DEFAULT false,
    mile1_completed_at timestamp with time zone,
    exercises_completed_at timestamp with time zone,
    mile2_started_at timestamp with time zone,
    notes text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    tier text DEFAULT 'honor'::text NOT NULL,
    division_vest boolean DEFAULT false NOT NULL,
    vest_weight_lb numeric,
    division_partition text DEFAULT 'partitioned'::text NOT NULL,
    sex text,
    vest_standard text,
    age_bracket text,
    country text,
    display_name_snapshot text,
    claimed_pullups integer,
    claimed_pushups integer,
    claimed_squats integer,
    ai_pullups integer,
    ai_pushups integer,
    ai_squats integer,
    verified_pullups integer,
    verified_pushups integer,
    verified_squats integer,
    run_source text DEFAULT 'none'::text NOT NULL,
    transition1_seconds numeric,
    transition2_seconds numeric,
    server_started_at timestamp with time zone,
    server_finished_at timestamp with time zone,
    event_id uuid,
    flags jsonb DEFAULT '[]'::jsonb NOT NULL,
    map_opt_in boolean DEFAULT false NOT NULL,
    video_sha256 text,
    hash_scheme text,
    honor_capped boolean DEFAULT false NOT NULL,
    locked_at timestamp with time zone,
    CONSTRAINT murph_attempts_age_bracket_check CHECK ((age_bracket = ANY (ARRAY['open'::text, '35-39'::text, '40-44'::text, '45-49'::text, '50-54'::text, '55+'::text]))),
    CONSTRAINT murph_attempts_division_partition_check CHECK ((division_partition = ANY (ARRAY['partitioned'::text, 'unbroken'::text]))),
    CONSTRAINT murph_attempts_run_source_check CHECK ((run_source = ANY (ARRAY['gps'::text, 'treadmill'::text, 'none'::text]))),
    CONSTRAINT murph_attempts_sex_check CHECK ((sex = ANY (ARRAY['M'::text, 'F'::text]))),
    CONSTRAINT murph_attempts_status_check CHECK ((status = ANY (ARRAY['in_progress'::text, 'draft'::text, 'upload_pending'::text, 'submitted'::text, 'in_review'::text, 'needs_info'::text, 'completed'::text, 'abandoned'::text]))),
    CONSTRAINT murph_attempts_tier_check CHECK ((tier = ANY (ARRAY['honor'::text, 'verified_pending'::text, 'verified'::text, 'rejected'::text]))),
    CONSTRAINT murph_attempts_vest_standard_check CHECK ((vest_standard = ANY (ARRAY['M'::text, 'F'::text])))
);

--
-- Name: plan_completions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plan_completions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    season_id uuid NOT NULL,
    workout_id uuid NOT NULL,
    activity_id bigint,
    match_date date NOT NULL,
    activity_date date,
    match_type text NOT NULL,
    match_confidence numeric(5,2),
    completion_score numeric(5,2),
    match_reason text,
    scoring_breakdown jsonb DEFAULT '{}'::jsonb,
    matched_at timestamp with time zone DEFAULT now() NOT NULL,
    overridden boolean DEFAULT false NOT NULL,
    override_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT plan_completions_completion_score_check CHECK (((completion_score >= (0)::numeric) AND (completion_score <= (100)::numeric))),
    CONSTRAINT plan_completions_match_confidence_check CHECK (((match_confidence >= (0)::numeric) AND (match_confidence <= (100)::numeric))),
    CONSTRAINT plan_completions_match_type_check CHECK ((match_type = ANY (ARRAY['exact'::text, 'fuzzy_date'::text, 'type_only'::text, 'substitute'::text, 'rest_day'::text, 'unmatched'::text])))
);

--
-- Name: respiration_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.respiration_daily (
    date date NOT NULL,
    avg_waking real,
    avg_sleeping real,
    highest real,
    lowest real,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: reviewers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reviewers (
    user_id uuid NOT NULL,
    role text NOT NULL,
    added_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT reviewers_role_check CHECK ((role = ANY (ARRAY['judge'::text, 'admin'::text])))
);

--
-- Name: reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    reviewer_id uuid NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    decision text,
    adjusted jsonb,
    watched jsonb,
    notes text,
    is_appeal boolean DEFAULT false NOT NULL,
    CONSTRAINT reviews_decision_check CHECK ((decision = ANY (ARRAY['verified'::text, 'rejected'::text, 'needs_info'::text])))
);

--
-- Name: season_adaptations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.season_adaptations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    season_id uuid NOT NULL,
    user_id uuid NOT NULL,
    affected_date date NOT NULL,
    trigger text NOT NULL,
    summary text NOT NULL,
    changes_json jsonb NOT NULL,
    proximity text NOT NULL,
    acknowledged boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    approval_status text DEFAULT 'auto_applied'::text,
    proposed_changes_json jsonb,
    readiness_snapshot jsonb,
    CONSTRAINT season_adaptations_approval_status_check CHECK ((approval_status = ANY (ARRAY['proposed'::text, 'approved'::text, 'rejected'::text, 'auto_applied'::text, 'partially_approved'::text]))),
    CONSTRAINT season_adaptations_proximity_check CHECK ((proximity = ANY (ARRAY['near_term'::text, 'future'::text])))
);

--
-- Name: season_workouts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.season_workouts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    season_id uuid NOT NULL,
    user_id uuid NOT NULL,
    date date NOT NULL,
    week_number integer NOT NULL,
    day_of_week integer NOT NULL,
    workout_type text NOT NULL,
    title text NOT NULL,
    intensity text NOT NULL,
    duration_minutes integer,
    prescription_json jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    is_adapted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    original_prescription_json jsonb,
    original_workout_type text,
    original_intensity text,
    CONSTRAINT season_workouts_day_of_week_check CHECK (((day_of_week >= 1) AND (day_of_week <= 7))),
    CONSTRAINT season_workouts_intensity_check CHECK ((intensity = ANY (ARRAY['high'::text, 'moderate'::text, 'low'::text, 'rest'::text]))),
    CONSTRAINT season_workouts_workout_type_check CHECK ((workout_type = ANY (ARRAY['strength'::text, 'cardio'::text, 'recovery'::text, 'mixed'::text, 'rest'::text])))
);

--
-- Name: sleep_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sleep_summaries (
    date date NOT NULL,
    sleep_start timestamp with time zone,
    sleep_end timestamp with time zone,
    total_sleep_seconds integer,
    deep_seconds integer,
    light_seconds integer,
    rem_seconds integer,
    awake_seconds integer,
    sleep_score integer,
    avg_spo2 real,
    avg_respiration real,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: spo2_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.spo2_daily (
    date date NOT NULL,
    avg_spo2 real,
    lowest_spo2 integer,
    latest_spo2 real,
    raw_json jsonb,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: stress_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stress_details (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    date date NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    stress_level integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: sync_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sync_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    data_type text NOT NULL,
    sync_date date NOT NULL,
    status text NOT NULL,
    error_message text,
    records_synced integer,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid NOT NULL
);

--
-- Name: training_goals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_goals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    season_id uuid,
    category text NOT NULL,
    title text NOT NULL,
    description text,
    metric text,
    target_value numeric,
    baseline_value numeric,
    current_value numeric,
    unit text,
    target_date date,
    status text DEFAULT 'active'::text NOT NULL,
    achieved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT training_goals_category_check CHECK ((category = ANY (ARRAY['strength'::text, 'endurance'::text, 'body_composition'::text, 'skill'::text, 'custom'::text]))),
    CONSTRAINT training_goals_status_check CHECK ((status = ANY (ARRAY['active'::text, 'achieved'::text, 'abandoned'::text, 'deferred'::text])))
);

--
-- Name: training_recommendations_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_recommendations_cache (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    view text NOT NULL,
    data_hash text NOT NULL,
    response_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT training_recommendations_cache_view_check CHECK ((view = ANY (ARRAY['today'::text, 'week'::text, 'plan'::text])))
);

--
-- Name: training_seasons; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_seasons (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    season_number integer NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    duration_weeks integer DEFAULT 8 NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    plan_json jsonb NOT NULL,
    preferences_snapshot jsonb DEFAULT '{}'::jsonb,
    previous_season_id uuid,
    previous_season_summary jsonb,
    completion_summary jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    training_type text,
    skill_level text,
    avoided_exercises jsonb DEFAULT '[]'::jsonb,
    preferred_activities jsonb DEFAULT '[]'::jsonb,
    plan_duration_weeks integer,
    plan_config jsonb DEFAULT '{}'::jsonb,
    weight_unit text DEFAULT 'lbs'::text NOT NULL,
    CONSTRAINT training_seasons_status_check CHECK ((status = ANY (ARRAY['active'::text, 'completed'::text, 'abandoned'::text]))),
    CONSTRAINT training_seasons_weight_unit_check CHECK ((weight_unit = ANY (ARRAY['lbs'::text, 'kg'::text])))
);

--
-- Name: user_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_preferences (
    user_id uuid NOT NULL,
    exercise_mode text DEFAULT 'auto'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    training_preferences jsonb DEFAULT '{}'::jsonb
);

--
-- Name: user_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_profiles (
    user_id uuid NOT NULL,
    display_name text NOT NULL,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    member_since date,
    preferred_weight_unit text DEFAULT 'lbs'::text,
    preferred_distance_unit text DEFAULT 'mi'::text,
    sex text,
    birthdate date,
    country text,
    units text DEFAULT 'mi'::text NOT NULL,
    birthdate_locked boolean DEFAULT false NOT NULL,
    integrity_strikes integer DEFAULT 0 NOT NULL,
    CONSTRAINT user_profiles_preferred_distance_unit_check CHECK ((preferred_distance_unit = ANY (ARRAY['mi'::text, 'km'::text]))),
    CONSTRAINT user_profiles_preferred_weight_unit_check CHECK ((preferred_weight_unit = ANY (ARRAY['lbs'::text, 'kg'::text]))),
    CONSTRAINT user_profiles_sex_check CHECK ((sex = ANY (ARRAY['M'::text, 'F'::text, 'prefer_not'::text]))),
    CONSTRAINT user_profiles_units_check CHECK ((units = ANY (ARRAY['mi'::text, 'km'::text])))
);

--
-- Name: video_access_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_access_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id uuid NOT NULL,
    accessor_id uuid NOT NULL,
    video_part integer,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: workout_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workout_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid DEFAULT auth.uid() NOT NULL,
    exercise text NOT NULL,
    reps integer NOT NULL,
    performed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workout_entries_reps_check CHECK ((reps > 0))
);

--
-- Name: workout_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workout_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workout_id uuid NOT NULL,
    user_id uuid NOT NULL,
    date date NOT NULL,
    status text NOT NULL,
    source text NOT NULL,
    actual_json jsonb NOT NULL,
    garmin_activity_id text,
    adherence_score numeric(5,2),
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rpe smallint,
    CONSTRAINT workout_logs_adherence_score_check CHECK (((adherence_score >= (0)::numeric) AND (adherence_score <= (100)::numeric))),
    CONSTRAINT workout_logs_rpe_check CHECK (((rpe >= 1) AND (rpe <= 10))),
    CONSTRAINT workout_logs_source_check CHECK ((source = ANY (ARRAY['manual'::text, 'garmin_auto'::text, 'garmin_confirmed'::text]))),
    CONSTRAINT workout_logs_status_check CHECK ((status = ANY (ARRAY['completed'::text, 'partial'::text, 'skipped'::text, 'substituted'::text])))
);

--
-- Name: workout_modifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workout_modifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    season_id uuid NOT NULL,
    workout_date date NOT NULL,
    user_prompt text NOT NULL,
    original_workout jsonb NOT NULL,
    modified_workout jsonb NOT NULL,
    affected_dates jsonb DEFAULT '[]'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: activities activities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activities
    ADD CONSTRAINT activities_pkey PRIMARY KEY (user_id, activity_id);

--
-- Name: activity_metrics activity_metrics_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activity_metrics
    ADD CONSTRAINT activity_metrics_pkey PRIMARY KEY (id);

--
-- Name: app_config app_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_config
    ADD CONSTRAINT app_config_pkey PRIMARY KEY (key);

--
-- Name: attempt_segments attempt_segments_attempt_id_seq_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_segments
    ADD CONSTRAINT attempt_segments_attempt_id_seq_key UNIQUE (attempt_id, seq);

--
-- Name: attempt_segments attempt_segments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_segments
    ADD CONSTRAINT attempt_segments_pkey PRIMARY KEY (id);

--
-- Name: attempt_videos attempt_videos_attempt_id_part_index_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_videos
    ADD CONSTRAINT attempt_videos_attempt_id_part_index_key UNIQUE (attempt_id, part_index);

--
-- Name: attempt_videos attempt_videos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_videos
    ADD CONSTRAINT attempt_videos_pkey PRIMARY KEY (id);

--
-- Name: body_composition body_composition_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.body_composition
    ADD CONSTRAINT body_composition_pkey PRIMARY KEY (user_id, date);

--
-- Name: consents consents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consents
    ADD CONSTRAINT consents_pkey PRIMARY KEY (id);

--
-- Name: daily_summaries daily_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.daily_summaries
    ADD CONSTRAINT daily_summaries_pkey PRIMARY KEY (user_id, date);

--
-- Name: entry_reports entry_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entry_reports
    ADD CONSTRAINT entry_reports_pkey PRIMARY KEY (id);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);

--
-- Name: events events_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_slug_key UNIQUE (slug);

--
-- Name: garmin_connections garmin_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.garmin_connections
    ADD CONSTRAINT garmin_connections_pkey PRIMARY KEY (user_id);

--
-- Name: gps_tracks gps_tracks_attempt_id_leg_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gps_tracks
    ADD CONSTRAINT gps_tracks_attempt_id_leg_key UNIQUE (attempt_id, leg);

--
-- Name: gps_tracks gps_tracks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gps_tracks
    ADD CONSTRAINT gps_tracks_pkey PRIMARY KEY (id);

--
-- Name: heart_rate_intraday heart_rate_intraday_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heart_rate_intraday
    ADD CONSTRAINT heart_rate_intraday_pkey PRIMARY KEY (id);

--
-- Name: hrv_summaries hrv_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hrv_summaries
    ADD CONSTRAINT hrv_summaries_pkey PRIMARY KEY (user_id, date);

--
-- Name: murph_attempts murph_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.murph_attempts
    ADD CONSTRAINT murph_attempts_pkey PRIMARY KEY (id);

--
-- Name: plan_completions plan_completions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_completions
    ADD CONSTRAINT plan_completions_pkey PRIMARY KEY (id);

--
-- Name: plan_completions plan_completions_workout_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_completions
    ADD CONSTRAINT plan_completions_workout_id_key UNIQUE (workout_id);

--
-- Name: respiration_daily respiration_daily_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.respiration_daily
    ADD CONSTRAINT respiration_daily_pkey PRIMARY KEY (user_id, date);

--
-- Name: reviewers reviewers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_pkey PRIMARY KEY (user_id);

--
-- Name: reviews reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_pkey PRIMARY KEY (id);

--
-- Name: season_adaptations season_adaptations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_adaptations
    ADD CONSTRAINT season_adaptations_pkey PRIMARY KEY (id);

--
-- Name: season_workouts season_workouts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_workouts
    ADD CONSTRAINT season_workouts_pkey PRIMARY KEY (id);

--
-- Name: sleep_summaries sleep_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sleep_summaries
    ADD CONSTRAINT sleep_summaries_pkey PRIMARY KEY (user_id, date);

--
-- Name: spo2_daily spo2_daily_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spo2_daily
    ADD CONSTRAINT spo2_daily_pkey PRIMARY KEY (user_id, date);

--
-- Name: stress_details stress_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stress_details
    ADD CONSTRAINT stress_details_pkey PRIMARY KEY (id);

--
-- Name: sync_log sync_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_log
    ADD CONSTRAINT sync_log_pkey PRIMARY KEY (id);

--
-- Name: training_goals training_goals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_goals
    ADD CONSTRAINT training_goals_pkey PRIMARY KEY (id);

--
-- Name: training_recommendations_cache training_recommendations_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_recommendations_cache
    ADD CONSTRAINT training_recommendations_cache_pkey PRIMARY KEY (id);

--
-- Name: training_seasons training_seasons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_seasons
    ADD CONSTRAINT training_seasons_pkey PRIMARY KEY (id);

--
-- Name: activity_metrics uq_activity_metrics_user_activity; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activity_metrics
    ADD CONSTRAINT uq_activity_metrics_user_activity UNIQUE (user_id, activity_id);

--
-- Name: user_preferences user_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_preferences
    ADD CONSTRAINT user_preferences_pkey PRIMARY KEY (user_id);

--
-- Name: user_profiles user_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_profiles
    ADD CONSTRAINT user_profiles_pkey PRIMARY KEY (user_id);

--
-- Name: video_access_log video_access_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_access_log
    ADD CONSTRAINT video_access_log_pkey PRIMARY KEY (id);

--
-- Name: workout_entries workout_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_entries
    ADD CONSTRAINT workout_entries_pkey PRIMARY KEY (id);

--
-- Name: workout_logs workout_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_logs
    ADD CONSTRAINT workout_logs_pkey PRIMARY KEY (id);

--
-- Name: workout_logs workout_logs_workout_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_logs
    ADD CONSTRAINT workout_logs_workout_id_key UNIQUE (workout_id);

--
-- Name: workout_modifications workout_modifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_modifications
    ADD CONSTRAINT workout_modifications_pkey PRIMARY KEY (id);

--
-- Name: idx_activities_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activities_user_date ON public.activities USING btree (user_id, date);

--
-- Name: idx_activities_user_start_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activities_user_start_time ON public.activities USING btree (user_id, start_time);

--
-- Name: idx_activity_metrics_activity_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activity_metrics_activity_id ON public.activity_metrics USING btree (activity_id);

--
-- Name: idx_activity_metrics_user_activity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_activity_metrics_user_activity ON public.activity_metrics USING btree (user_id, activity_id);

--
-- Name: idx_adaptations_user_unacked; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_adaptations_user_unacked ON public.season_adaptations USING btree (user_id, season_id, acknowledged) WHERE (acknowledged = false);

--
-- Name: idx_attempts_event; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_attempts_event ON public.murph_attempts USING btree (event_id) WHERE (event_id IS NOT NULL);

--
-- Name: idx_body_composition_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_body_composition_user_date ON public.body_composition USING btree (user_id, date);

--
-- Name: idx_daily_summaries_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_daily_summaries_user_date ON public.daily_summaries USING btree (user_id, date);

--
-- Name: idx_hr_intraday_user_date_ts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_hr_intraday_user_date_ts ON public.heart_rate_intraday USING btree (user_id, date, "timestamp");

--
-- Name: idx_hrv_summaries_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_hrv_summaries_user_date ON public.hrv_summaries USING btree (user_id, date);

--
-- Name: idx_murph_board_v2; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_murph_board_v2 ON public.murph_attempts USING btree (tier, total_time_seconds) WHERE (submitted_to_leaderboard = true);

--
-- Name: idx_murph_user_attempts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_murph_user_attempts ON public.murph_attempts USING btree (user_id, created_at DESC);

--
-- Name: idx_one_active_season; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_one_active_season ON public.training_seasons USING btree (user_id) WHERE (status = 'active'::text);

--
-- Name: idx_plan_completions_activity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_plan_completions_activity ON public.plan_completions USING btree (user_id, activity_id) WHERE (activity_id IS NOT NULL);

--
-- Name: idx_plan_completions_user_season; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_plan_completions_user_season ON public.plan_completions USING btree (user_id, season_id, match_date);

--
-- Name: idx_respiration_daily_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_respiration_daily_user_date ON public.respiration_daily USING btree (user_id, date);

--
-- Name: idx_reviews_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_reviews_queue ON public.reviews USING btree (attempt_id, claimed_at);

--
-- Name: idx_season_workout_date; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_season_workout_date ON public.season_workouts USING btree (season_id, date);

--
-- Name: idx_season_workouts_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_season_workouts_user_date ON public.season_workouts USING btree (user_id, date);

--
-- Name: idx_seasons_user_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_seasons_user_status ON public.training_seasons USING btree (user_id, status);

--
-- Name: idx_segments_attempt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_segments_attempt ON public.attempt_segments USING btree (attempt_id, seq);

--
-- Name: idx_sleep_summaries_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sleep_summaries_user_date ON public.sleep_summaries USING btree (user_id, date);

--
-- Name: idx_spo2_daily_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spo2_daily_user_date ON public.spo2_daily USING btree (user_id, date);

--
-- Name: idx_stress_details_user_date_ts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stress_details_user_date_ts ON public.stress_details USING btree (user_id, date, "timestamp");

--
-- Name: idx_sync_log_user_data_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sync_log_user_data_type ON public.sync_log USING btree (user_id, data_type, sync_date);

--
-- Name: idx_tracks_attempt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracks_attempt ON public.gps_tracks USING btree (attempt_id, leg);

--
-- Name: idx_training_cache_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_cache_lookup ON public.training_recommendations_cache USING btree (user_id, view, data_hash, created_at DESC);

--
-- Name: idx_training_goals_season; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_goals_season ON public.training_goals USING btree (season_id) WHERE (season_id IS NOT NULL);

--
-- Name: idx_training_goals_user_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_goals_user_status ON public.training_goals USING btree (user_id, status);

--
-- Name: idx_videos_attempt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_videos_attempt ON public.attempt_videos USING btree (attempt_id, part_index);

--
-- Name: idx_workout_logs_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workout_logs_user_date ON public.workout_logs USING btree (user_id, date);

--
-- Name: idx_workout_mods_user_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workout_mods_user_date ON public.workout_modifications USING btree (user_id, workout_date);

--
-- Name: activities trg_activities_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_activities_updated_at BEFORE UPDATE ON public.activities FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: activity_metrics trg_activity_metrics_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_activity_metrics_updated_at BEFORE UPDATE ON public.activity_metrics FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: body_composition trg_body_composition_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_body_composition_updated_at BEFORE UPDATE ON public.body_composition FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: daily_summaries trg_daily_summaries_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_daily_summaries_updated_at BEFORE UPDATE ON public.daily_summaries FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: garmin_connections trg_garmin_connections_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_garmin_connections_updated_at BEFORE UPDATE ON public.garmin_connections FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: heart_rate_intraday trg_hr_intraday_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_hr_intraday_updated_at BEFORE UPDATE ON public.heart_rate_intraday FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: hrv_summaries trg_hrv_summaries_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_hrv_summaries_updated_at BEFORE UPDATE ON public.hrv_summaries FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: respiration_daily trg_respiration_daily_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_respiration_daily_updated_at BEFORE UPDATE ON public.respiration_daily FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: sleep_summaries trg_sleep_summaries_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sleep_summaries_updated_at BEFORE UPDATE ON public.sleep_summaries FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: spo2_daily trg_spo2_daily_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_spo2_daily_updated_at BEFORE UPDATE ON public.spo2_daily FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: stress_details trg_stress_details_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_stress_details_updated_at BEFORE UPDATE ON public.stress_details FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: sync_log trg_sync_log_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_log_updated_at BEFORE UPDATE ON public.sync_log FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: app_config update_app_config_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_app_config_updated_at BEFORE UPDATE ON public.app_config FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: murph_attempts update_murph_attempts_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_murph_attempts_updated_at BEFORE UPDATE ON public.murph_attempts FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: user_profiles update_user_profiles_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_user_profiles_updated_at BEFORE UPDATE ON public.user_profiles FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: activities activities_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.activities
    ADD CONSTRAINT activities_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: attempt_segments attempt_segments_attempt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_segments
    ADD CONSTRAINT attempt_segments_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.murph_attempts(id) ON DELETE CASCADE;

--
-- Name: attempt_videos attempt_videos_attempt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attempt_videos
    ADD CONSTRAINT attempt_videos_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.murph_attempts(id) ON DELETE CASCADE;

--
-- Name: body_composition body_composition_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.body_composition
    ADD CONSTRAINT body_composition_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: consents consents_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consents
    ADD CONSTRAINT consents_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: daily_summaries daily_summaries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.daily_summaries
    ADD CONSTRAINT daily_summaries_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: entry_reports entry_reports_attempt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entry_reports
    ADD CONSTRAINT entry_reports_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.murph_attempts(id) ON DELETE CASCADE;

--
-- Name: entry_reports entry_reports_reporter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entry_reports
    ADD CONSTRAINT entry_reports_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES auth.users(id);

--
-- Name: entry_reports entry_reports_resolved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entry_reports
    ADD CONSTRAINT entry_reports_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES auth.users(id);

--
-- Name: garmin_connections garmin_connections_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.garmin_connections
    ADD CONSTRAINT garmin_connections_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: gps_tracks gps_tracks_attempt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gps_tracks
    ADD CONSTRAINT gps_tracks_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.murph_attempts(id) ON DELETE CASCADE;

--
-- Name: heart_rate_intraday heart_rate_intraday_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heart_rate_intraday
    ADD CONSTRAINT heart_rate_intraday_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: hrv_summaries hrv_summaries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hrv_summaries
    ADD CONSTRAINT hrv_summaries_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: murph_attempts murph_attempts_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.murph_attempts
    ADD CONSTRAINT murph_attempts_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);

--
-- Name: murph_attempts murph_attempts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.murph_attempts
    ADD CONSTRAINT murph_attempts_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: plan_completions plan_completions_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_completions
    ADD CONSTRAINT plan_completions_season_id_fkey FOREIGN KEY (season_id) REFERENCES public.training_seasons(id) ON DELETE CASCADE;

--
-- Name: plan_completions plan_completions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_completions
    ADD CONSTRAINT plan_completions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: plan_completions plan_completions_workout_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_completions
    ADD CONSTRAINT plan_completions_workout_id_fkey FOREIGN KEY (workout_id) REFERENCES public.season_workouts(id) ON DELETE CASCADE;

--
-- Name: respiration_daily respiration_daily_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.respiration_daily
    ADD CONSTRAINT respiration_daily_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: reviewers reviewers_added_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_added_by_fkey FOREIGN KEY (added_by) REFERENCES auth.users(id);

--
-- Name: reviewers reviewers_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: reviews reviews_attempt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.murph_attempts(id) ON DELETE CASCADE;

--
-- Name: reviews reviews_reviewer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES auth.users(id);

--
-- Name: season_adaptations season_adaptations_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_adaptations
    ADD CONSTRAINT season_adaptations_season_id_fkey FOREIGN KEY (season_id) REFERENCES public.training_seasons(id) ON DELETE CASCADE;

--
-- Name: season_adaptations season_adaptations_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_adaptations
    ADD CONSTRAINT season_adaptations_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: season_workouts season_workouts_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_workouts
    ADD CONSTRAINT season_workouts_season_id_fkey FOREIGN KEY (season_id) REFERENCES public.training_seasons(id) ON DELETE CASCADE;

--
-- Name: season_workouts season_workouts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_workouts
    ADD CONSTRAINT season_workouts_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: sleep_summaries sleep_summaries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sleep_summaries
    ADD CONSTRAINT sleep_summaries_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: spo2_daily spo2_daily_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spo2_daily
    ADD CONSTRAINT spo2_daily_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: stress_details stress_details_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stress_details
    ADD CONSTRAINT stress_details_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: sync_log sync_log_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_log
    ADD CONSTRAINT sync_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);

--
-- Name: training_goals training_goals_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_goals
    ADD CONSTRAINT training_goals_season_id_fkey FOREIGN KEY (season_id) REFERENCES public.training_seasons(id) ON DELETE CASCADE;

--
-- Name: training_goals training_goals_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_goals
    ADD CONSTRAINT training_goals_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: training_recommendations_cache training_recommendations_cache_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_recommendations_cache
    ADD CONSTRAINT training_recommendations_cache_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: training_seasons training_seasons_previous_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_seasons
    ADD CONSTRAINT training_seasons_previous_season_id_fkey FOREIGN KEY (previous_season_id) REFERENCES public.training_seasons(id);

--
-- Name: training_seasons training_seasons_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_seasons
    ADD CONSTRAINT training_seasons_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: user_preferences user_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_preferences
    ADD CONSTRAINT user_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: user_profiles user_profiles_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_profiles
    ADD CONSTRAINT user_profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: workout_entries workout_entries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_entries
    ADD CONSTRAINT workout_entries_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: workout_logs workout_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_logs
    ADD CONSTRAINT workout_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: workout_logs workout_logs_workout_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_logs
    ADD CONSTRAINT workout_logs_workout_id_fkey FOREIGN KEY (workout_id) REFERENCES public.season_workouts(id) ON DELETE CASCADE;

--
-- Name: workout_modifications workout_modifications_season_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_modifications
    ADD CONSTRAINT workout_modifications_season_id_fkey FOREIGN KEY (season_id) REFERENCES public.training_seasons(id) ON DELETE CASCADE;

--
-- Name: workout_modifications workout_modifications_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workout_modifications
    ADD CONSTRAINT workout_modifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: activity_metrics Service role bypass; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role bypass" ON public.activity_metrics USING (true) WITH CHECK (true);

--
-- Name: activities Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.activities USING ((auth.role() = 'service_role'::text));

--
-- Name: body_composition Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.body_composition USING ((auth.role() = 'service_role'::text));

--
-- Name: daily_summaries Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.daily_summaries USING ((auth.role() = 'service_role'::text));

--
-- Name: garmin_connections Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.garmin_connections USING ((auth.role() = 'service_role'::text));

--
-- Name: heart_rate_intraday Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.heart_rate_intraday USING ((auth.role() = 'service_role'::text));

--
-- Name: hrv_summaries Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.hrv_summaries USING ((auth.role() = 'service_role'::text));

--
-- Name: respiration_daily Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.respiration_daily USING ((auth.role() = 'service_role'::text));

--
-- Name: sleep_summaries Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.sleep_summaries USING ((auth.role() = 'service_role'::text));

--
-- Name: spo2_daily Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.spo2_daily USING ((auth.role() = 'service_role'::text));

--
-- Name: stress_details Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.stress_details USING ((auth.role() = 'service_role'::text));

--
-- Name: sync_log Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON public.sync_log USING ((auth.role() = 'service_role'::text));

--
-- Name: season_adaptations Service role manages adaptations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages adaptations" ON public.season_adaptations USING (true) WITH CHECK (true);

--
-- Name: training_recommendations_cache Service role manages cache; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages cache" ON public.training_recommendations_cache USING (true) WITH CHECK (true);

--
-- Name: plan_completions Service role manages completions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages completions" ON public.plan_completions TO service_role USING (true) WITH CHECK (true);

--
-- Name: training_goals Service role manages goals; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages goals" ON public.training_goals TO service_role USING (true) WITH CHECK (true);

--
-- Name: workout_logs Service role manages logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages logs" ON public.workout_logs USING (true) WITH CHECK (true);

--
-- Name: workout_modifications Service role manages modifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages modifications" ON public.workout_modifications USING (true) WITH CHECK (true);

--
-- Name: training_seasons Service role manages seasons; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages seasons" ON public.training_seasons USING (true) WITH CHECK (true);

--
-- Name: season_workouts Service role manages workouts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages workouts" ON public.season_workouts USING (true) WITH CHECK (true);

--
-- Name: season_adaptations Users ack own adaptations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users ack own adaptations" ON public.season_adaptations FOR UPDATE USING ((auth.uid() = user_id));

--
-- Name: murph_attempts Users can manage their own attempts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can manage their own attempts" ON public.murph_attempts USING ((auth.uid() = user_id));

--
-- Name: user_profiles Users can manage their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can manage their own profile" ON public.user_profiles USING ((auth.uid() = user_id));

--
-- Name: activity_metrics Users can read own activity metrics; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can read own activity metrics" ON public.activity_metrics FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: garmin_connections Users delete own connection; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users delete own connection" ON public.garmin_connections FOR DELETE USING ((auth.uid() = user_id));

--
-- Name: garmin_connections Users insert own connection; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users insert own connection" ON public.garmin_connections FOR INSERT WITH CHECK ((auth.uid() = user_id));

--
-- Name: training_goals Users insert own goals; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users insert own goals" ON public.training_goals FOR INSERT WITH CHECK ((auth.uid() = user_id));

--
-- Name: workout_logs Users insert own logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users insert own logs" ON public.workout_logs FOR INSERT WITH CHECK ((auth.uid() = user_id));

--
-- Name: season_adaptations Users read own adaptations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own adaptations" ON public.season_adaptations FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: training_recommendations_cache Users read own cache; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own cache" ON public.training_recommendations_cache FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: plan_completions Users read own completions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own completions" ON public.plan_completions FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: garmin_connections Users read own connection; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own connection" ON public.garmin_connections FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: activities Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.activities FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: body_composition Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.body_composition FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: daily_summaries Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.daily_summaries FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: heart_rate_intraday Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.heart_rate_intraday FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: hrv_summaries Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.hrv_summaries FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: respiration_daily Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.respiration_daily FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: sleep_summaries Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.sleep_summaries FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: spo2_daily Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.spo2_daily FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: stress_details Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.stress_details FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: sync_log Users read own data; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own data" ON public.sync_log FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: training_goals Users read own goals; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own goals" ON public.training_goals FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: workout_logs Users read own logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own logs" ON public.workout_logs FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: workout_modifications Users read own modifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own modifications" ON public.workout_modifications FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: training_seasons Users read own seasons; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own seasons" ON public.training_seasons FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: season_workouts Users read own workouts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users read own workouts" ON public.season_workouts FOR SELECT USING ((auth.uid() = user_id));

--
-- Name: garmin_connections Users update own connection; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users update own connection" ON public.garmin_connections FOR UPDATE USING ((auth.uid() = user_id));

--
-- Name: training_goals Users update own goals; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users update own goals" ON public.training_goals FOR UPDATE USING ((auth.uid() = user_id));

--
-- Name: workout_logs Users update own logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users update own logs" ON public.workout_logs FOR UPDATE USING ((auth.uid() = user_id));

--
-- Name: activities; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.activities ENABLE ROW LEVEL SECURITY;

--
-- Name: activity_metrics; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.activity_metrics ENABLE ROW LEVEL SECURITY;

--
-- Name: app_config; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;

--
-- Name: app_config app_config_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY app_config_admin_write ON public.app_config USING (public.is_admin()) WITH CHECK (public.is_admin());

--
-- Name: app_config app_config_public_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY app_config_public_read ON public.app_config FOR SELECT USING (true);

--
-- Name: attempt_segments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.attempt_segments ENABLE ROW LEVEL SECURITY;

--
-- Name: attempt_videos; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.attempt_videos ENABLE ROW LEVEL SECURITY;

--
-- Name: body_composition; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.body_composition ENABLE ROW LEVEL SECURITY;

--
-- Name: consents; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consents ENABLE ROW LEVEL SECURITY;

--
-- Name: consents consents_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consents_owner ON public.consents USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));

--
-- Name: daily_summaries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.daily_summaries ENABLE ROW LEVEL SECURITY;

--
-- Name: entry_reports; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.entry_reports ENABLE ROW LEVEL SECURITY;

--
-- Name: entry_reports entry_reports_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY entry_reports_admin ON public.entry_reports USING (public.is_admin()) WITH CHECK (public.is_admin());

--
-- Name: entry_reports entry_reports_insert; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY entry_reports_insert ON public.entry_reports FOR INSERT WITH CHECK ((reporter_id = auth.uid()));

--
-- Name: entry_reports entry_reports_owner_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY entry_reports_owner_read ON public.entry_reports FOR SELECT USING ((reporter_id = auth.uid()));

--
-- Name: events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

--
-- Name: events events_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_admin_write ON public.events USING (public.is_admin()) WITH CHECK (public.is_admin());

--
-- Name: events events_public_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_public_read ON public.events FOR SELECT USING (true);

--
-- Name: garmin_connections; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.garmin_connections ENABLE ROW LEVEL SECURITY;

--
-- Name: gps_tracks; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gps_tracks ENABLE ROW LEVEL SECURITY;

--
-- Name: heart_rate_intraday; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.heart_rate_intraday ENABLE ROW LEVEL SECURITY;

--
-- Name: hrv_summaries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.hrv_summaries ENABLE ROW LEVEL SECURITY;

--
-- Name: murph_attempts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.murph_attempts ENABLE ROW LEVEL SECURITY;

--
-- Name: murph_attempts murph_public_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY murph_public_read ON public.murph_attempts FOR SELECT USING (((submitted_to_leaderboard = true) AND (tier = ANY (ARRAY['honor'::text, 'verified_pending'::text, 'verified'::text]))));

--
-- Name: murph_attempts murph_reviewer_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY murph_reviewer_read ON public.murph_attempts FOR SELECT USING (public.is_reviewer());

--
-- Name: plan_completions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.plan_completions ENABLE ROW LEVEL SECURITY;

--
-- Name: respiration_daily; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.respiration_daily ENABLE ROW LEVEL SECURITY;

--
-- Name: reviewers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.reviewers ENABLE ROW LEVEL SECURITY;

--
-- Name: reviewers reviewers_admin_manage; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviewers_admin_manage ON public.reviewers USING (public.is_admin()) WITH CHECK (public.is_admin());

--
-- Name: reviewers reviewers_self_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviewers_self_read ON public.reviewers FOR SELECT USING ((user_id = auth.uid()));

--
-- Name: reviews; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: reviews reviews_owner_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_owner_read ON public.reviews FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = reviews.attempt_id) AND (a.user_id = auth.uid())))));

--
-- Name: reviews reviews_reviewer; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_reviewer ON public.reviews USING (public.is_reviewer()) WITH CHECK (public.is_reviewer());

--
-- Name: season_adaptations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.season_adaptations ENABLE ROW LEVEL SECURITY;

--
-- Name: season_workouts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.season_workouts ENABLE ROW LEVEL SECURITY;

--
-- Name: attempt_segments segments_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY segments_owner ON public.attempt_segments USING ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = attempt_segments.attempt_id) AND (a.user_id = auth.uid()))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = attempt_segments.attempt_id) AND (a.user_id = auth.uid())))));

--
-- Name: attempt_segments segments_reviewer_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY segments_reviewer_read ON public.attempt_segments FOR SELECT USING (public.is_reviewer());

--
-- Name: sleep_summaries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.sleep_summaries ENABLE ROW LEVEL SECURITY;

--
-- Name: spo2_daily; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.spo2_daily ENABLE ROW LEVEL SECURITY;

--
-- Name: stress_details; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.stress_details ENABLE ROW LEVEL SECURITY;

--
-- Name: sync_log; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.sync_log ENABLE ROW LEVEL SECURITY;

--
-- Name: gps_tracks tracks_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tracks_owner ON public.gps_tracks USING ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = gps_tracks.attempt_id) AND (a.user_id = auth.uid()))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = gps_tracks.attempt_id) AND (a.user_id = auth.uid())))));

--
-- Name: gps_tracks tracks_reviewer_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tracks_reviewer_read ON public.gps_tracks FOR SELECT USING (public.is_reviewer());

--
-- Name: training_goals; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.training_goals ENABLE ROW LEVEL SECURITY;

--
-- Name: training_recommendations_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.training_recommendations_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: training_seasons; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.training_seasons ENABLE ROW LEVEL SECURITY;

--
-- Name: user_profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: user_profiles user_profiles_reviewer_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY user_profiles_reviewer_read ON public.user_profiles FOR SELECT USING (public.is_reviewer());

--
-- Name: video_access_log; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.video_access_log ENABLE ROW LEVEL SECURITY;

--
-- Name: video_access_log video_access_log_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_access_log_admin ON public.video_access_log USING (public.is_admin()) WITH CHECK (public.is_admin());

--
-- Name: attempt_videos videos_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY videos_owner ON public.attempt_videos USING ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = attempt_videos.attempt_id) AND (a.user_id = auth.uid()))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.murph_attempts a
  WHERE ((a.id = attempt_videos.attempt_id) AND (a.user_id = auth.uid())))));

--
-- Name: attempt_videos videos_reviewer_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY videos_reviewer_read ON public.attempt_videos FOR SELECT USING (public.is_reviewer());

--
-- Name: workout_logs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.workout_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: workout_modifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.workout_modifications ENABLE ROW LEVEL SECURITY;

--
--

