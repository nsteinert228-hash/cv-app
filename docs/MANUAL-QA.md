# Manual QA — Task 1 desktop verification

Covers Task 1 gate items #3 (desktop run‑through with mocked GPS + real webcam)
and #4 (PWA installability + SW does not break TUS). Real‑device QA is Task 3.

## Prerequisites

1. A Supabase project with migrations `001→014` applied (`supabase db push`) and
   the edge functions deployed.
2. Buckets `murph-videos` (private) and `murph-derived` (private) created;
   Supabase **Pro** plan (TUS + 5 GB cap).
3. `npm run serve` and open `http://localhost:8080`.

## Smoke test (verified in this environment, no live backend)

Served the shell locally and drove it with a headless browser:

- ✅ Shell boots; loading screen dismisses; header + nav render (Board / Record /
  Log a time / Sign in). Dark theme + lime accent + Barlow Condensed applied.
- ✅ Board home renders hero, **Record Murph** / **Log a time** CTAs, board
  selector (All‑time / Last 30 days), and all filters (vest / partition / sex /
  age / country / verified‑only).
- ✅ Board gracefully shows "Couldn't load the board…" when the `get_leaderboard`
  RPC is absent (i.e. before `013` is applied) — no console errors, no crash.
- ✅ Auth‑gated routes (`Log a time`, `Record`, `My Attempts`, `Profile`) show the
  sign‑in gate when logged out.
- ✅ Auth modal: sign‑in ⇄ create‑account toggle. **Create account** shows the
  **date‑of‑birth field (18+ gate, §9.1)** and the **consent checkbox (§9.2)**.
- ✅ No console errors on boot. Service worker registers; `manifest.json` linked.

## Full run‑through (requires the live backend + a confirmed account)

1. **Sign up** with a real email; confirm it; sign in. On first load the DOB +
   TOS/video‑license consents flush to the profile/ledger.
2. **Profile** → set a display name (try a profane one → rejected), sex, country.
3. **Honor log:** Log a time → `45:00`, today, No vest, Partitioned → "Add to
   board". Confirm it appears ranked on the board with an **Honor** chip. Verify
   in DB: `tier='honor'`, `status='completed'`, `submitted_to_leaderboard=true`.
4. **Verified session (mocked GPS + real webcam):**
   - In DevTools console: `window.__murphDevGps = true`, then go to **Record**.
   - Run pre‑flight checklist (grant camera/mic). Declare division. Start.
   - Run 1: click **Auto‑run the mile** → distance climbs → "Mile complete".
     End the leg.
   - Frame yourself (3 s hold) → Start calisthenics → recording begins. Tap
     PULL‑UPS / PUSH‑UPS / SQUATS and do a few reps each — counts tick up; the
     skeleton overlays; low‑coverage warning appears if you leave frame.
   - Calisthenics done → Transition → Start run 2 → Auto‑run → **Finish**.
   - Summary: adjust claimed counts (+ reason) → **Submit & upload**.
   - Upload progresses via TUS; on completion the journal purges and status is
     **pending review**.
   - Verify in DB: a `murph_attempts` row, `tier='verified_pending'`,
     `status='submitted'`, `submitted_to_leaderboard=true`, `flags` populated
     (expect `RUN_TOO_FAST` from the fast synthetic mile, etc.), `attempt_videos`
     rows `status='complete'`, `gps_tracks` for legs 1 & 2, `attempt_segments`.
5. **Crash recovery:** start another session; during calisthenics, kill the tab.
   Reopen → "Resume attempt?" The recording resumes as a **new part**
   (`part_index++`) with a `RECORDING_GAP` flag. (Journal‑level recovery is also
   covered by `tests/journal.test.js`.)
6. **My Attempts:** confirm lifecycle chips; resume a paused upload; delete an
   attempt (verify storage objects + GPS rows removed, board row gone).

## RLS matrix (automated)

`bash scripts/validate-migrations.sh` proves, with assertions on a throwaway
Postgres: anonymous reads only public board rows (correctly ranked); no anon
access to `user_profiles` / `attempt_videos` / `gps_tracks`; owner sees own +
public; opt‑in maps visible, private maps hidden; seeds present.

## PWA / service worker (gate #4)

- ✅ `manifest.json` passes installability: `name`, `short_name`,
  `start_url`, `display: standalone`, `theme_color`, 192 + 512 + maskable icons.
- ✅ SW (`sw.js`) registers; versioned cache (`murph-shell-v1`); navigation is
  **network‑first** so a hard refresh gets a fresh `index.html` within one
  reload; static assets + MoveNet model files are cache‑first.
- ✅ **SW never intercepts TUS uploads:** guarded three ways — non‑GET methods,
  the `*.supabase.co` host, and any `/storage/v1/` path are all passed straight
  to the network. To verify with the live backend: record + upload with the SW
  active and watch the Network tab — the resumable `PATCH`/`POST` requests to
  `…/storage/v1/upload/resumable` bypass the SW (no `(from ServiceWorker)`).
- Run Lighthouse → PWA → installable: expected pass (served over HTTPS in prod;
  GitHub Pages provides it).
