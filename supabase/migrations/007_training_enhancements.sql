-- ============================================================
-- Training Enhancements — weight tracking, RPE, training goals
-- ============================================================
-- Adds progressive overload tracking (weight per exercise, RPE),
-- user weight unit preference, and a training_goals table for
-- measurable goal-setting and progress tracking.
-- ============================================================

-- ── 1. Add RPE to workout_logs ────────────────────────────────
alter table workout_logs
  add column if not exists rpe smallint check (rpe between 1 and 10);

comment on column workout_logs.rpe is 'Rate of Perceived Exertion (1-10) for the session';

-- ── 2. Add weight_unit preference to training_seasons ─────────
alter table training_seasons
  add column if not exists weight_unit text not null default 'lbs'
    check (weight_unit in ('lbs', 'kg'));

comment on column training_seasons.weight_unit is 'Preferred unit for exercise weights';

-- ── 3. training_goals — measurable targets tied to a season ───
create table if not exists training_goals (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid references auth.users(id) on delete cascade not null,
  season_id       uuid references training_seasons(id) on delete cascade,
  category        text not null check (category in (
    'strength', 'endurance', 'body_composition', 'skill', 'custom'
  )),
  title           text not null,
  description     text,
  metric          text,          -- e.g. 'bench_press_1rm', 'mile_time', 'body_fat_pct'
  target_value    numeric,       -- e.g. 225 (lbs), 7.5 (minutes), 15 (%)
  baseline_value  numeric,       -- starting point when goal was set
  current_value   numeric,       -- latest measured value
  unit            text,          -- e.g. 'lbs', 'kg', 'min', '%'
  target_date     date,
  status          text not null default 'active'
    check (status in ('active', 'achieved', 'abandoned', 'deferred')),
  achieved_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index idx_training_goals_user_status
  on training_goals (user_id, status);

create index idx_training_goals_season
  on training_goals (season_id) where season_id is not null;

alter table training_goals enable row level security;

create policy "Users read own goals"
  on training_goals for select
  using (auth.uid() = user_id);

create policy "Users insert own goals"
  on training_goals for insert
  with check (auth.uid() = user_id);

create policy "Users update own goals"
  on training_goals for update
  using (auth.uid() = user_id);

create policy "Service role manages goals"
  on training_goals for all
  to service_role
  using (true) with check (true);
