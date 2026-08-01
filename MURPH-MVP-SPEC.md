# MURPH — Verified Leaderboard MVP Spec

**Version:** 1.0 · June 2026
**Status:** Approved for build. Companion doc: `MURPH-EXECUTION-PLAN.md` (Claude Code task prompts).
**Supersedes:** `MURPH-FEATURE-PROMPT.md` (this repo) and `murph-leaderboard-spec.md` (Murph repo) where they conflict. Both remain useful reference.

---

## 1. Product definition

**One-liner:** The canonical verified Murph leaderboard. Record your full Murph in one continuous in-app session — GPS for the two 1-mile runs, camera for the calisthenics — get assistive AI rep counting live, submit to a global ranked board with divisions. Human review confirms verified-tier scores; every review produces labeled training data for the Phase 2/3 automated judge.

**MVP ship target:** Summer 2026 (weeks, not months). The aggressive cut validates the core bet — *will people film a 45–60 minute workout and upload it for a ranking?* — before Memorial Day 2027 becomes the GTM moment.

**Two submission tiers, both in MVP:**

| Tier | How | Board treatment |
|---|---|---|
| **Honor** | Quick-log form (time + division, ≤30 days back) | Listed, no badge. Populates the board day one, zero friction. |
| **Verified** | Full in-app session: GPS run 1 → recorded calisthenics → GPS run 2, video uploaded, human-reviewed | ✓ Verified badge. Required for top-of-board credibility. |

**Locked decisions (from product review, June 2026):**

1. **Platform: PWA on the existing stack.** Vanilla JS ES6 modules, no build system, Supabase backend, GitHub Pages static hosting — unchanged. Capacitor wrap is the pre-planned escape hatch if iOS Safari capture proves unreliable (Section 11.4); nothing in this spec may depend on APIs that would block that wrap.
2. **AI role: assistive, never authoritative in MVP.** On-device MoveNet counts live and flags suspect reps; the athlete confirms final claimed counts; a human reviewer's decision is authoritative. Every AI/human/athlete discrepancy is captured as labeled data (Section 7.5) — the flywheel starts on day one.
3. **Full pivot.** This repo becomes the Murph product. uTrain training-plans/seasons UI is shelved (code retained in git history and `legacy/`), Garmin sync retained only as optional run corroboration later — **not** in the MVP critical path.
4. **No Strava API anywhere.** Strava's API terms prohibit AI-model use of API data and prohibit showing a user's activity data to other users — a leaderboard violates both by design. Runs are tracked natively (Geolocation API). Strava is an aspirational acquirer, not a data source.
5. **Video is buffered locally during the workout and uploaded after** via Supabase TUS resumable upload (Section 6.4). No live streaming, no mid-workout network dependency.
6. **18+ to create an account in MVP.** The earlier 17+ idea is dropped for now: under-18 video + biometric-adjacent processing requires parental-consent machinery we should not build in an MVP. Relax later deliberately, with counsel.
7. **Standard Murph order only:** Run 1 → calisthenics block (partitioned or unbroken within the block) → Run 2. Interleaved-run variants ("Hard-hat Murph", quarter-mile splits) are out of scope; the UI must not pretend to support them.

**Explicit non-goals for MVP (Section 15 has the full list):** AI-authoritative judging, other WODs, teams/partner Murph, native apps, community (non-staff) review, face blurring, Android/iOS app stores, treadmill verification, Apple Watch/Garmin integration.

---

## 2. Existing assets map — what we already have

### 2.1 This repo (`cv-app`, currently "uTrain")

Vanilla JS (ES6 modules, no bundler), Supabase (Postgres + Auth + RLS + 12 migrations), Vitest, GitHub Pages deploy via Actions, `npx http-server` for local dev.

| Asset | Location | Disposition |
|---|---|---|
| MoveNet pose detection (TF.js, COCO-17 keypoints), skeleton drawing, scoring | `src/pose.js`, `src/config.js` | **Reuse as-is** |
| KNN exercise classifier (normalized keypoints, hip-centered, torso-scaled, facing-mirrored) | `src/classifier.js`, `src/poseData.js` | **Reuse** — assists segment auto-detection hints |
| `RepCounter` / `ExerciseDetector` for squats, push-ups, pull-ups, lunges | `src/exercises.js` | **Reuse + extend** with no-rep flagging (Section 6.6) |
| Murph state machine: 5 phases (setup→mile1→exercises→mile2→summary), event emitter, localStorage crash recovery (`utrain-murph-active`), per-exercise segments | `src/murph.js` (`MurphAttempt`, `PHASES`, `MURPH_TARGETS`) | **Extend** into the session engine (Section 5) |
| Independent Murph camera loop sharing detector/classifier singletons | `src/murphCamera.js` | **Extend** — add MediaRecorder + framing check |
| Murph CRUD: profiles, attempts, leaderboard fetch | `src/murphData.js` | **Extend** for schema v2 |
| Murph UI renderers (517 lines) + basic leaderboard | `src/murphUI.js`, `src/murphLeaderboard.js` | **Overhaul** per Section 4 |
| Deployed edge functions (11, incl. `murph-match-miles` + `murph-leaderboard`, called from `murphData.js` `matchMiles()`/`getLeaderboard()`) | `supabase/functions/` | **Deprecate the two Murph ones** — client calls replaced by `get_leaderboard` RPC + v2 functions (§6.2, §12.2); remove from deploy, leave code in git history |
| Schema: `user_profiles`, `murph_attempts` (timer, mile1/2 Garmin fields, rep counts, `cv_session_data` JSONB, status, leaderboard flag, phase timestamps), RLS, leaderboard index | `supabase/migrations/009_murph_competition.sql` | **Migrate** via new migration 013 (Section 6.1) — do not edit 009 |
| Auth (Supabase), design tokens (dark theme, Barlow Condensed / DM Sans / JetBrains Mono, accent `#C8FF00`) | `src/auth.js`, `src/authUI.js`, `src/tokens.css`, `src/styles.css` | **Reuse** — the visual identity carries over |
| Training plans, seasons, adaptation feed, readiness, plan builder, profile enhancements (migrations 003–005, 007–008, 010–012; ~20 src modules; `training.html` 80KB; `index.html` 89KB) | various | **Shelve** → `legacy/` (Section 12.4) |
| Garmin sync service (Python, Railway) + `garmin.html` dashboard, `activities` table | `garmin-sync/`, migrations 001–002, 006 | **Dormant** — keep service off the critical path; `activities` table untouched for future corroboration |
| Tests (Vitest, 9 suites), CI | `tests/`, `.github/` | **Extend** |
| Prior Murph spec (376 lines: Garmin-matching design, UX flow, testing strategy) | `MURPH-FEATURE-PROMPT.md` | **Superseded** — its Garmin-matching approach (and the deployed `murph-match-miles` function) is explicitly dropped from MVP |

