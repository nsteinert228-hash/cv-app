# Rep-model QA — real footage, 2026-08-01

Video: IMG_6422.mov (66 s, iPhone portrait 720×1280 after rotation, HEVC→H.264 for playback).
Harness: qa/harness.html — runs the production pipeline verbatim (MoveNet via
`createDetector()`, 256×192 detection canvas, KNN classifier, `ExerciseDetector`,
`SegmentLedger`/`FormRepCounter`), deterministic 10 fps frame stepping.

## Ground truth (athlete-confirmed)

| Phase | Window | Exercise | True reps |
|---|---|---|---|
| 1 | ~2–10 s | Push-ups (set 1) | 10 |
| 2 | ~11–21 s | Squats, front-on to camera | 10 |
| 3 | ~23–31 s | Pull-ups on door frame (set 1) | 5 |
| 4 | ~33–42 s | Push-ups (set 2) | 10 |
| 5 | ~44–54 s | Squats, side-on to camera | 10 |
| 6 | ~55–63 s | Pull-ups (set 2) | 5 |

Total: 50 reps (20 push-ups, 20 squats, 10 pull-ups). Note: what the stills
read as "standing rest" was the front-on squat set — the pose signal was weak
enough that the KNN classified it as standing.

## Final scoring (best case: letterbox + correct segments)

| Set | True | Counted | No-repped | Cycles undetected |
|---|---|---|---|---|
| Push-ups 1 | 10 | 3 | 1 | 6 |
| Squats front | 10 | 0 | **10 (all "rom")** | 0 |
| Pull-ups 1 | 5 | 1 | 1 | 3 |
| Push-ups 2 | 10 | 1 | 2 | 7 |
| Squats side | 10 | 1 | 1 | 8 |
| Pull-ups 2 | 5 | 0 | 0 | 5 |
| **Total** | **50** | **6 (12%)** | 15 | 29 |

Production configuration (stretch + KNN auto): ~2 of 50 reps correctly
attributed (4%), plus ~8 false-positive "pull-ups" during push-ups/walking.

**The front-on squat set is the key diagnostic:** the state machine detected
all 10 cycles at perfectly regular ~1 s spacing (12.3 s, 13.4 s, … 21.5 s) but
the ROM gate rejected every one — from a frontal view the knee-angle depth
signal never crosses the "away" threshold. Cycle detection works; the depth
thresholds are viewpoint-dependent. Conversely the side-view squat set had
GOOD keypoints (pq 0.95) but 8/10 cycles entirely undetected — the "home"
(standing) signal from the side view rarely triggers. Both directions of
failure are threshold calibration, not pose-detection quality.

## Results (counted reps)

| Run | Frame handling | Segments | Pull-ups | Push-ups | Squats | No-reps |
|---|---|---|---|---|---|---|
| A | production (stretch) | KNN auto | 10 | 0 | 0 | 2 |
| B | letterbox | KNN auto | 9 | 0 | 0 | 1 |
| C | letterbox | manual (correct) | 1 | 5 | 1 | 7 |
| D | production (stretch) | manual (correct) | 7 | 1 | 0 | 4 |

True totals ≈ pull-ups ~8–12, push-ups ~10–16, squats ~5–7 (to be confirmed).

## Findings

1. **KNN exercise classifier is effectively blind on real footage.** It never
   emitted "pushup" once in 66 s (either mode); squats detected only briefly
   (letterbox, 44–48 s); the standing rest was confidently misread as
   `lunge_down` (a legacy uTrain label) under stretch; most buckets fall below
   the confidence gate. Runs A/B produced 1–3 segments instead of 6.
2. **Portrait-stretch is a real production bug.** `sessionUI` draws the camera
   frame into 256×192 with plain `drawImage`, stretching 9:16 portrait into
   4:3. During floor exercises body-keypoint coverage collapsed to 0.14–0.35
   (letterbox: 0.76–0.88); segment pose quality 0.38–0.44 vs 0.83–0.88.
   Downstream poison: pq < 0.6 suppresses CLAIM_DELTA
   (`claim_delta_pose_quality_min`), i.e. the plausibility engine goes blind
   exactly when counting is worst. Fix: letterbox the detection canvas
   (`_startDetectionLoop` + `_estimate`). Necessary but NOT sufficient (see 3).
3. **Rep counters miss badly at this camera angle even with perfect
   segments + letterbox (run C):** push-ups 5 counted + 5 no-repped of ~13;
   pull-ups 1 of ~10; squats 1 (+1 no-rep) of ~6. Pull-up counting is unstable
   across conditions (1 vs 7 vs 10) and produces false positives during
   push-ups (41–43 s) and while walking away (64.8–65.8 s, 300–500 ms apart).
   Camera was roughly frontal; knee/elbow angle signals foreshorten badly
   from that view — thresholds were tuned for side-ish views.
