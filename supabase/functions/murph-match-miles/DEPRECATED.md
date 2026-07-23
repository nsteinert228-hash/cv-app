# DEPRECATED (murph-match-miles)

Superseded by Murph v2 (migration 013). Not called by the client and not in any
deploy path. Kept for git history only — do **not** redeploy.

- `murph-leaderboard` → replaced by the `get_leaderboard` RPC (Spec §6.2),
  called from `src/murphData.js` `getLeaderboard()`.
- `murph-match-miles` → Garmin mile-matching is dropped from the MVP
  (Spec §1 decision 4 / §2.1). Runs are tracked natively via `gpsTracker.js`.
