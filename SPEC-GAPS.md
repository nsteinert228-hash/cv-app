# SPEC-GAPS

Every deviation from `MURPH-MVP-SPEC.md` / `MURPH-EXECUTION-PLAN.md`, with rationale.
When the spec is silent, the boring option was chosen and recorded here (per the
operating rules). Each entry is also marked with a `// SPEC-GAP:` comment at the
relevant code site.

## Task 1

### 1.1 Repo pivot

- **New shell stylesheet, not a split of `styles.css`.** The spec says "Reuse
  `tokens.css`/`styles.css`; extract uTrain-specific styles to `legacy/`."
  `styles.css` (84 KB) interleaves the shared design system with uTrain-specific
  rules; surgically splitting it is high-risk and the legacy pages still need it.
  Chosen: the new shell links `tokens.css` + a fresh `src/murphApp.css`; legacy
  pages keep `styles.css`. Net effect matches intent — no uTrain-specific styles
  are carried into the new shell.
- **`pose-viewer.html` also moved to `legacy/`.** Task 1.1 names three HTML files;
  Spec §12.1 additionally lists `pose-viewer.html` as legacy. Moved it too for
  consistency (it is self-contained — no path fixes needed).
- **18+ age gate at signup deferred to §1.5.** Spec §9.1 requires a DOB/18+ gate
  at account creation. The shell's basic email/password auth lands in 1.1; the
  DOB capture + age gate is built with the profile/divisions/consent work in 1.5.
  Marked `// SPEC-GAP §9.1` in `src/murphApp.js`.
- **Pre-existing red tests fixed (scaffolding only).** `tests/seasonData.test.js`
  and `tests/classifier.test.js` were already failing at HEAD (legacy code had
  drifted: `getActiveSeason` now calls `auth.getUser()` and a double `.eq()`
  filter; `POSE_DATA` grew pull-up classes for Murph). Fixed the **test mocks /
  assertions** to match current reality so `npm test` is green before commits.
  No legacy `src/` module was modified (honoring "do not refactor legacy").

### 1.2 Schema v2

- **Fixed the spec's status-migration ordering.** Spec §6.1 lists the re-ADD of
  the widened `status` CHECK *before* the legacy `UPDATE`. That order fails on a
  DB with any 009-era `status='verified'` row (it violates the new domain at ADD
  time). 013 does drop → normalize → re-add instead. Marked in the migration.
- **Helper functions defined after `reviewers`, not at the top.** SQL-language
  function bodies are validated eagerly, so `is_reviewer()`/`is_admin()` cannot
  forward-reference the `reviewers` table. Moved their definitions below it.
- **`get_attempt_map` RPC added (not in §6.1 DDL).** §4.2/§8.3 require a public
  map thumbnail *only when `map_opt_in`*, but §6.1 forbids a public SELECT policy
  on `gps_tracks.samples`. Resolved with a `SECURITY DEFINER` RPC that returns a
  leg's samples only for owner/reviewer or a public opted-in attempt — no public
  table policy, promise intact.
