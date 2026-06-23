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

_(to be filled in)_

### 1.3 Session engine

_(to be filled in)_

### 1.4 Edge functions

_(to be filled in)_

### 1.5 Honor path + leaderboard

_(to be filled in)_