### 2.2 Murph repo (`~/Documents/ClaudeCode/Murph`)

Python 3.12 Phase-0 prototype proving pose-based squat counting. MediaPipe Tasks API (33-landmark `pose_landmarker_full.task`), `PoseExtractor` (`murph/pose.py`), angle math with visibility-aware leg selection (`murph/angles.py`), `SquatCounter` hysteresis state machine — down <100°, up >165°, both thresholds required per rep, partial-depth/partial-extension rejected (`murph/squats.py`). CLIs: `count_squats.py`, `plot_angles.py`, `eval.py` (filename-labeled accuracy harness, exact/±1 metrics, CI exit codes), `download_model.py`. Unit tests pass; no published accuracy run yet (Phase-0 goal: ≥95% on ≥10 labeled videos).

**Disposition: stays separate as the offline eval + training harness.** It is the Phase 2/3 server-side pipeline seed and the accuracy yardstick for the browser counter. MVP touchpoints:

- The labeled-data export format (Section 7.5) must be consumable by `eval.py`-style tooling: per-segment keypoint JSONL + human-verified rep ledger, plus segment video while it remains within retention (training-consented video is retained until revocation precisely so the Phase-2/3 pipeline has footage — §6.5).
- Threshold philosophy (two-threshold hysteresis, form gates) is the shared standard between browser `RepCounter` and Python counters; keep constants documented in both.

---

## 3. Personas & core flows

- **Athlete (primary):** CrossFitter or military/LE/fitness enthusiast. Wants a legitimate ranked time. Tolerates setup friction only if the board feels real.
- **Casual logger:** Did Murph at their box on Memorial Day, wants to appear on the board in 60 seconds. Honor tier exists for them; they are the volume that makes the board feel alive.
- **Reviewer (staff/invited judge):** Confirms verified submissions via the review console. MVP: Nick + a handful of trusted invitees.
- **Spectator (logged out):** Views the leaderboard and attempt detail pages (no video). Public read, no account.

**Flow A — Verified attempt:** Home → "Record Murph" → pre-flight (Section 5.2) → Run 1 (GPS, screen-on) → transition: frame camera → Calisthenics (recorded, live assistive counts, tap-to-switch exercise) → transition: grab phone → Run 2 → Finish → review claimed counts vs AI → consent + division confirm → submit → TUS upload (resumable, can finish later) → "pending review" → reviewed → verified on board (push/email optional, MVP: in-app status only).

**Flow B — Honor log:** Home → "Log a time" → form (date ≤30 days back, time, division, vest weight, partition, notes) → board immediately, no badge.

**Flow C — Review:** Console → queue (oldest first, flags surfaced) → claim → watch protocol (Section 7.3) → approve / adjust / reject / needs-info → decision logged → athlete notified in-app.

---

## 4. Surfaces (screens)

New shell, replacing uTrain's `index.html` as the product entry (Section 12.1).

1. **Leaderboard (home, public).** Board selector (All-time / current event / 30-day), division filters (vest, partition, sex, age bracket, country), verified-only toggle (default: all, badges distinguish). Rows: rank, name, time, division chips, ✓ badge or "review pending" chip, country flag (optional field). Tapping a row → attempt detail. Empty-state copy seeds honor logging. Accessibility floor for this screen and the session HUD: ≥44 px touch targets, WCAG-AA contrast (mind lime-on-dark), labeled timer/counts for screen readers.
2. **Attempt detail (public).** Time, splits (run 1 / calisthenics / run 2), division, date, rep ledger summary if verified, run map *thumbnail only if owner opted in* (default OFF — GPS reveals home/gym location), AI-vs-claimed delta shown only to owner and reviewers. **Never the video** (Section 9.3).
3. **Record session.** The session engine UI (Section 5): full-screen phase UI, master timer always visible, phase-specific HUD.
4. **Quick log.** Honor-tier form. Server-side sanity: time between 00:15:00 and 06:00:00, date within 30 days, one pending edit window of 24h, then locked.
5. **My attempts.** List showing lifecycle `status` + `tier` per the canonical model in §6.1 (e.g. "uploading", "review pending", "✓ verified", "rejected", "honor"), resume-upload button when applicable, delete (Section 9.4).
6. **Profile.** Display name (profanity-filtered, uniqueness *not* enforced — impersonation handled by report/admin, Section 8.6), sex (M/F/prefer-not — latter excluded from sex-filtered boards), DOB (locked after first submission; edits create a review flag), country (optional), units (mi/km display only; canonical storage metric), consent management (Section 9.2), account deletion.
7. **Review console (role-gated).** Section 7.
8. **Admin (role-gated).** Config editor for plausibility thresholds (`app_config`), user moderation (hide entry, ban user), event windows CRUD, reviewer management.

---

## 5. The session engine

Extends `MurphAttempt` (`src/murph.js`). One continuous attempt; phases advance by athlete taps; nothing auto-advances except run-distance completion (5.3).

### 5.1 Time integrity

- Master timer runs from START tap to FINISH tap. UI shows client-monotonic elapsed (`performance.now()` based — immune to wall-clock changes).
- START and FINISH (and each phase transition) also POST to edge function `session-event`, which records **server timestamps**. Canonical `total_time_seconds` = server finish − server start when both exist; client value is fallback, and |server−client| > 5s sets flag `CLOCK_DRIFT`.
- Offline-at-tap: event queued in IndexedDB, synced with original client-monotonic offset; attempt flagged `OFFLINE_EVENTS` (reviewer sees it; not auto-reject — gyms have dead zones).
- Pauses: **no pause button.** Murph is against the continuous clock. Phone interruptions don't stop the timer (the clock is reality); they create recording gaps that are flagged, not fatal (5.6).

### 5.2 Pre-flight checklist (blocking, all must pass or be explicitly waived where allowed)

| Check | Threshold | On fail |
|---|---|---|
| Battery | ≥ 50% (estimate via Battery API where available; else self-attest) | Warn, allow override with "verified upload may fail" notice |
| Free storage | `navigator.storage.estimate()` quota−usage ≥ 4 GB | Block verified path; offer honor log |
| Camera + mic permission | granted | Block |
| Location permission + first fix | accuracy ≤ 25 m within 60 s | Block verified; offer "calisthenics-only verification" mode (runs become honor-grade, attempt capped at honor tier — still useful data) |
| Framing check | MoveNet sees all 17 keypoints ≥ 0.3 confidence for 3 consecutive seconds in athlete's chosen camera position | Loop with on-screen guidance ("step back", "raise camera") |
| Division declaration | vest yes/no (+ weight ≥ 20 lb men / 14 lb women for Rx-vest; lighter vest → "vest (light)" sub-rx), partitioned/unbroken intent | — |
| Vest evidence (vest divisions only) | 5-second slow pan of vest on body at session start, captured into the recording | Skip → division downgraded to no-vest at submission |
| Consent gate | TOS + video-license already accepted at signup; **training-data checkbox state confirmed** (Section 9.2) | Can proceed with training consent OFF |
| Time sanity | server reachable for `session-event` | Offline start allowed, flagged |

