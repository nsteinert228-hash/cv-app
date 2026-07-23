# MURPH — Claude Code Execution Plan

Companion to `MURPH-MVP-SPEC.md` (the spec is the source of truth; section references below point into it). Three long-horizon tasks, run in order. Each is written to be pasted into Claude Code as a single session brief; each ends with verification gates that must pass before starting the next.

**Operating rules for every task:**

- Read `MURPH-MVP-SPEC.md` in full before writing code. Read the files listed in "Read first" before touching them.
- This repo has no build system. Vanilla ES6 modules, no bundler, no framework. Do not introduce one. The only permitted new runtime dependency is `tus-js-client` (vendored or CDN-pinned). Dev deps: Vitest + `fake-indexeddb` (tests only).
- Conventions: camelCase modules/functions, PascalCase classes, UPPER_SNAKE_CASE constants, design tokens from `src/tokens.css` (dark theme, accent `#C8FF00`). Match the existing event-emitter + renderer patterns in `src/murph.js` / `src/murphUI.js`.
- Migrations are additive only. Never edit `supabase/migrations/001–012`. New work goes in `013_murph_v2.sql` (+ `014…` if needed).
- Never make bucket `murph-videos` public. Never add a public SELECT policy to `attempt_videos`, `gps_tracks.samples`, or `user_profiles`. (Spec §6.1, §9.3 — load-bearing trust promises.)
- No Strava API calls, SDKs, or data — anywhere, ever (Spec §1 decision 4).
- Commit in coherent increments with descriptive messages; run `npm test` before each commit; leave the repo green.
- When the spec is silent, prefer the boring option and leave a `// SPEC-GAP:` comment plus a line in `SPEC-GAPS.md` rather than inventing product behavior.

---

## TASK 1 — The Pivot + Session Engine + Honor Board

**Mission:** Turn this repo from uTrain into the Murph product shell, ship the schema v2, build the complete recording session engine (GPS runs + recorded calisthenics + assistive counting + local journal + resumable upload), and a working leaderboard with the honor-tier path end-to-end. After this task a single athlete can record a full verified-pending Murph and see honor entries ranked on the public board. Review tooling is Task 2.

**Read first:** `MURPH-MVP-SPEC.md` (all), `src/murph.js`, `src/murphCamera.js`, `src/murphData.js`, `src/murphUI.js`, `src/murphLeaderboard.js`, `src/exercises.js`, `src/pose.js`, `src/classifier.js`, `src/config.js`, `src/auth.js`, `src/supabase.js`, `supabase/migrations/009_murph_competition.sql`, `package.json`, one of the existing `tests/` suites for style.

### 1.1 Repo pivot (Spec §12.1, §12.4)

- Create `legacy/`; move `training.html`, `garmin.html`, `week-at-a-glance.html`, and the current `index.html` (as `legacy/utrain-index.html`) into it. Fix any relative paths so legacy pages still load if opened directly, but remove them from nav and from the deploy workflow if it enumerates files.
- New `index.html`: Murph app shell — leaderboard home, auth, "Record Murph" and "Log a time" CTAs, My Attempts, Profile. Reuse `tokens.css`/`styles.css`; extract uTrain-specific styles to `legacy/` rather than carrying them.
- Introduce `src/brand.js` exporting `BRAND = 'Murph'` (Spec §14.6); all user-visible product naming goes through it.
- Add `manifest.json` + `sw.js` per Spec §6.7: cache-first app shell + MoveNet model files; network-only Supabase; **must not intercept TUS uploads** (scope the SW or early-return on the storage upload path). Test that a hard-refresh with SW active still gets fresh `index.html` within one reload cycle (use versioned cache name).
- Legacy modules (trainingDashboard, seasonManager, planBuilder, etc. — see Spec §2.1 shelve list) stay in `src/` untouched but unimported by the new shell. Do not delete; do not refactor.

### 1.2 Schema v2 (Spec §6.1, §6.2)