4. **Product impact:** verification integrity is unaffected (human review +
   athlete claims are the source of truth), but live counts this wrong are a
   trust problem, CLAIM_DELTA will fire (or be wrongly suppressed) on nearly
   every honest attempt, and the labels flywheel starts from a low baseline.

## Recommendations

1. Ship the letterbox fix (small, unambiguous win: 2× pose quality).
2. Add camera-placement guidance to preflight (45° side view, waist height);
   the framing check verifies visibility, not angle, and angle dominated here.
3. Demote the KNN: keep manual taps primary (already true), silence the
   disagreement hint until the classifier is retrained — at this accuracy the
   hint is noise.
4. Make this video eval fixture #1 for the Python-repo flywheel; retune
   `repStandards` thresholds (pull-up wrist/chin signal, squat depth from
   frontal view) against labeled real footage, not synthetic vectors.
5. UI: present live counts as assistive/beta; keep athlete-claimed counts the
   primary input (already the design).

## Outcome (same day): rep-standards v2 — 48/50

Tuned via qa/sweep.test.js against the labeled fixture, then verified
end-to-end in the browser on the original video (fresh modules, letterboxed
production pipeline):

| Set | True | v1 counted | v2 counted |
|---|---|---|---|
| Push-ups 1 | 10 | 3 | **10** |
| Squats front | 10 | 0 | **10** |
| Pull-ups 1 | 5 | 1 | **5** |
| Push-ups 2 | 10 | 1 | **8** |
| Squats side | 10 | 1 | **10** |
| Pull-ups 2 | 5 | 0 | **5** |
| **Total** | **50** | **7 (14%)** | **48 (96%)** |

Gate changes (STANDARDS v2): squats knee-angle → hip-above-knee/torso ratio
(0.70 home / 0.58 away); push-up elbow gates 160/90 → 145/100; pull-up bottom
gate elbow-angle → nose-below-wrist ratio (−0.30), top = nose over wrist (0).
Letterboxed detection canvas shipped in sessionUI. qa/eval.test.js enforces a
48/50 regression floor on this fixture. The 6 front-squat no-reps are bounce
artifacts at the home threshold — acceptable (no-reps are advisory anchors);
the 2 missed push-ups remain the known gap.

### Follow-up: push-up home gate 145° → 140° — 50/50

Trace analysis of the two missed set-2 push-ups: the counter saw all 10 dips
but merged two pairs of fast reps — the between-rep lockout peaked at 141°
and 143°, 2–4° under the 145° home gate (projection compresses the true
extension). At 140° both sets count 10/10 with margin (in-set lockouts read
141–180°; mid-rep values pass far below). Cross-window cycles rise but are
irrelevant (counters are segment-gated in production). Fixture score is now
**50/50**, and qa/eval.test.js enforces it as the regression floor.

## Video 2 (IMG_6430, 2026-08-03): generalization QA + envelope

54 s, camera ON THE FLOOR looking up (worst case), athlete-confirmed
12 squats (front) / 10 push-ups / 6 squats (back turned) / 5 push-ups (side).
Gates were tuned on video 1 only — this footage was unseen.

| Set | True | Counted @15fps |
|---|---|---|
| Squats, front, low camera | 12 | 11 |
| Push-ups, low camera | 10 | 11 (1 jitter overcount) |
| **Squats, back turned** | **6** | **1** |
| Push-ups, side-on, low camera | 5 | 4 |
| **Total** | **33** | **27 (82%)** |

Combined across both fixtures at production 15 fps: **78/83 (94%)**.

Findings:
- **The v2 gates generalize.** Every set with usable keypoints scores 80–110%.
  No re-tuning was needed or done for video 2.
- **Back-turned squats at floor level are keypoint-unrecoverable**: MoveNet
  emits geometrically impossible hip/knee positions (ratios 1.4–2.1, nulls).
  No threshold can recover signal that isn't in the pose. This is the
  documented capture envelope; the record-screen camera guidance (waist
  height, ~45°) exists precisely to keep athletes out of it.
- **Temporal median smoothing is a net LOSS** (swept 150/200/250 ms on clean
  data: 78 → 70-71/83). It erases the transient bottom-of-rep frames. The
  hysteresis machine needs no additional smoothing; do not add it.
- **Eval rig is now fully headless** (qa/tools/extract-keypoints.cjs: ffmpeg
  PNG frames → tfjs-node MoveNet → fixture JSON). Browser no longer needed —
  the in-pane harness stalls when the tab is hidden (TF.js WebGL readback
  timers are throttled to 1 Hz). Frame export MUST be PNG: JPEG artifacts at
  256x192 measurably degrade keypoints (cost ~8 reps/83 in early runs).
- qa/eval.test.js now replays EVERY fixture in qa/fixtures/ inside `npm test`
  and enforces per-fixture counted-rep bounds ([50,52] and [26,33]).
