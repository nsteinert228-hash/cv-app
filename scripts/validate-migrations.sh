#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════
# Validate the Supabase migration chain WITHOUT Docker / the supabase
# stack: spin up a throwaway local Postgres cluster, shim the objects
# Supabase provides at runtime (auth schema, auth.uid()/role(), the
# anon/authenticated/service_role roles, and the pre-migration baseline
# tables workout_entries / user_preferences), apply migrations 001→013,
# run an RLS assertion probe, and (optionally) pg_dump the public schema
# to supabase-schema.sql as the post-013 reference.
#
# Usage:
#   scripts/validate-migrations.sh           # apply + RLS probe
#   scripts/validate-migrations.sh --dump    # also regenerate supabase-schema.sql
#
# Requires a local Postgres (Postgres.app or `brew install postgresql`).
# Exits non-zero on the first failure. This is the local stand-in for the
# gate's "fresh supabase db reset applies 001→013 cleanly" + RLS matrix.
# ════════════════════════════════════════════════════════════════════
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUMP=0; [ "${1:-}" = "--dump" ] && DUMP=1

# Locate Postgres binaries.
PGBIN=""
for c in \
  "/Applications/Postgres.app/Contents/Versions/latest/bin" \
  "$(pg_config --bindir 2>/dev/null || true)" \
  "/usr/local/bin" "/opt/homebrew/bin"; do
  if [ -n "$c" ] && [ -x "$c/initdb" ]; then PGBIN="$c"; break; fi