### 5.3 Run legs (GPS)

- `watchPosition` with `enableHighAccuracy: true`. Samples: `{t, lat, lng, accuracy, speed}` appended to IndexedDB journal (5.7).
- **Screen must stay on** (iOS Safari suspends geolocation when locked): acquire Screen Wake Lock; re-acquire on `visibilitychange`. "Run mode" screen: dimmed UI, huge timer, distance, pace; audio cues at each 0.25 mi via Web Audio (pre-unlocked during pre-flight by playing a silent buffer on user gesture).
- Distance: haversine over accepted samples. **Accept** sample iff `accuracy ≤ 35 m` AND implied speed from last accepted sample ≤ 7.5 m/s (else drop, increment `gps_tracks.rejected_count`). Gap > 15 s between accepted samples → flag `GPS_GAP` with duration (tunnels happen; reviewer judges).
- Leg completes when cumulative distance crosses **1609.34 m**; leg time is interpolated to the crossing point. Athlete keeps running past it without penalty (UI announces "Mile complete — head back"). Manual "end run leg" button exists for GPS-death scenarios → leg flagged `RUN_MANUAL_END` + distance shortfall recorded.
- Anti-spoof posture (web can't detect mock providers): plausibility flags only — `RUN_TOO_FAST` (leg pace < 4:00/mi), `GPS_TELEPORT` (any accepted-pair speed > 7.5 m/s — shouldn't occur post-filter, belt and braces), `RUN_LOOP_MISMATCH` (leg 1 start vs leg 2 end > 200 m apart — soft flag only; point-to-point routes are legal).
- Treadmill: **not verifiable in MVP.** Pre-flight "I'm running on a treadmill" → attempt is honor-capped with reason shown upfront, no GPS phase, timer-only runs. (Future: cadence/accelerometer or display-pan verification.)

### 5.4 Calisthenics phase (recorded)

- Transition from Run 1: athlete returns, taps "Start calisthenics", places phone, **framing check re-runs** (3 s), recording starts. The wall-clock gap between run-1 leg end and recording start is captured as `transition1_seconds` (it counts toward total time — no free rest, no incentive to dawdle since the master clock never stops).
- Recording: single `MediaRecorder` on the getUserMedia stream. Target 1280×720 @ 24–30 fps, video bitrate 2 Mbps, audio 64 kbps mono (audio stays on — rep audio and vest-plate sounds help review; bystander note in consent copy). Codec: `video/mp4;codecs=avc1` (Safari) / `video/webm;codecs=vp9` fallback `vp8` (Chrome) — capability-probe via `MediaRecorder.isTypeSupported`, store chosen MIME.
- `timeslice = 10_000` ms → each `dataavailable` blob appended to IndexedDB chunk store with monotonic sequence number. ~600 MB/40 min at 2 Mbps.
- **Pose detection runs concurrently but decimated:** detection loop samples the video element into a downscaled offscreen canvas at ≤ 15 fps (adaptive: skip frames when `requestAnimationFrame` lags; floor 8 fps with `DETECTION_DEGRADED` flag). MediaRecorder records the raw stream — detection canvas is never re-encoded.
- **Exercise switching is manual:** three big segment buttons (PULL-UPS / PUSH-UPS / SQUATS) + REST. Tap starts a segment (records `video_offset_ms` + wall time); KNN classifier provides a *hint badge* ("looks like push-ups?") if tapped segment disagrees with classified pose for >10 s — athlete can ignore. Segments are the chapter markers for review and the labeled-data unit.
- Live HUD: per-exercise count vs target (100/200/300), current segment, master timer, "body not fully visible" warning when keypoint coverage drops (Section 6.6), battery/storage warnings at 20%/1 GB.
- Camera repositioning mid-phase is allowed (recording continues; athlete is told to keep themselves in frame; coverage metric records the damage).
- Phase ends with "Calisthenics done" tap → recording stops cleanly (`requestData()` then `stop()`), final chunk flushed, segment ledger closed. Targets not met (e.g., 95/200/300)? Allowed — confirmation modal warns it will not rank as a complete Murph; attempt marked `INCOMPLETE_WORK` (kept for the athlete, excluded from boards).

### 5.5 Run leg 2 + finish

Same as 5.3. `transition2_seconds` = gap between the "Calisthenics done" tap and GPS leg-2 tracking start. After leg-2 distance completes, FINISH tap → summary screen: time breakdown, AI counts vs athlete-claimed counts (athlete may adjust claimed counts with required reason if delta > 0 — deltas and reasons are stored; large deltas auto-flag `CLAIM_DELTA`, thresholds in §6.3), division confirm, submit → upload manager.

### 5.6 Interruption & recovery matrix

| Event | Behavior |
|---|---|
| Tab/app killed or crash (any phase) | Everything journaled to IndexedDB (5.7). On next open: "Resume attempt?" — timer recomputed from start timestamp (clock kept running), recording restarts as a **new video file part** (`attempt_videos.part_index++`), gap duration flagged `RECORDING_GAP`. Reviewer sees gap list; gaps > 120 s total during calisthenics → auto `needs_info`. |
| Phone call / Siri / app switch during recording | iOS suspends capture; `onvisibilitychange` + `MediaRecorder.onerror`/`onpause` handlers stamp the gap; same `RECORDING_GAP` flow, no restart needed if recorder survives (`resume()`), else new part. |
| Screen lock during run | Wake lock should prevent; if it happens (user presses power), GPS gap appears → `GPS_GAP`. Audio cue "screen must stay on" plays on `visibilitychange` during run phases. |
| Bluetooth mic connects/disconnects mid-recording | Audio track change can kill MediaRecorder on some devices → treat as recorder error → new part + flag. Pre-flight tip: disable auto-connecting earbuds. |
| Storage exhausted mid-recording | At < 500 MB remaining: drop video bitrate to 1 Mbps (new part). At < 150 MB: stop recording, continue session as honor-capped, tell the athlete plainly. |
| Battery dies | Attempt resumable for 24 h (status `draft`, journal intact). Recording obviously truncated → athlete may submit as honor or finish unverified. |
| Thermal throttling (detection fps collapse) | Drop detection to 8 fps, then disable live counting entirely (`DETECTION_DISABLED` flag) — recording continues; review counts from video. Never sacrifice the recording for the HUD. |
| Multiple people / gym mirror confusing pose | MoveNet single-pose picks highest-score person; HUD shows skeleton so athlete sees mislock; "stand alone in frame" guidance; `pose_quality` per segment stored; low quality → counts marked unreliable, review decides. |
| Tripod falls / athlete out of frame | Coverage metric drops → loud HUD warning + audio cue; segment marked low-coverage. |
| Permission revoked mid-session (camera/location) | Phase-appropriate hard error UI with one-tap re-grant attempt; gap flagged. |