- Write `supabase/migrations/013_murph_v2.sql` exactly per Spec §6.1: new columns, **10 new tables** (events, attempt_segments, attempt_videos, gps_tracks, reviews, reviewers, consents, app_config, entry_reports, video_access_log), the index block (including dropping 009's stale `idx_murph_leaderboard`), the **status-domain widening + legacy-row normalization**, replacing the 009 public-SELECT policy on `murph_attempts` with the tier-aware one, dropping public-read on `user_profiles` + new profile columns (incl. `integrity_strikes`), reviewer-role RLS helper (`EXISTS (SELECT 1 FROM reviewers …)`); seed rows: `app_config` defaults (Spec §6.3 table) and the `founding-summer-2026` event (UTC window padded ±14 h, ends Sept 30).
- `get_leaderboard` RPC per Spec §6.2 (best-per-user, RANK ties, filters incl. country, verified_only, pagination; visibility comes from RLS alone).
- **Replace** `supabase-schema.sql`: the current file is stale (only the original workout_entries tracker schema, predates migrations 001–012) — regenerate it as a full post-013 reference schema.
- Deprecate the old `murph-match-miles` and `murph-leaderboard` edge functions: remove the `matchMiles()`/`triggerGarminSync()` call paths and point `getLeaderboard()` at the new RPC; remove both functions from any deploy script (leave code in git history).
- Migration must be runnable on a fresh project AND on the existing one. Use proper idempotency guards throughout (`IF NOT EXISTS` / `CREATE OR REPLACE` / guarded `DO $$` blocks) — note 009 is *inconsistent* about this; do better, don't copy it.

### 1.3 Session engine (Spec §5 — the heart of the task)

Build the modules from Spec §12.2: `journal.js`, `sessionEngine.js`, `gpsTracker.js`, `videoRecorder.js`, `segmentLedger.js`, `preflight.js`, `repStandards.js`, `uploadManager.js`, plus session UI screens.

Implementation order (each step leaves tests green):

1. **`journal.js`** — IndexedDB (`murph-session` db) with object stores: `attempt`, `events`, `gps`, `segments`, `repEvents`, `chunks`, `uploadCursor` (Spec §5.7). API: append-only writes, cursor reads, `recover()` returning a resumable session snapshot, `purge(attemptId)`. Unit-test with `fake-indexeddb` covering crash-recovery scenarios from Spec §5.6 (mid-run, mid-recording) and §5.7/§6.4 (mid-upload cursor resume).
2. **`repStandards.js`** — thresholds per Spec §6.6, exported as both ES module constants and a `STANDARDS_JSON` blob. Port the Python repo's `test_squats.py` cases 1:1 into `tests/repStandards.test.js` (sequences [170,90,170]→1 rep; half-depth [170,120,170]→0; partial extension [170,80,140]→0 leaves state down; None/null frames; invalid thresholds throw).
3. **Extend `exercises.js` RepCounter** with form gates + no-rep event emission per Spec §6.6 (pull-up nose/wrist line, push-up elbow gates with advisory bodyline, squat = repStandards constants). Every accepted/rejected rep emits `{t, exercise, accepted, norep_reason, confidence}` to a callback (segmentLedger journals it).
4. **`gpsTracker.js`** — per Spec §5.3: watchPosition wrapper, accuracy/speed filtering, haversine accumulation, leg completion at 1609.34 m with crossing interpolation, gap/teleport/manual-end flags, 0.25 mi audio cues (Web Audio, pre-unlocked), wake-lock acquisition + `visibilitychange` re-acquire. Pure logic (filtering, distance, interpolation, flags) must be a separate testable function layer fed synthetic sample arrays — unit-test the Spec §12.3 scenarios: teleport rejection, gap flagging, under/over-distance, drift.
5. **`videoRecorder.js`** — codec probe, MediaRecorder lifecycle, `timeslice=10000` → journal chunks with `{part, seq, blob}`, part-rollover on recorder error/resume (Spec §5.6), storage-pressure downshift (Spec §5.6 storage row), `applyConstraints` to 1280×720@24–30, settings recorded. Keep `murphCamera.js`'s detector-sharing pattern: detection samples a downscaled offscreen canvas ≤15 fps, recorder gets the raw stream (Spec §5.4).
6. **`preflight.js`** — checklist engine per Spec §5.2 table, each check a composable `{id, run(), onFail}` returning pass/warn/block; UI renders the list with live statuses. Includes framing check (3 s of 17 keypoints ≥0.3), GPS first-fix gate, vest pan capture (writes a marker event so the review console can find it), division declaration, consent confirmation (reads `consents` ledger), treadmill branch → honor-cap per Spec §5.3.
7. **`sessionEngine.js`** — evolve `MurphAttempt`: same event-emitter shape, phases per Spec §5 (setup → run1 → transition1 → calisthenics → transition2 → run2 → finish), master timer on `performance.now()`, every transition journaled + POSTed to `session-event` edge function, offline queue + `OFFLINE_EVENTS`/`CLOCK_DRIFT` flags (Spec §5.1), recovery via `journal.recover()` replacing the old localStorage key (migrate: if `utrain-murph-active` exists, offer abandon), E2 duplicate-session guard handled by `session-event` response.
8. **`segmentLedger.js`** — tap-to-switch segments (pullups/pushups/squats/rest), video part+offset stamping, KNN disagreement hint (≥10 s, Spec §5.4), per-segment pose_quality accumulation, rep-event journaling, targets/HUD state (counts vs 100/200/300, grey low-confidence display <0.4 quality).
9. **`uploadManager.js`** — per Spec §6.4: parts are force-rolled at 500 MB during recording (videoRecorder enforces; assembly via `new Blob(chunkArray)` therefore never exceeds 500 MB), incremental SHA-256 (hash each 10 s chunk, then hash the concatenation of chunk digests; store `hash_scheme='chunked-sha256-v1'` in `attempt_videos.hash_scheme`, combined hash in `murph_attempts.video_sha256`), tus-js-client upload to `murph-videos/attempts/{attempt_id}/part-{n}.{ext}` (6 MB chunks, retry backoff per spec), pause/resume UI, cursor persistence, 24 h countdown, then keypoints JSONL upload when training-consented, then call `finalize-submission`.
10. **Session UI** — phase screens per Spec §4.3/§5: run mode (dimmed, huge timer/distance/pace), calisthenics HUD (segment buttons, counts, warnings, skeleton overlay reusing `pose.js` drawing), transitions, finish/summary with claimed-count adjustment + reason capture (Spec §5.5), submit → upload progress screen. Battery/storage warnings at thresholds (Spec §5.4).

### 1.4 Edge functions, round 1 (Spec §12.2 list)

- `session-event`: records server timestamps for start/transition/finish; rejects duplicate in-progress sessions (E2); returns server time for drift computation.
- `finalize-submission`: per Spec §6.4 step 4 + plausibility engine §6.3 (read thresholds from `app_config`), event assignment (E5: by `server_started_at`), profile denormalization (division/sex/bracket/country/display-name snapshot, DOB lock on first submission), duplicate `video_sha256` check, tier computation honoring `honor_capped`, status/visibility per the §6.1 lifecycle model. Deno tests for the authorization matrix and flag computations.
- `src/plausibility.js`: the authoritative flag registry (codes + severities per Spec §6.3), shared by finalize logic and client display.
- `delete-attempt` + `export-my-data` + `retention-sweep` (pg_cron daily) per Spec §6.5/§9.4. Honor the retention numbers exactly (90/30/7 days).

### 1.5 Honor path + Leaderboard v2 (Spec §4.4, §4.1, §8)

- `quickLog.js`: form with hard validation (15:00–6:00:00, ≤30 days, 24 h edit window then locked), division fields incl. kg→lb (E16), writes tier='honor'.
- `leaderboard2.js` + `attemptDetail.js`: board UI per Spec §4.1/§8 (filters incl. country, ✓/pending badges, neutral extraordinary-time marker, pagination via RPC, ties display, map thumbnail only when opted in — map rendering itself can be a static polyline-on-canvas, no map SDK), public attempt page per §4.2 (no video, ever). Accessibility floor per §4.1.
- `divisions.js` + profile updates: vest standards (E17), brackets, DOB lock, profanity wordlist on display names, units preference.
- `consent.js` + Profile consent management per Spec §9.2 (ledger writes, versioned strings in one `src/consentCopy.js` file for the lawyer to edit).

### 1.6 Task 1 verification gate (all must pass)

1. `npm test` green; new suites: journal recovery, repStandards (incl. ported Python vectors), gpsTracker synthetic tracks, plausibility mirror, divisions, uploadManager cursor math.
2. Fresh `supabase db reset` applies 001→013 cleanly; RLS proven by tests or a documented manual matrix: anonymous can read public board rows only; owner CRUD own; no public access to videos/gps-samples/profiles.
3. Manual desktop-browser run-through with mocked GPS (provide `gpsTracker` dev hook injecting synthetic samples) and real webcam: full session → upload → `verified_pending` row visible in DB with correct flags; kill the tab mid-calisthenics and recover (RECORDING_GAP flagged, new part created); honor log appears ranked correctly among seeded fixtures.
4. Lighthouse PWA installability passes; SW does not break TUS (verified by an upload with SW active).
5. `SPEC-GAPS.md` lists every deviation; README updated with new dev-run instructions.

---

## TASK 2 — Verification: Review Console, Flags, Flywheel

**Mission:** Everything that turns `verified_pending` into a trustworthy ✓: the role-gated review console with enforced watch protocol, signed-URL video access with logging, decisions/appeals/locking, moderation + reports + admin panel, and the labeled-data export that feeds the Python repo. After this task the full loop record→upload→review→verified-on-board works with two test accounts, and a labels export validates against the eval harness format.

**Read first:** `MURPH-MVP-SPEC.md` §7, §8, §9, §6.1 (reviews/reviewers/entry_reports/consents DDL), Task 1's resulting modules (`uploadManager.js`, `segmentLedger.js`, `journal.js`), `supabase/functions/finalize-submission/`.

### 2.1 Review console (`review.html` + `src/reviewConsole.js`) — Spec §7

- Queue: oldest-first, flag chips visible, claim/expiry (30 min) via `review-action` edge function; cannot claim own (RLS + function check).
- Player: original-MIME `<video>` with signed URL from `video-url` function (1 h, logged), speed controls 1×–8×, frame-step, chapter bar from `attempt_segments`, rep-ledger sidebar (per-rep timestamps, AI flags) with one-tap confirm/overturn per flagged rep (Spec §7.5).
- Protocol enforcement: auto-assembled mandatory watch list per Spec §7.3 (seeded RNG from attempt id for the random windows), progress checklist, decisions disabled until list complete; watched windows logged to `reviews.watched`.
- Decisions per Spec §7.3: verify (with adjustments + required note), reject (taxonomy + free text, `max_rep_shortfall_pct` config governs `missing_work`), needs_info (athlete text response loop), division-downgrade offer flow. Decision sets `locked_at`, writes `verified_*`, recomputes board eligibility. One appeal to a different reviewer (admin fallback, E9/E10).
- Run telemetry panel: leg paces, gaps, flags, full map (reviewers always see it; public/owner map visibility follows Spec §4.2/§8.3 opt-in).

### 2.2 Edge functions, round 2

- `video-url`: owner-or-reviewer check, signed URL, append `video_access_log` row (table ships in 013 per Spec §6.1; admin-only RLS, 1-year retention).
- `review-action`: claim (with expiry semantics), decide (validates protocol completion server-side: watched-windows payload must cover the mandatory list), appeal routing, needs-info messaging. Deno tests: full authorization matrix (athlete/judge/admin/anon × each action), claim races (two judges claim concurrently → one wins), expiry reclaim.
- `export-labels` (admin-only): per Spec §7.5 — training-consented attempts only, schema-versioned JSON per segment + keypoints JSONL paths, exclusion of revoked/deleted, pruning of prior exports for newly-revoked users.

### 2.3 Moderation & admin (`src/adminPanel.js`) — Spec §8.6, §4.8

Reports (button on entries → `entry_reports`), admin hide/ban, integrity strikes (2 → honor-cap future submissions), reviewer management, `app_config` threshold editor with audit timestamps, events CRUD.

### 2.4 Flywheel handshake with the Python repo

Document the export schema in `docs/labels-format.md` (versioned). Write a small fixture: one synthetic exported segment + a Python-readable checklist showing how `~/Documents/ClaudeCode/Murph`'s eval harness would consume it (do not modify the Python repo from this task; just guarantee format compatibility — field names for per-rep events match `repStandards.js` emission schema).

### 2.5 Task 2 verification gate

1. Two-account end-to-end on staging: athlete records (mock GPS) + uploads; judge claims, protocol-completes, verifies with one adjusted count; board shows ✓ with adjusted reps; athlete sees adjustment note; appeal path exercised once (reject→appeal→second reviewer).
2. Authorization matrix tests green (anon/athlete/judge/admin against video-url, review-action, export-labels).
3. needs_info round-trip; claim race test; claim expiry test.
4. Deletion while in_review: attempt deleted by athlete → review row anonymized, storage objects gone (verify in storage), queue entry vanishes.
5. `export-labels` output validates against `docs/labels-format.md` and the fixture parses with a 20-line Python snippet included in the doc.
6. Zero paths render a video element on any public page (grep + manual check).

---

## TASK 3 — Device Hardening + Beta Readiness (run after real-device QA hardware is in hand)

**Mission:** Convert the desktop-proven build into something trusted on real phones, instrument the funnel, and make the launch call (PWA vs Capacitor hatch). Smaller code surface, heavy QA discipline.

### 3.1 Real-device QA script (execute and record results in `QA-RESULTS.md`)

Per device (minimum: 1 recent iPhone/Safari, 1 mid-tier Android/Chrome): 45-min continuous recording stability (artifact: full attempt video parts intact); IndexedDB write throughput during recording (no dropped chunks — journal seq audit); blob assembly + hash at ~900 MB (peak-memory observation; if it dies → enable 500 MB part-cap fallback, retest); TUS resume across airplane-mode toggle and app relaunch; wake-lock through a full mocked-GPS run incl. Low Power Mode on iOS; thermal behavior (detection fps log over 30 min); BT-earbud connect mid-recording (part rollover works); permission-revocation recovery flows; orientation rotation (E13). Each scenario maps to a Spec §5.6/§10/§11 row — record pass/fail + flags produced.

### 3.2 Instrumentation & funnel (Spec §13)

Lightweight event logging to a `funnel_events` table (migration `014_funnel.sql`, per Spec §13; no third-party analytics in MVP): preflight_start/pass/fail(reason), phase transitions, upload start/resume/complete/abandon, submit, review decision latency. Build the §13 success-criteria queries as a SQL file (`docs/metrics.sql`) + a tiny admin metrics view.

### 3.3 Hardening punch list

Rate limits enforced server-side (3 verified/day, 10 honor/day); email-confirmation gate verified; profanity wordlist sanity pass; `EVICTION_RISK` nag surfaces (E12); error states for every edge function failure (user-readable, retryable); 404/empty states; accessibility pass on the two highest-traffic screens (board, session HUD): contrast (the lime-on-dark accent), touch targets ≥ 44 px, screen-reader labels on timer/counts.

### 3.4 Launch decision memo

Write `LAUNCH-READINESS.md`: QA matrix results, the PWA-vs-Capacitor call with evidence (Spec §11.4 criteria), Supabase Pro billing confirmation, retention/consent copy ↔ implementation diff check (numbers must match verbatim), the §14 risk list re-scored, and the go/no-go recommendation for inviting the first external athletes.

### 3.5 Task 3 verification gate

QA matrix complete with zero unmitigated capture-loss scenarios; funnel events visible end-to-end for one fresh attempt; success-criteria queries return sane values on staging data; LAUNCH-READINESS.md written.

---

## Sequencing notes

- Task 1 is the long pole (schema + engine + board): expect the longest session; commit-per-subsection (1.1 → 1.5) keeps it resumable.
- Task 2 depends on Task 1's schema and upload artifacts; do not parallelize.
- Task 3 needs physical devices — schedule around hardware availability; everything before it is desktop-verifiable.
- Human action items outside Claude Code (from Spec): Supabase Pro upgrade (before first real upload), lawyer pass on consent/privacy copy (§9, before public beta), employment-agreement review (§14.5, before GTM), brand decision (§14.6, anytime — one constant).