- **Migration chain needs a pre-migration baseline to run from zero.** 003 ALTERs
  `user_preferences`, which only ever existed in the original (pre-migration)
  `supabase-schema.sql` — not in any migration. So a true from-zero apply needs
  `workout_entries`/`user_preferences` first. This predates 013; `scripts/
  validate-migrations.sh` seeds that baseline (as the real project's history did)
  before 001. Documented; not fixable without editing 001–012.
- **`supabase-schema.sql` is a generated pg_dump**, not hand-written — the most
  faithful "full post-013 reference". Regenerate via `validate-migrations.sh --dump`.
- **Edge-function deprecation is client-side only.** No CI/deploy script
  enumerates edge functions (Pages deploy is static; functions are deployed
  manually), so "remove from deploy script" was already satisfied. Cut the
  `getLeaderboard`→`murph-leaderboard` and `matchMiles`/`triggerGarminSync` call
  paths; added `DEPRECATED.md` to both function dirs (code stays in git history).

### 1.3 Session engine

- **`sessionUI._fetchConsents()` is a stub** returning TOS + video-license =
  accepted for any authed user. The real `consents`-ledger read lands with
  `consent.js` in 1.5; wired here then. Marked in code.
- **Dev GPS hook.** `window.__murphDevGps` makes preflight report a good fix and
  surfaces an "Auto-run the mile" button in run mode that injects a synthetic
  northbound mile (gate item #3 — exercises the full flow on desktop without
  real GPS). Production uses `navigator.geolocation` via `GpsTracker`.
- **Session UI is desktop-functional, not device-hardened.** Real 45-min
  recording stability, blob assembly at ~900 MB, wake-lock survival, and TUS
  resume across airplane-mode are Task 3 (real-device QA) — out of Task 1 scope.
- **rep-event journaling is fire-and-forget with `flush()`.** `SegmentLedger`
  updates the HUD synchronously and backgrounds the IndexedDB write; `endSegment`
  awaits a flush so events are durable before a segment closes.
- **`finalize-submission` / `session-event` are called by the client now**
  (`murphData.sessionEvent/finalizeSubmission`); the functions themselves ship
  in 1.4. Until deployed, a live session falls back to monotonic timing +
  OFFLINE_EVENTS (engine already handles this).

### 1.4 Edge functions

- **finalize decision logic lives in `src/finalizeLogic.js`**, imported by both
  the Deno function (`../../../src/finalizeLogic.js`) and vitest — single source
  of truth, fully unit-tested without Deno. A `finalizeLogic_test.ts` mirrors it
  in the Deno runtime (proves the src/ modules import under Deno). Relies on the
  Supabase CLI bundling relative imports outside the function dir (standard).
- **Deno isn't installed in the Task-1 env.** Flag/tier/visibility/event-
  assignment logic is verified via vitest (`finalizeLogic`/`plausibility`). The
  full edge-function authorization matrix (anon/athlete/other-owner/judge/admin)
  is exercised in Task 2's two-account staging gate — it needs a live Supabase.
- **delete-attempt tombstones, not hard-deletes.** `reviews.attempt_id` is
  `ON DELETE CASCADE`, but §9.4 wants anonymized review audit to survive. So
  delete clears storage/GPS/segments + PII and flips the attempt off the board
  (status=abandoned, locked) while anonymizing reviews — the row persists as an
  audit husk. Account deletion (full cascade) is a separate later path.
- **export-my-data returns inline JSON** (profile/attempts/segments/GPS/consents
  + video *metadata*, never the video) rather than a signed-URL file bundle —
  simpler, equally GDPR/CCPA-shaped for MVP.
- **retention-sweep scheduling (014) is operator-configured + guarded.** Needs
  `app.functions_base_url` + a Vault `service_role_key`; on a DB without
  pg_cron/pg_net (the local harness) it's a NOTICE no-op so the chain stays
  clean. Retention numbers (90/30/7) are centralized in `_shared/retention.ts`
  to match the consent copy verbatim.
- **session-event** stores only `server_started_at`/`server_finished_at`
  (no per-transition table until `funnel_events`, Task 3); returns `server_time`
  on every call for drift, and guards E2 duplicate in-progress sessions.

### 1.5 Honor path + leaderboard

- **Signup consent + 18+ DOB** are collected in the auth modal but written to the
  ledger/profile on first *authenticated* load (email confirmation means signUp
  yields no immediate session). Intent is stashed in `localStorage`
  (`murph-pending-profile`) and flushed by `ensureSignupRecords()`, which also
  self-heals accounts predating the consent ledger. Closes the 1.1 §9.1 gap.
- **Full self-serve account deletion is a gap.** The execution plan's 1.4 list is
  delete-attempt / export-my-data / retention-sweep (all built); there is no
  delete-account function in Task 1. Profile offers data export + a "contact
  support" note. Per-attempt deletion is fully implemented.
- **Public run splits** come from the 009 `mile1_time_seconds`/`mile2_time_seconds`
  columns, which `finalize-submission` now denormalizes from `gps_tracks` (the
  tracks themselves stay private). Calisthenics split is derived (total − legs −
  transitions).
- **Map thumbnail** uses the `get_attempt_map` RPC (opt-in only), drawn as a
  static polyline on a canvas — no map SDK (per task 1.5).
- **Honor 24 h edit window** is surfaced as a hint in My Attempts; the edit UI
  itself is minimal for MVP (delete + re-log). Server-side lock is `locked_at`.

### 1.6 Verification gate

- **Full record→upload→`verified_pending` E2E and Lighthouse need a live
  backend.** The dev environment has no Supabase project with `013` applied + a
  confirmed account, so the end-to-end session/upload and a real Lighthouse run
  are documented in `docs/MANUAL-QA.md` for live-deploy verification. What WAS
  verified here: a headless-browser smoke test (shell boot, routing, board RPC
  call + graceful error, auth gating, signup DOB/consent modal — no console
  errors); the full migration chain + RLS matrix via `validate-migrations.sh`;
  crash-recovery via `journal.test.js`; PWA manifest installability fields + SW
  TUS-bypass by code inspection.
- **Migrations validated without Docker.** `supabase db reset` needs Docker
  (unavailable here); `scripts/validate-migrations.sh` is the equivalent on a
  throwaway local Postgres with a Supabase shim (auth + roles + pre-migration
  baseline). It also covers `014` (guarded no-op without pg_cron).

## Task 2

### 2.1 Review logic + redaction

- **No-rep watch-window size (§7.3) is unspecified** — chose 10 s centred on the
  event; coverage validation allows a 500 ms epsilon per edge for player seek
  rounding. Constants in `reviewLogic.WIN`.
- **RECORDING_GAP windows** watch the first 30 s of the post-gap part (the spec
  says "every RECORDING_GAP boundary" without a size).

### 2.2 Edge functions round 2

- **Added `attempt_rep_events` (migration 016) — a table §6.1 forgot.** §7.3
  (jump-to-timestamp no-rep windows), §7.5 (per-rep confirm/overturn ticks) and
  server-side watch-protocol validation all need the §6.6 rep ledger on the
  server, but §6.1's DDL has no per-rep table. §9.2 classifies these as
  operational data (no consent gate). Mirrors the client journal shape.
- **Closed Task-1 integration gaps found while building 2.2:** segments, GPS
  tracks and rep events were journaled locally but never persisted server-side
  (finalize's plausibility metrics computed over empty sets), and
  `attempt_videos.storage_path` lacked the file extension (video-url would have
  signed a non-existent key). Now: `sessionUI._submit` upserts tracks/segments/
  rep-events (idempotent; resume re-pushes), and finalize stores the real key.
- **`needs_info` reply is a single text field** (`murph_attempts.
  needs_info_response`, 016) — latest reply wins; the decided review row keeps
  the reviewer's question for audit. Spec's loop is text-only MVP (§7.1).
- **Appeal detection is derived, not stored:** a claim on a `tier='rejected'`
  attempt back in `submitted` status *is* the appeal claim (`is_appeal=true`),
  routed to a different reviewer (E9 admin fallback). Athletes trigger the
  requeue via `review-action {action:'appeal'}`.
- **finalize-submission now honor-caps at ≥2 integrity strikes** (§6.4/§8.5) —
  missed in Task 1.
- **export-labels matches rep events to segments by part + offset range** (the
  ledger rows don't carry a segment id); label JSON field names match the
  `repStandards` emission schema for the Python-repo handshake (§2.4).

### 2.1 Review console UI

- **Division-downgrade "offer" flow (§7.3) is folded into verify-with-
  adjustment.** The spec sketches an athlete-confirmable downgrade without full
  re-review, but `review-action` has no offer/confirm action and no place to
  park a pending offer. MVP behavior: the judge adjusts division fields in the
  Verify panel (note required, athlete sees it via `review_decisions`), or
  rejects with `wrong_division` if the athlete should decide. A real
  offer/confirm round-trip is post-MVP server work.
- **Watched-interval tracking is wall-clock anchored** (`WatchTracker`,
  `reviewConsole.js`): a tick only extends the open interval if media advanced
  ≤ wall-elapsed × playback-rate + 1.5 s slack; seeks/pauses/part-switches
  split. Watching at 8× counts as watched — §7.3 offers 8× explicitly.
- **Claiming happens in the workspace, not the queue.** The queue's Review
  button navigates; the workspace shows a Claim button when no active claim is
  held. Avoids accidental claims on deep links/reloads, and avoids the
  duplicate-review-row wart of re-claiming an attempt you already hold
  (`review-action` inserts a fresh row per claim).
- **The console derives the watch list locally** with the same shared
  `assembleWatchList` inputs the server uses on decide (segments by seq, rep
  events by idx, attempt flags) rather than caching the claim response — one
  code path, no stale-list drift; the server remains authoritative at decide.
- **Client pre-checks mirror server rules but are stricter in one place:** any
  adjustment (including division) requires a note client-side; the server only
  forces notes for rep-count adjustments. Shortfall pre-check assumes the
  default `max_rep_shortfall_pct = 2` (the config value is server-read only).

### 2.3 Moderation & admin

- **Added `admin-action` edge function** (not in §12.2's list). Hide/ban/strike-
  reset need service-role power: 013 has no admin UPDATE policy on
  `murph_attempts` (deliberate — reviewers/admins read, decisions flow through
  functions), and bans use the auth admin API. Events/config/reviewers/reports
  CRUD ride the existing `is_admin()` RLS directly from the client.
- **Added `ADMIN_HIDDEN` (severity block) to the flag registry.** §8.6 says
  "hide (`submitted_to_leaderboard=false` + reason)" but gives the reason no
  home; a registry flag `{reason, by}` keeps the §6.1 block-visibility
  semantics coherent (verify-after-unhide etc. reuse `isBlocking`). It's a
  moderation flag, not a §6.3 plausibility code — noted in the registry test.
- **Unban does not auto-unhide entries.** Ban hides all board entries (spec);
  lifting a ban restores none — unhide is per-entry and deliberate, since the
  hides may predate or outlive the ban reason.
- **Reviewer/judge addition is by display-name search**, not email — the
  client can't query `auth.users`, and `user_profiles` is reviewer-readable.
  A user must have set a display name before they can be made a judge.
- **Admin reason inputs use `prompt()`** — deliberate MVP shortcut on an
  admin-only surface; athlete-facing surfaces use proper forms.

### 2.5 Staging gate findings (2026-07-31, scripts/seed-e2e-review.mjs)

- **Claim race was real and is now DB-enforced (migration 017).** The gate's
  concurrent-claim test produced TWO winners: review-action's check-then-insert
  let both judges pass `canClaim()` before either row landed, and the loser's
  orphaned undecided row then locked the attempt for 30 min against everyone.
  Fix: partial unique index (one undecided review per attempt) makes the
  insert the race arbiter (23505 → 409 `claimed_by_other`); claim now sweeps
  expired undecided rows first and re-claims idempotently when the caller
  already holds the claim. **Trade-off:** deleting expired undecided claims
  loses the "claimed but walked away" audit trail — accepted for MVP.
- **delete-attempt predated the 016 rep-event ledger** and left
  `attempt_rep_events` behind on §9.4 deletion (video-derived data). Fixed in
  `deleteAttemptData` (shared with retention-sweep); both redeployed.
- **Gate coverage:** everything scriptable in plan 2.5 passed against
  production — auth matrix (anon 401 / athlete 403 / own-attempt 403 with
  role / judge vs admin on review-action, video-url, admin-action,
  export-labels), watch-protocol 422 enforcement, verify-with-adjustment,
  needs_info round-trip, claim lockout + expiry reclaim, reject → appeal →
  different-reviewer verify, hide/unhide flag semantics, labels-v1 export
  validated against docs/labels-format.md, delete-while-in-review tombstone,
  zero video elements on public pages.
- **Console UI walk completed 2026-07-31** (Nick, production): claimed
  "B-console", 14 watched intervals logged, 2 video-url issuances in the
  access log, verified → locked → on board. **Task 2 gate CLOSED** except the
  one item that needs hardware: a real recorded attempt end-to-end (Task 3).

## Post-gate product decision: divisions removed (2026-08-01)

Nick's call after the Task-2 gate closed: **no weighted-vest divisions, no
treadmill recording path, and no unbroken/partitioned split**. One way to do
a Murph; sex / age-bracket / country remain as demographic filters. Spec §8.1
carries the amendment banner. Implementation notes:

- **Columns stay, inert** (additive-only migration convention): 018 normalizes
  existing rows (`division_vest=false`, `division_partition='partitioned'`,
  treadmill `run_source→'none'`) and the app never writes them again.
- **`get_leaderboard` recreated without `p_vest`/`p_partition`** (dropped
  first — a changed signature would otherwise overload). Stale PWA shells
  calling with the old params get an RPC error until their SW refreshes
  (one reload; shell cache bumped to v3). Acceptable at current user count.
- **`app_config`: `min_total_seconds_novest` → `min_total_seconds`** (value
  preserved), `min_total_seconds_vest` deleted; plausibility engine now has a
  single time floor.
- **`wrong_division` dropped from the reject taxonomy** — nothing to declare
  wrongly anymore.
- **`video_license` consent copy re-versioned (2026-08-01)** — the audio
  example mentioned "vest plates"; grants are boolean-valid regardless of
  version, so no re-consent is forced.
- The vest-pan preflight step, watch-window label, and reviewer division
  adjustments are gone; the declaration screen is now just the training-data
  toggle.

## Rep-standards v2 (2026-08-01, first real-footage QA)

QA'd the rep model against 66 s of real athlete footage with confirmed ground
truth (50 reps; qa/QA-2026-08-01-rep-model.md). v1 gates scored 7/50; three
changes take it to 48/50, verified both offline (keypoint-fixture replay) and
end-to-end in the browser on the original video:

- **Detection canvas is letterboxed, never stretched** (sessionUI): squashing
  portrait video into 4:3 halved keypoint quality on floor exercises and
  silently suppressed CLAIM_DELTA via the pose-quality gate.
- **STANDARDS bumped to `rep-standards-v2`** with viewpoint-robust metrics:
  squats gate on hip-above-knee/torso ratio (0.70/0.58) instead of knee angle
  (which never crosses 100° in a front-on projection); pull-ups gate on the
  nose-vs-wrist ratio for BOTH extremes (hang −0.30, top 0) instead of elbow
  extension; push-up elbow gates widened 160/90 → 145/100. **This diverges
  from the Python repo's v1 SquatCounter** — the legacy constants remain
  exported for parity tests, and the versioned STANDARDS blob is the sync
  vehicle for porting v2 to Python.
- **Eval infrastructure now exists and is headless**: qa/tools/
  extract-keypoints.cjs (ffmpeg PNG frames → tfjs-node MoveNet → fixture
  JSON at the production 15 fps), labeled fixtures in qa/fixtures/ (video 1:
  50 reps, 3 views; video 2: 33 reps, floor-level camera incl. back-turned
  squats), qa/sweep.test.js (threshold search), qa/eval.test.js (replays all
  fixtures in `npm test`, enforcing per-fixture counted bounds — 2026-08-03:
  combined 78/83 = 94%). Verified generalization: video-2 was unseen by the
  tuning and needed no gate changes. Documented envelope: back-turned squats
  with a floor-level camera are keypoint-unrecoverable (the §5.2 guidance
  exists to prevent that placement). Median smoothing was evaluated and
  REJECTED (erases transient bottom-of-rep frames; -8 reps/83).
- Known gaps: KNN exercise classifier is unusable on real footage (manual
  taps are primary; hint was already unwired); 2/20 push-ups still missed;
  camera-placement guidance added to the record screen (framing check
  verifies visibility, not angle).

## Post-Task-1 operations

### uTrain function cleanup (2026-07-13, beyond spec)

Spec §2.1 marks the uTrain/Garmin surface "shelve/dormant", which left nine
edge functions **deployed and invokable** (`connect/sync/disconnect-garmin`,
`training-recommendations`, `season-create/adapt/complete`, `workout-log`,
`modify-workout`) — two of them LLM-calling with a live `ANTHROPIC_API_KEY`.
With public Murph signups that's a cost/abuse surface, so (user-approved) we
went further than the spec: all nine undeployed from the live project, and the
function-side `ANTHROPIC_API_KEY` + `GARMIN_ENCRYPTION_KEY` secrets unset (the
GitHub Action keeps its own copies). Code stays in git with `DEPRECATED.md`
markers; `legacy/` pages still load but their calls to these functions now 404,
which shelving already accepted. Tables are untouched per spec (`activities`
kept for future run corroboration).