### 5.7 Local journal (IndexedDB, db `murph-session`)

Stores: attempt header (id, server/client start timestamps, division), event log (every tap + system event, monotonic + wall clock), GPS samples, segment ledger, AI rep events (per-rep: t, exercise, confidence, no-rep reason if flagged), video chunks (sequence, part, bytes), upload cursor. Cleared only after confirmed upload + finalize (or explicit user discard). All recovery flows derive from this journal — it is the source of truth until `finalize-submission` succeeds.

---

## 6. Capture internals & upload

### 6.1 Schema v2 (migration `013_murph_v2.sql` — additive; never edit 009)

```sql
-- events first (murph_attempts.event_id references it below)
CREATE TABLE events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,              -- 'founding-summer-2026','memorial-day-2027'
  name TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,         -- UTC window, set generously to cover all local
  ends_at TIMESTAMPTZ NOT NULL            -- timezones of the intended local date(s)
);

-- murph_attempts: new columns
ALTER TABLE murph_attempts
  ADD COLUMN tier TEXT NOT NULL DEFAULT 'honor'
    CHECK (tier IN ('honor','verified_pending','verified','rejected')),
  ADD COLUMN division_vest BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN vest_weight_lb NUMERIC,
  ADD COLUMN division_partition TEXT NOT NULL DEFAULT 'partitioned'
    CHECK (division_partition IN ('partitioned','unbroken')),
  -- denormalized at submission; frozen thereafter (bracket integrity):
  ADD COLUMN sex TEXT CHECK (sex IN ('M','F')),          -- NULL allowed (prefer-not)
  ADD COLUMN vest_standard TEXT CHECK (vest_standard IN ('M','F')),  -- E17: standard chosen when sex is NULL
  ADD COLUMN age_bracket TEXT
    CHECK (age_bracket IN ('open','35-39','40-44','45-49','50-54','55+')),
  ADD COLUMN country TEXT,
  ADD COLUMN display_name_snapshot TEXT,
  -- rep accounting (claimed = athlete-final; ai = assistive; verified = reviewer-final):
  ADD COLUMN claimed_pullups INT, ADD COLUMN claimed_pushups INT, ADD COLUMN claimed_squats INT,
  ADD COLUMN ai_pullups INT,      ADD COLUMN ai_pushups INT,      ADD COLUMN ai_squats INT,
  ADD COLUMN verified_pullups INT, ADD COLUMN verified_pushups INT, ADD COLUMN verified_squats INT,
  ADD COLUMN run_source TEXT NOT NULL DEFAULT 'none'
    CHECK (run_source IN ('gps','treadmill','none')),
  ADD COLUMN transition1_seconds NUMERIC, ADD COLUMN transition2_seconds NUMERIC,
  ADD COLUMN server_started_at TIMESTAMPTZ, ADD COLUMN server_finished_at TIMESTAMPTZ,
  ADD COLUMN event_id UUID REFERENCES events(id),
  ADD COLUMN flags JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{code,severity,detail,at}]
  ADD COLUMN map_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN video_sha256 TEXT,            -- combined hash over per-part hashes (dup detection)
  ADD COLUMN hash_scheme TEXT,             -- e.g. 'chunked-sha256-v1'
  ADD COLUMN honor_capped BOOLEAN NOT NULL DEFAULT FALSE, -- treadmill/GPS-fail/storage-fail/strikes
  ADD COLUMN locked_at TIMESTAMPTZ;        -- set on verify/reject; blocks athlete edits

-- Lifecycle: widen 009's status domain; tier (above) is the orthogonal trust level.
ALTER TABLE murph_attempts DROP CONSTRAINT murph_attempts_status_check;
ALTER TABLE murph_attempts ADD CONSTRAINT murph_attempts_status_check
  CHECK (status IN ('in_progress','draft','upload_pending','submitted',
                    'in_review','needs_info','completed','abandoned'));
-- Legacy rows (009-era, self-tracked, never video-verified): normalize to honor tier.
UPDATE murph_attempts SET tier = 'honor', status = 'completed'
  WHERE status IN ('verified','completed');

CREATE TABLE attempt_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  exercise TEXT NOT NULL CHECK (exercise IN ('pullups','pushups','squats','rest')),
  seq INT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ,
  video_part INT NOT NULL DEFAULT 0,
  video_offset_start_ms INT, video_offset_end_ms INT,
  ai_reps INT DEFAULT 0, ai_norep_count INT DEFAULT 0,
  pose_quality NUMERIC,                   -- 0–1 mean keypoint coverage
  keypoints_path TEXT,                    -- storage path of JSONL, only if training consent
  UNIQUE (attempt_id, seq)
);

CREATE TABLE attempt_videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  part_index INT NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,             -- bucket 'murph-videos' (PRIVATE)
  mime TEXT NOT NULL, bytes BIGINT, duration_seconds NUMERIC,
  sha256 TEXT, hash_scheme TEXT,
  settings JSONB,                         -- actual capture settings (res/fps/bitrate), E14
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','uploading','complete','failed','deleted')),  -- 'deleted' = retention tombstone
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (attempt_id, part_index)
);

CREATE TABLE gps_tracks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  leg INT NOT NULL CHECK (leg IN (1,2)),
  distance_m NUMERIC NOT NULL, duration_seconds NUMERIC NOT NULL,
  sample_count INT, rejected_count INT,
  samples JSONB,                          -- [[t_offset_ms,lat,lng,acc,spd],...]
  flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (attempt_id, leg)
);

CREATE TABLE reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES auth.users(id),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),   -- queue lock; expires after 30 min
  decided_at TIMESTAMPTZ,
  decision TEXT CHECK (decision IN ('verified','rejected','needs_info')),
  adjusted JSONB,                         -- {verified_pullups:..., division_vest:...}
  watched JSONB,                          -- [{part,start_ms,end_ms}] spot-check evidence
  notes TEXT,
  is_appeal BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE reviewers (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('judge','admin')),
  added_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tos','video_license','training_data')),
  version TEXT NOT NULL,
  granted BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()    -- append-only ledger; latest row wins
);

CREATE TABLE app_config (                  -- plausibility thresholds etc.; admin-editable
  key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE entry_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  reporter_id UUID REFERENCES auth.users(id),
  reason TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
  resolved_by UUID REFERENCES auth.users(id), resolution TEXT
);

CREATE TABLE video_access_log (            -- §7.4; admin-only RLS; 1-year retention (§12.4)
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL, accessor_id UUID NOT NULL,
  video_part INT, created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes: replace 009's stale partial index (predicate references old status values)
DROP INDEX IF EXISTS idx_murph_leaderboard;
CREATE INDEX idx_murph_board_v2 ON murph_attempts (tier, total_time_seconds)
  WHERE submitted_to_leaderboard = TRUE;
CREATE INDEX idx_segments_attempt ON attempt_segments (attempt_id, seq);
CREATE INDEX idx_videos_attempt ON attempt_videos (attempt_id, part_index);
CREATE INDEX idx_tracks_attempt ON gps_tracks (attempt_id, leg);
CREATE INDEX idx_reviews_queue ON reviews (attempt_id, claimed_at);
CREATE INDEX idx_attempts_event ON murph_attempts (event_id) WHERE event_id IS NOT NULL;
```

