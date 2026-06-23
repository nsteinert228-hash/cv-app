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

_(to be filled in)_

### 1.5 Honor path + leaderboard

_(to be filled in)_