done
[ -z "$PGBIN" ] && { echo "ERROR: no Postgres binaries (initdb) found"; exit 1; }
echo "Using Postgres at: $PGBIN"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/murphpg.XXXXXX")"; PORT=54399
cleanup() { "$PGBIN/pg_ctl" -D "$WORK/data" stop -m immediate >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

"$PGBIN/initdb" -D "$WORK/data" -U postgres --auth=trust >/dev/null 2>&1
"$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -w start >/dev/null 2>&1
"$PGBIN/createdb" -h "$WORK" -p "$PORT" -U postgres murphtest
psql() { "$PGBIN/psql" -h "$WORK" -p "$PORT" -U postgres -d murphtest -v ON_ERROR_STOP=1 -q "$@"; }

echo "── Shim (auth + roles + pre-migration baseline) ──"
psql >/dev/null <<'SQL'
do $$ begin
  if not exists (select from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb, created_at timestamptz default now());
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
create or replace function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon'); $$;
create table if not exists workout_entries (id uuid default gen_random_uuid() primary key, user_id uuid references auth.users(id) on delete cascade not null default auth.uid(), exercise text not null, reps integer not null check (reps > 0), performed_at timestamptz not null default now(), created_at timestamptz not null default now());
create table if not exists user_preferences (user_id uuid references auth.users(id) on delete cascade primary key, exercise_mode text not null default 'auto', updated_at timestamptz not null default now());
SQL

echo "── Apply migrations 001 → 013 ──"
for f in "$ROOT"/supabase/migrations/0*.sql; do
  psql -f "$f" >/dev/null
  echo "  ✓ $(basename "$f")"
done

echo "── Idempotency: re-apply 013+ (in order) ──"
# Migrations only ever run in ascending order; a later migration may override
# an earlier one (015 drops a policy 013 creates), so the idempotency pass
# re-applies the whole Murph tail in sequence — never an old one in isolation.
for f in "$ROOT"/supabase/migrations/01[3-9]*.sql; do
  psql -f "$f" >/dev/null
  echo "  ✓ $(basename "$f") re-applied cleanly"
done

echo "── RLS + leaderboard assertion probe ──"
psql >/dev/null <<'SQL'
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated;
GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO anon, authenticated;

INSERT INTO auth.users(id) VALUES
  ('11111111-1111-1111-1111-111111111111'),('22222222-2222-2222-2222-222222222222') ON CONFLICT DO NOTHING;
INSERT INTO user_profiles(user_id, display_name) VALUES
  ('11111111-1111-1111-1111-111111111111','Alice'),('22222222-2222-2222-2222-222222222222','Bob') ON CONFLICT DO NOTHING;
INSERT INTO murph_attempts(id,user_id,started_at,total_time_seconds,status,tier,submitted_to_leaderboard,display_name_snapshot,map_opt_in) VALUES
 ('aaaaaaa1-0000-0000-0000-000000000001','11111111-1111-1111-1111-111111111111',now(),2400,'completed','honor',true,'Alice',false),
 ('bbbbbbb2-0000-0000-0000-000000000002','22222222-2222-2222-2222-222222222222',now(),2100,'completed','honor',true,'Bob',true),
 ('ccccccc3-0000-0000-0000-000000000003','11111111-1111-1111-1111-111111111111',now(),1999,'draft','verified_pending',false,'Alice',false);
INSERT INTO attempt_videos(attempt_id,part_index,storage_path,mime) VALUES ('ccccccc3-0000-0000-0000-000000000003',0,'attempts/ccc/part-0.mp4','video/mp4');
INSERT INTO gps_tracks(attempt_id,leg,distance_m,duration_seconds,samples) VALUES
 ('bbbbbbb2-0000-0000-0000-000000000002',1,1609.34,600,'[[0,40.0,-74.0,8,3.0]]'::jsonb),
 ('ccccccc3-0000-0000-0000-000000000003',1,1609.34,600,'[[0,41.0,-75.0,8,3.0]]'::jsonb);
-- Review-redaction fixtures (015): judge decides Alice's public attempt.
INSERT INTO auth.users(id) VALUES ('33333333-3333-3333-3333-333333333333') ON CONFLICT DO NOTHING;
INSERT INTO reviewers(user_id, role) VALUES ('33333333-3333-3333-3333-333333333333','judge') ON CONFLICT DO NOTHING;
INSERT INTO reviews(attempt_id, reviewer_id, claimed_at, decided_at, decision, watched, notes) VALUES
 ('aaaaaaa1-0000-0000-0000-000000000001','33333333-3333-3333-3333-333333333333',
  now() - interval '40 minutes', now(), 'verified',
  '[{"part":0,"start_ms":0,"end_ms":30000}]'::jsonb, 'adjusted +2 pushups');
-- Rep-event ledger fixture (016) on Alice's private draft attempt.
INSERT INTO attempt_rep_events(attempt_id, idx, t, exercise, video_part, video_offset_ms, accepted, norep_reason, confidence) VALUES
 ('ccccccc3-0000-0000-0000-000000000003', 0, 61000, 'pullups', 0, 60000, true, NULL, 0.92),
 ('ccccccc3-0000-0000-0000-000000000003', 1, 65000, 'pullups', 0, 64000, false, 'rom', 0.85)
ON CONFLICT DO NOTHING;

SET ROLE anon; SET request.jwt.claim.sub = '';
DO $$ DECLARE n int; r record; BEGIN
  SELECT count(*) INTO n FROM get_leaderboard('all_time'); ASSERT n=2, 'anon board=2 got '||n;
  SELECT rank,display_name INTO r FROM get_leaderboard('all_time') ORDER BY rank LIMIT 1; ASSERT r.display_name='Bob' AND r.rank=1, 'rank1=Bob';
  SELECT count(*) INTO n FROM murph_attempts; ASSERT n=2, 'anon attempts=2 got '||n;
  SELECT count(*) INTO n FROM user_profiles; ASSERT n=0, 'anon profiles=0 got '||n;
  SELECT count(*) INTO n FROM attempt_videos; ASSERT n=0, 'anon videos=0 got '||n;
  SELECT count(*) INTO n FROM gps_tracks; ASSERT n=0, 'anon tracks=0 got '||n;
  ASSERT get_attempt_map('bbbbbbb2-0000-0000-0000-000000000002',1) IS NOT NULL, 'opted-in map visible';
  ASSERT get_attempt_map('ccccccc3-0000-0000-0000-000000000003',1) IS NULL, 'private map hidden';
  SELECT count(*) INTO n FROM review_decisions; ASSERT n=0, 'anon review_decisions=0 got '||n;
  SELECT count(*) INTO n FROM attempt_rep_events; ASSERT n=0, 'anon rep_events=0 got '||n;
  RAISE NOTICE 'ANON checks PASSED';
END $$;
RESET ROLE;

SET ROLE authenticated; SET request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
DO $$ DECLARE n int; d text; BEGIN
  SELECT count(*) INTO n FROM murph_attempts; ASSERT n=3, 'owner attempts=3 got '||n;
  UPDATE murph_attempts SET notes='edited' WHERE id='aaaaaaa1-0000-0000-0000-000000000001';
  SELECT count(*) INTO n FROM user_profiles; ASSERT n=1, 'owner profiles=1 got '||n;
  SELECT count(*) INTO n FROM attempt_videos; ASSERT n=1, 'owner videos=1 got '||n;
  SELECT count(*) INTO n FROM gps_tracks; ASSERT n=1, 'owner tracks=1 got '||n;
  -- 015 redaction: owner reads decisions only via the view, never raw reviews.
  SELECT count(*) INTO n FROM reviews; ASSERT n=0, 'owner direct reviews read must be 0, got '||n;
  SELECT count(*) INTO n FROM review_decisions; ASSERT n=1, 'owner review_decisions=1 got '||n;
  SELECT decision INTO d FROM review_decisions LIMIT 1; ASSERT d='verified', 'decision readable';
  SELECT count(*) INTO n FROM information_schema.columns
    WHERE table_name='review_decisions' AND column_name IN ('watched','reviewer_id','claimed_at');
  ASSERT n=0, 'redacted columns leaked into review_decisions';
  -- 016: owner reads own rep events (Alice owns the ccc draft).
  SELECT count(*) INTO n FROM attempt_rep_events; ASSERT n=2, 'owner rep_events=2 got '||n;
  RAISE NOTICE 'AUTHENTICATED (owner) checks PASSED';
END $$;

-- Non-owner (Bob) must see no one else's decisions.
SET request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
DO $$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM review_decisions; ASSERT n=0, 'non-owner review_decisions=0 got '||n;
  RAISE NOTICE 'AUTHENTICATED (non-owner redaction) checks PASSED';
END $$;
RESET ROLE;

DO $$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM app_config; ASSERT n>=12, 'app_config seeds';
  SELECT count(*) INTO n FROM events WHERE slug='founding-summer-2026'; ASSERT n=1, 'founding event';
  RAISE NOTICE 'SEED checks PASSED';
END $$;
SQL
echo "  ✓ RLS matrix + leaderboard ranking + seeds verified"

if [ "$DUMP" = "1" ]; then
  echo "── Regenerating supabase-schema.sql ──"
  "$PGBIN/pg_dump" -h "$WORK" -p "$PORT" -U postgres -d murphtest \
    --schema-only --schema=public --no-owner --no-privileges --no-comments > "$WORK/dump.sql"
  {
    cat "$ROOT/scripts/.schema-header.txt" 2>/dev/null || true
    grep -vE '^\\(restrict|unrestrict)|^SET |^SELECT pg_catalog\.set_config|^CREATE SCHEMA public;|^-- PostgreSQL database dump|^-- Dumped (from|by)' "$WORK/dump.sql" | cat -s
  } > "$ROOT/supabase-schema.sql"
  echo "  ✓ supabase-schema.sql regenerated"
fi

echo ""
echo "ALL MIGRATION CHECKS PASSED ✓"