`user_profiles` additions: `sex`, `birthdate DATE` (private), `country`, `units`, `birthdate_locked BOOLEAN`, `integrity_strikes INT NOT NULL DEFAULT 0` (§8.5). **RLS change:** drop the public-read policy on `user_profiles`; public consumption happens only through denormalized attempt columns. Profiles become owner-read/write (+ reviewer read via role check).

**Lifecycle model (canonical):** `status` = where the attempt is in its life (`in_progress → draft → upload_pending → submitted → in_review → needs_info ⇄ in_review → completed`, or `abandoned`); honor quick-logs are created directly at `completed`. `tier` = trust level (`honor / verified_pending / verified / rejected`). **`submitted_to_leaderboard` is the single board-visibility switch:** set TRUE by `finalize-submission` (verified path — unless `INCOMPLETE_WORK` or a block-severity flag is present) or by quick-log creation; set FALSE by rejection, admin hide, athlete deletion, or a later block-severity flag (e.g. duplicate video discovered). Pending-review entries therefore appear on the board immediately with a "review pending" chip; verification upgrades the chip to ✓; rejection removes the row.

**RLS for new tables:** owner-manage on all attempt children; public SELECT on `murph_attempts` only when `submitted_to_leaderboard = TRUE AND tier IN ('honor','verified_pending','verified')` (replaces 009's policy via migration); reviewer SELECT on everything attempt-scoped where `EXISTS (SELECT 1 FROM reviewers WHERE user_id = auth.uid())`; `gps_tracks.samples` and all `attempt_videos` rows are **never** publicly selectable (public sees only distances/durations via attempt columns; map polyline only when `map_opt_in`). `reviews` readable by reviewers + the attempt owner (decision/notes only — `watched` redacted via view). `app_config` admin-write, public-read.

### 6.2 Leaderboard read path

RPC `get_leaderboard(p_board, p_event, p_vest, p_partition, p_sex, p_bracket, p_country, p_verified_only, p_limit, p_offset)` → SECURITY INVOKER view over public attempts: best attempt per user per board scope (`DISTINCT ON (user_id) ORDER BY total_time_seconds`), rank via `RANK()` (ties share rank; secondary sort: earlier `server_finished_at` first, display still shows shared rank). Boards: `all_time`, `event:<slug>` (assigned at submission when `server_started_at` ∈ window), `rolling_30d`. Visibility is entirely the RLS rule above — the RPC adds filters and ranking, nothing else.

### 6.3 Plausibility engine (server-side, in `finalize-submission`)

Defaults in `app_config` (admin-tunable; all **flag, never auto-reject** — flags route to review and annotate honor entries):

| Key | Default | Flag |
|---|---|---|
| `min_total_seconds_vest` | 1920 (32:00) | `TIME_IMPLAUSIBLE` |
| `min_total_seconds_novest` | 1680 (28:00) | `TIME_IMPLAUSIBLE` |
| `min_leg_pace_s_per_mi` | 240 (4:00/mi) | `RUN_TOO_FAST` |
| `min_calisthenics_seconds` | 900 (15:00) | `WORK_TOO_FAST` |
| `max_rep_rate_per_min` | pullups 35, pushups 70, squats 75 (per-segment sustained) | `REP_RATE` |
| `max_claim_delta_pct` | 5 (athlete claimed vs AI, when pose_quality ≥ 0.6) | `CLAIM_DELTA` |
| `max_rep_shortfall_pct` | 2 (reviewer-found rep deficit tolerated before `missing_work` reject, §7.3) | — |
| `max_recording_gap_s` | 120 | auto `needs_info` |
| honor bounds | 15:00–6:00:00, date ≤ 30 d | hard validation (only hard one) |

Duplicate `video_sha256` across users → `DUPLICATE_VIDEO` (block-severity). Honor entries with `TIME_IMPLAUSIBLE` render with a neutral "unreviewed extraordinary time" marker rather than being hidden — the board stays honest without accusing anyone.

**Flag registry:** the authoritative list of all flag codes (plausibility codes above + capture-time codes from §5: `CLOCK_DRIFT`, `OFFLINE_EVENTS`, `GPS_GAP`, `GPS_TELEPORT`, `RUN_TOO_FAST`, `RUN_LOOP_MISMATCH`, `RUN_MANUAL_END`, `RECORDING_GAP`, `DETECTION_DEGRADED`, `DETECTION_DISABLED`, `INCOMPLETE_WORK`, `CLAIM_DELTA`, `DUPLICATE_VIDEO`, `EVICTION_RISK`, `DOB_EDIT`, `BYSTANDER`) lives in `src/plausibility.js` with `severity ∈ {info, review, block}` per code; server functions and client import/mirror the same definitions. Adding a code = editing that one module + this table.

### 6.4 Upload pipeline

1. Finish → upload manager assembles chunks per video part from IndexedDB into a single Blob per part. Parts are **force-rolled at 500 MB during recording** (~33 min at 2 Mbps), so assembly never exceeds 500 MB per Blob — within comfortable mobile-browser memory even on mid-tier devices (verify on device, Task 3). Server-side concatenation is **out** of MVP; multiple parts per attempt are first-class (`part_index`).
2. TUS resumable upload (`tus-js-client` against Supabase Storage resumable endpoint, private bucket `murph-videos`, path `attempts/{attempt_id}/part-{n}.{ext}`), chunk size 6 MB, parallel 1, retry backoff [0, 3 s, 10 s, 30 s, 60 s]. Progress UI with pause/resume; survives tab close (cursor in journal); 24 h TUS URL validity surfaced as "finish uploading within 24 h" countdown. Requires Supabase **Pro plan** (file size cap; set bucket cap 5 GB, global cap accordingly — billing note Section 14).
3. SHA-256 computed client-side via WebCrypto **streaming during assembly** (`crypto.subtle.digest` on the assembled buffer is memory-hostile at 1 GB — use incremental hashing lib or hash each chunk + Merkle-style combined hash; store scheme name with hash).
4. On all parts complete → `finalize-submission` edge function: verifies storage objects exist + sizes match journal, recomputes plausibility flags, assigns event, denormalizes profile fields, then sets tier: `honor` if `honor_capped` (treadmill, GPS-fail mode, storage-fail, integrity strikes — §5.2/§5.3/§5.6/§8.5), else `verified_pending`; sets `submitted_to_leaderboard=true` unless `INCOMPLETE_WORK` or block-severity flags; `status='submitted'`. Until finalize succeeds the attempt shows on *no* board (athlete sees own draft).
5. Keypoints JSONL (per segment, only when training consent) uploads after video, same pipeline, bucket `murph-derived`.

### 6.5 Storage & cost guardrails

720p@2 Mbps ≈ 900 MB/h; typical attempt 600–900 MB. Per-user cap: 3 verified submissions/day, 10 stored attempt videos (oldest auto-pruned after a 7-day in-app warning — `retention-sweep`; no email in MVP). Video retention: verified attempts 90 days post-decision then deleted (hash + keypoints + review record persist; board entry unaffected) — **except training-consented attempts, whose video is retained until consent revocation or deletion** so Phase-2/3 model training has raw footage (consent copy must say this, §9.2); rejected: 30 days (appeal window); drafts never finalized: 7 days. All in `retention-sweep` (pg_cron daily) — deletions are storage-object deletes + `attempt_videos.status='deleted'` tombstones. Retention numbers must match the consent copy verbatim (§9.2).

### 6.6 Assistive counting (browser)

`RepCounter` (existing, `src/exercises.js`) extended with per-exercise form gates mirroring the Python prototype's two-threshold hysteresis philosophy:

- **Pull-ups:** down = elbows > 160°; up = nose-y above wrist-line-y. Both required; else `norep:rom`.
- **Push-ups:** up = elbows > 160°; down = elbow angle < 90°. Body-line gate (shoulder–hip–ankle colinearity within 20°) advisory-only in MVP (vest occlusion makes it noisy) → `norep:bodyline` flag, still counted, reviewer decides.
- **Squats:** down = knee < 100°; up = knee > 165° (constants identical to Python `SquatCounter`; keep in shared `src/repStandards.js` with a JSON export the Python repo can import).

Every rep event journaled `{t, exercise, video_part, video_offset_ms, accepted, norep_reason, confidence}`. `pose_quality` per segment = mean fraction of the 12 body keypoints ≥ 0.3. Quality < 0.4 → HUD warns and AI count is displayed grey ("low confidence — reviewer will count").

### 6.7 PWA shell

`manifest.json` (standalone, portrait-primary but not locked), service worker: **cache-first for app shell only** (HTML/CSS/JS/model files — MoveNet weights ~3 MB cached after first load); network-only for Supabase REST/auth/storage; SW must **never** intercept TUS PATCH requests (scope or explicit pass-through). Recording works in a normal browser tab too — install is encouraged, not required.

---

## 7. Verification & review

### 7.1 States

Lifecycle per §6.1's canonical model: `submitted → in_review → needs_info ⇄ in_review → completed`. Decision writes tier: `verified` or `rejected` (rejection also clears `submitted_to_leaderboard`). `needs_info` → athlete responds (text only, MVP) → back to queue. Reject → one appeal (`is_appeal` review by a *different* reviewer; admin if only one reviewer exists). Any decision sets `locked_at`: athlete edits blocked (delete still allowed, §9.4).

### 7.2 Queue & claiming

Oldest-first; flagged attempts annotated, not prioritized (prevents reviewers cherry-picking drama). Claim sets `reviews.claimed_at` (row visible as locked to others); claims expire after 30 min of no decision. Reviewers cannot claim their own attempts (enforced in RLS + edge function).

### 7.3 Review protocol (the console enforces it)

Mandatory watch list, auto-assembled: session start (division/vest pan, 30 s), each segment's first 20 s, every AI-flagged no-rep moment (jump-to-timestamp), every `RECORDING_GAP` boundary, 3 random 30 s windows per exercise (seeded per attempt id — reviewer can't skip), final 60 s of calisthenics, run telemetry panel (paces, gaps, map if needed). Player: 1×/2×/4×/8×, frame-step, segment chapter bar, rep ledger sidebar with per-rep timestamps. Watched windows logged to `reviews.watched` (audit + appeal evidence). Expected review time: 8–12 min per attempt.

