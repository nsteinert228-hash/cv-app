# Murph — the verified Murph leaderboard

Record your full Murph in one continuous in-app session — GPS for the two
1‑mile runs, camera for the calisthenics — get assistive AI rep counting live,
and submit to a global ranked board with divisions. Human review confirms
verified‑tier scores. See [`MURPH-MVP-SPEC.md`](MURPH-MVP-SPEC.md) (source of
truth) and [`MURPH-EXECUTION-PLAN.md`](MURPH-EXECUTION-PLAN.md).

> This repo was formerly **uTrain**. The pivot moved the training/Garmin UI to
> [`legacy/`](legacy/) (reachable, unlinked). Legacy `src/` modules are retained
> but unimported by the new shell.

## Stack

- **Frontend:** vanilla JavaScript ES6 modules. **No build system, no bundler,
  no framework.** PWA (installable; works in a normal tab too).
- **Backend:** Supabase (Postgres + Auth + RLS + Storage + Edge Functions).
- **Hosting:** GitHub Pages (static), deploy via `.github/workflows/deploy.yml`.
- **Pose:** TF.js MoveNet + a KNN classifier, loaded lazily only for the record flow.
- **Tests:** Vitest (+ `fake-indexeddb`). Migrations validated against a throwaway
  local Postgres (no Docker needed).

## Develop

```bash
npm install
npm test                 # vitest — all suites must be green
npm run serve            # npx http-server on :8080 (or use any static server)
# open http://localhost:8080
```

The app entry is `index.html` → `src/murphApp.js` (a hash router that mounts
view modules). Key modules: `sessionEngine.js`, `journal.js`, `gpsTracker.js`,
`videoRecorder.js`, `segmentLedger.js`, `uploadManager.js`, `preflight.js`,
`repStandards.js`, `plausibility.js`, `divisions.js`, `leaderboard2.js`,
`quickLog.js`, `attemptDetail.js`, `myAttempts.js`, `profileView.js`,
`consent.js` / `consentCopy.js`. The product name is the single `BRAND` constant
in `src/brand.js`.

### Dev GPS hook (record flow without real GPS)

The record flow needs GPS for the runs. On desktop, set the hook **before
loading the page** so pre‑flight reports a good fix and run mode shows an
"Auto‑run the mile" button that injects a synthetic track:

```js
// in the browser console, then reload:
localStorage.clear(); window.__murphDevGps = true;
```

(Or set `window.__murphDevGps = true` in DevTools and click into Record.) The
webcam is still real — frame yourself for the calisthenics phase.

## Database / migrations

Migrations are **additive** (`supabase/migrations/001…014`). Never edit
`001–012`. Murph v2 is `013_murph_v2.sql`; the retention cron is `014`.

```bash
# Validate the whole chain + RLS matrix on a throwaway local Postgres (no Docker).
# Requires Postgres.app or `brew install postgresql`.
bash scripts/validate-migrations.sh           # apply 001→014 + RLS assertions
bash scripts/validate-migrations.sh --dump    # also regenerate supabase-schema.sql

# Against a real Supabase project:
supabase db push                              # apply migrations
supabase functions deploy session-event finalize-submission \
  delete-attempt export-my-data retention-sweep
```

`supabase-schema.sql` is a **generated** post‑013 reference (pg_dump), not the
source of truth — migrations are.

### Storage buckets (create in the Supabase dashboard)

- `murph-videos` — **PRIVATE**. Never make public; never add a public SELECT
  policy. Set the bucket size cap to 5 GB. Requires the **Supabase Pro plan**
  (TUS resumable uploads + file‑size cap).
- `murph-derived` — private (keypoints JSONL + labels, training‑consented only).

### Retention cron (014)

`014_retention_cron.sql` schedules `retention-sweep` daily via `pg_cron`/`pg_net`.
It needs operator settings — without them it is a guarded no‑op:

```sql
ALTER DATABASE postgres SET app.functions_base_url = 'https://<ref>.supabase.co/functions/v1';
-- store the service key in Vault as 'service_role_key' (read by the cron job)
```

## Tests

| Suite | Covers |
|---|---|
| `journal.test.js` | IndexedDB journal + crash‑recovery (§5.6/§5.7/§6.4) |
| `repStandards.test.js` | §6.6 thresholds + ported Python `test_squats.py` vectors |
| `formGates.test.js` | angle gates + no‑rep events (§6.6) |
| `gpsTracker.test.js` | filtering/haversine/leg interpolation/flags (§12.3) |
| `uploadManager.test.js` | chunked SHA‑256 + cursor/progress math (§6.4) |
| `plausibility.test.js` | flag registry mirror + threshold engine (§6.3) |
| `finalizeLogic.test.js` | tier/visibility/event‑assignment/denorm (§6.4) |
| `divisions.test.js` | vest standards, brackets, kg→lb, profanity (§8.1, E16/E17) |
| `segmentLedger.test.js`, `preflight.test.js`, `sessionEngine.test.js` | session glue |
| `quickLog.test.js` | honor time parsing + hard validation |

Edge‑function decision logic is shared (`src/finalizeLogic.js`,
`src/plausibility.js`) and tested in vitest; a Deno mirror lives at
`supabase/functions/finalize-submission/finalizeLogic_test.ts`.

## Deviations from spec

All recorded in [`SPEC-GAPS.md`](SPEC-GAPS.md) (and `// SPEC-GAP:` comments).

## Manual QA

Desktop run‑through + PWA checklist: [`docs/MANUAL-QA.md`](docs/MANUAL-QA.md).
Real‑device QA is Task 3.