Decision options: **Verify** (optionally adjusting `verified_*` counts/division — adjustments require a note); **Reject** (reason from fixed taxonomy + free text: `missing_work` (>2% rep shortfall after adjustment — config `max_rep_shortfall_pct`), `standards` (systematic ROM failure), `discontinuity`, `wrong_division` (if athlete declines downgrade), `unreadable`, `integrity`); **Needs info**. Division downgrade offers (e.g., claimed unbroken but video shows partition) are athlete-confirmable without full re-review.

### 7.4 Access control

Videos: private bucket; reviewer/owner access via edge function `video-url` issuing 1 h signed URLs, logged (who/when/which attempt). No download UI (signed URL is streamable; a determined reviewer can save it — mitigation is the reviewer agreement, small trusted pool, and access logs, stated honestly in the privacy policy).

### 7.5 Labeled-data flywheel

Every decision yields, per segment: human-verified rep count + per-rep no-rep judgments (reviewer ticks the AI ledger: confirm/overturn each flagged rep — cheap UI, one tap each), athlete claim, AI count, pose quality. Export job (`export-labels`, admin-triggered): for **training-consented** attempts only → `murph-derived/labels/{attempt}/segment-{n}.json` + keypoints JSONL, schema versioned, designed to be consumed by the Murph Python repo's eval harness. Consent-revoked or deleted attempts are excluded at export time and prior exports pruned (9.2).

---

## 8. Leaderboard design & integrity

### 8.1 Divisions & filters

> **AMENDED 2026-08-01 — divisions removed.** No vest divisions, no treadmill
> recording path, no unbroken/partitioned split: there is one way to do a
> Murph, and everyone ranks on one scale. Only the demographic filters below
> survive. Vest/partition/treadmill language elsewhere in this spec is void;
> migration 018 removed them from the RPC and normalized existing rows.

Filters: sex (M/F; "prefer not" excluded from sex-filtered views, included in overall), age bracket (open/35-39/40-44/45-49/50-54/55+, frozen at submission from locked DOB), country.

### 8.2 Boards

All-time, rolling 30-day, and event boards (`events` rows; MVP seeds `founding-summer-2026` spanning launch→Sept 30, UTC window padded ±14 h to cover all local dates; `memorial-day-2027` created later). Best attempt per athlete per board.

### 8.3 Display integrity rules

Verified ✓ prominent; honor entries plain; "verified-only" toggle. Extraordinary unverified times get the neutral marker (6.3). Run map thumbnails only with `map_opt_in`. Sub-rx vest entries show actual weight chip.

### 8.4 Ties & ranking

Shared rank, count-skipping (`RANK()`); deterministic secondary order by finish timestamp for display stability only.

### 8.5 Multiple attempts / resubmission

Unlimited attempts; best counts. Rejected attempts never rank. A rejected athlete may submit a *new* attempt freely (rejection is about evidence, not punishment) — but `integrity` rejections set a profile-level `integrity_strike`; 2 strikes → all future submissions honor-capped pending admin review.

### 8.6 Abuse & moderation

Display-name profanity filter (wordlist, on write); report button on any entry → `entry_reports` → admin hide (`submitted_to_leaderboard=false` + reason) or ban (Supabase auth ban + entries hidden). Impersonation handled reactively via reports in MVP. Rate limits: 3 verified/day, 10 honor/day per user; signup requires email confirmation (Supabase default).

---

## 9. Trust, legal, consent — MVP-mandatory, not deferrable

> ⚠️ Everything in this section needs a startup-lawyer pass before public launch (half-day, per product review). Build it as spec'd so the lawyer edits copy, not architecture. Also personal: review your employment agreement / IP assignment re: fitness-leaderboard adjacency **before** this goes public. This spec is engineering guidance, not legal advice.

### 9.1 Age gate

DOB at signup; < 18 → account creation blocked with friendly copy. DOB locked after first leaderboard submission; later edits create `DOB_EDIT` flag + bracket recompute only via admin.

### 9.2 Consent framework (versioned ledger, `consents` table)

1. **TOS + Privacy** (signup, required): includes video license grant — non-exclusive, worldwide, royalty-free license to host, transcode, and display *to reviewers* for verification; **not** public display; survives until deletion.
2. **Training-data consent** (separate, optional, **default OFF**, presented at first verified submission and revisitable in Profile): *"Allow my workout videos and derived movement data (pose keypoints) to be used to improve [Product]'s automated verification models. Optional — verification works either way. Revocable anytime; revocation stops future use and removes your data from training sets built after revocation."* Keypoints are stored server-side **only** under this consent; otherwise they live and die on-device (assistive counts themselves — integers + flag timestamps — are operational data, retained as part of the attempt).
3. **Biometric posture (BIPA et al.):** pose keypoints may qualify as biometric identifiers in IL/TX/WA. Mitigations: explicit written-style consent (the checkbox + ledger row with version + timestamp = the record), published retention schedule (6.5, mirrored in policy), no sale/sharing, deletion rights honored within 30 days, processors listed (Supabase/AWS region pinned us-east). Counsel decides whether IL needs special handling at launch.
4. **Bystanders:** pre-flight copy: *"Position your camera to capture you, not others. By recording in a shared space you confirm you have any permission your gym requires."* Reviewer flag `BYSTANDER` routes to admin for proactive deletion of problem footage.
5. **Mic disclosure** in consent copy (audio recorded for verification context).

### 9.3 Video privacy

Videos are never public, never on the attempt page, never shared between athletes. Owner + reviewers only (7.4). This is a load-bearing trust promise — print it on the upload screen.

### 9.4 Deletion & export

- Delete attempt (any state): storage objects (video, keypoints, labels) deleted, GPS samples deleted, board row gone; review rows anonymized to `{decision, date}` for audit; if verified, the board entry disappears (athlete is warned).
- Delete account: Supabase cascade + storage sweep; display name on historical *aggregates* none in MVP (nothing aggregates names).
- Export: `export-my-data` edge function → JSON of profile, attempts, segments, consents, GPS (own data; signed URL bundle). Ship in MVP — it's cheap and GDPR/CCPA-shaped.
- All deletion paths are jobs in `retention-sweep` machinery (idempotent, logged), not best-effort client calls.

---

## 10. Edge case matrix (consolidated)

Cases already specified inline: capture interruptions (5.6), GPS (5.3), upload (6.4), plausibility (6.3), review races (7.2), appeals (7.1/8.5), moderation (8.6), deletion (9.4). Additional cases with owners:

| # | Case | Handling |
|---|---|---|
| E1 | Athlete starts session, abandons silently | `draft` auto-expires in 7 d (journal + any uploaded parts purged) |
| E2 | Two devices, same account, simultaneous sessions | `session-event` start rejects if an `in_progress` attempt < 24 h old exists (matches the 24 h resumability window, §5.6); UI offers resume-or-abandon |
| E3 | Clock skew makes client finish < start | Server timestamps canonical; nonsensical client values ignored, `CLOCK_DRIFT` |
| E4 | Daylight-saving transition mid-attempt | All math on UTC + monotonic offsets; immune by construction |
| E5 | Event window boundary (started 23:50, finished 00:40 next day) | Event assignment uses `server_started_at` |
| E6 | Athlete in country where Memorial Day means nothing | Boards are global; event names are just windows; rolling-30d and all-time carry non-US engagement |
| E7 | km-preferring athlete | Display conversion only; storage metric; "1.61 km to go" cues |
| E8 | Same athlete, honor + verified entries | Best-ranked wins per board; if equal times, verified shown |
| E9 | Reviewer is the athlete's only available reviewer (cold start) | Admin (Nick) reviews; conflict rule only blocks own attempts |
| E10 | Athlete disputes verified-but-adjusted count | Adjustments are visible with reviewer note; formal appeals exist for rejections only (§7.1) — adjustment disputes go through report → admin re-check |
| E11 | Video plays in Chrome but not Safari review (codec) | Console uses `<video>` with original MIME; webm-in-Safari gap → transcode job is **out** of MVP; reviewer uses Chrome (staff-controlled environment), documented |
| E12 | IndexedDB quota eviction between session and upload (iOS 7-day ITP eviction of unused sites) | Upload nag notification in-app at 12 h/20 h; journal marks `EVICTION_RISK` after 24 h; docs tell athletes to finish upload same day |
| E13 | Athlete records in landscape, phone auto-rotates mid-set | Orientation changes logged; player handles rotation metadata; framing check re-prompts if coverage drops |
| E14 | getUserMedia gives 60 fps or odd resolution | Constrain via `applyConstraints`; record actual settings into `attempt_videos` |
| E15 | Athlete legitimately does extra reps (insurance reps) | Fine — counts cap at targets for completion; extras visible in ledger, no penalty |
| E16 | Vest weight in kg | Input accepts kg, stored as lb, division rule evaluated post-conversion |
| E17 | Sex field vs vest standard (M/F standards) | Vest Rx threshold follows athlete's declared sex; "prefer not" must pick a vest standard explicitly to enter a vest division |
| E18 | Supabase outage mid-workout | Session is fully offline-capable until upload; honor logs queue-and-retry |
| E19 | Model files fail to load (CDN) at session start | Pre-flight blocks verified start; offer honor; SW-cached after first success |
| E20 | User on Firefox/desktop tries to record | Capability gate at pre-flight (touch + camera + wake-lock probe); desktop gets view-only + honor log |

---

## 11. Device & browser constraints (build-time verification list)

1. **iOS Safari 17+:** MediaRecorder → `video/mp4;codecs=avc1` ✓; Wake Lock ✓ (16.4+); `watchPosition` foreground-only → screen-on run mode is a hard requirement; Battery API absent → self-attest; storage quota generous but ITP eviction risk (E12).
2. **Android Chrome 120+:** webm vp9; wake lock ✓; Battery API ✓.
3. **Verify on real devices before beta (Task 3 QA script):** 45-min continuous MediaRecorder stability per device class; IndexedDB sustained write throughput during recording; blob assembly memory at 900 MB; TUS resume across airplane-mode toggles; wake-lock survival through low-power mode (iOS LPM throttles aggressively — pre-flight warns if LPM detected via `getBattery` absence heuristics/`devicePixelRatio` tricks are unreliable → just copy-warn all iOS users).
4. **Capacitor escape hatch:** if any of (recording stability, wake lock, eviction) fails the QA bar, the same codebase wraps in Capacitor with native plugins for camera/GPS/background — the session engine's journal/upload architecture is deliberately storage-agnostic to permit this without redesign.

---

## 12. Architecture & repo plan

### 12.1 Entry points

- `index.html` → **becomes the Murph app** (leaderboard home + session + profile). Current 89 KB uTrain index moves to `legacy/utrain-index.html` (reachable, unlinked).
- `review.html` → review console (role-gated client-side *and* RLS-gated server-side).
- `training.html`, `garmin.html`, `week-at-a-glance.html`, `pose-viewer.html` → moved under `legacy/`, removed from nav and deploy manifest.

### 12.2 New/changed modules (vanilla ES6, repo conventions: camelCase modules, PascalCase classes, UPPER_SNAKE constants)

```
src/sessionEngine.js    // extends MurphAttempt: phases + journal + server events
src/journal.js          // IndexedDB layer (attempt header, events, gps, chunks, cursor)
src/gpsTracker.js       // watchPosition wrapper, filtering, haversine, leg logic, cues
src/videoRecorder.js    // MediaRecorder mgmt, parts, timeslice→journal, codec probe
src/uploadManager.js    // assembly, incremental hash, tus-js-client, resume UI
src/repStandards.js     // shared thresholds (JSON-exportable for Python repo)
src/segmentLedger.js    // tap-to-switch UI state + AI rep event capture
src/preflight.js        // checklist engine (Section 5.2)
src/divisions.js        // division rules, vest standards, bracket computation
src/plausibility.js     // AUTHORITATIVE flag registry (codes+severities, §6.3) + display helpers
src/brand.js            // BRAND constant (§14.6)
src/consentCopy.js      // versioned consent strings (lawyer edits this one file)
src/consent.js          // consent ledger client, gate components
src/leaderboard2.js     // board UI v2 (filters, badges, pagination)
src/attemptDetail.js    // public attempt page
src/quickLog.js         // honor-tier form
src/reviewConsole.js    // queue, claim, player, protocol enforcer, decisions
src/adminPanel.js       // config, moderation, events, reviewers
supabase/migrations/013_murph_v2.sql
supabase/functions/session-event/      // server timestamps
supabase/functions/finalize-submission/
supabase/functions/video-url/          // signed URLs + access log
supabase/functions/review-action/      // claim/decide/appeal (validates protocol)
supabase/functions/delete-attempt/  + export-my-data/  + retention-sweep/ (pg_cron)
supabase/functions/export-labels/      // §7.5 flywheel export (admin-only)
```

Reused unchanged: `pose.js`, `classifier.js`, `poseData.js`, `exercises.js` (extended), `auth.js`/`authUI.js`, `supabase.js`, `tokens.css`. `murphData.js` grows v2 CRUD; `murph.js` evolves into/feeds `sessionEngine.js` (keep the event-emitter pattern and localStorage→IndexedDB migration of the recovery key).

### 12.3 Testing

Vitest units: gpsTracker filtering/haversine/leg-interpolation (synthetic tracks incl. teleport, gap, under-distance); repStandards gates (mirror the Python repo's test vectors — port `test_squats.py` cases 1:1); journal recovery (kill/resume scenarios); plausibility flag computation; divisions/brackets; uploadManager resume cursor math. Edge functions: deno tests for finalize + review-action authorization matrix. Manual QA scripts live in `MURPH-EXECUTION-PLAN.md` Task 3.

### 12.4 Deploy & ops

GitHub Pages stays (static); Supabase Pro plan required before first verified upload (storage caps + TUS) — **billing action item**. pg_cron for sweeps. Access logs for `video-url` kept 1 year. Custom domain + product name final decision can land post-MVP (code uses "Murph" placeholders behind one `BRAND` constant).

---

## 13. Success criteria (summer beta)

- ≥ 25 verified submissions completing the full pipeline (record→upload→review→board) with < 10% requiring `needs_info`.
- ≥ 70% of started verified sessions reach successful upload — instrumented via a `funnel_events` table (migration `014_funnel.sql`, Task 3: preflight pass/fail+reason, phase transitions, upload start/resume/complete/abandon, decisions; no third-party analytics).
- Median review time ≤ 12 min; AI-vs-verified rep delta ≤ 3% on pose_quality ≥ 0.6 segments (this is the Phase-2 go/no-go metric).
- Zero involuntary public video exposure (standing requirement).
- ≥ 100 labeled segments exported and consumable by the Python eval harness.

## 14. Risks & open questions

1. **iOS long-recording stability** is the existential technical risk → Task 3 QA gate before any public beta; Capacitor hatch pre-planned.
2. **Supabase storage cost** at scale (~$0.02/GB-mo + egress on review streaming): fine for beta; R2-behind-adapter migration is the noted path if video volume grows 100×.
3. **Will people film an hour?** The bet itself. Honor tier guarantees the board isn't empty while we learn.
4. **Single-reviewer bottleneck (Nick):** 10 verified/day ≈ 2 h reviewing. Acceptable for beta; recruit 2–3 judges before any promotion push.
5. **Employment/IP cleanliness** (Strava strategy role): personal legal review before public launch. Not an engineering item; it gates GTM, not the build.
6. **Name/brand:** "Murph" alone is likely contested space (memorial foundation sensitivities — consider partnering/donation angle rather than squatting the name). `BRAND` constant keeps this cheap to change.

## 15. Out of scope (MVP) — explicit, to keep Claude Code honest

Strava API (prohibited, permanently for this use); AI-authoritative judging; server-side pose inference; VideoMAE segmentation; other WODs; teams/partner/relay; native apps & app stores; community review/voting; appeals beyond one; face blurring; treadmill verification; Garmin/HealthKit ingestion; live spectating; comments/social; push notifications; email digests; payments; i18n beyond unit display; under-18 accounts; transcoding pipeline; perceptual video dedup (hash-only in MVP).
