# Labels export format — `labels-v1`

The contract between this repo's `export-labels` edge function (Spec §7.5) and
the Murph Python repo's eval harness (`~/Documents/ClaudeCode/Murph`). The
producer is [supabase/functions/export-labels/index.ts](../supabase/functions/export-labels/index.ts);
consumers must tolerate unknown *additional* fields (forward compatibility) and
must check `schema_version` before parsing anything else.

## Where files land

Private `murph-derived` bucket, one JSON per **work** segment (rest segments
are skipped) of every **training-consented, decided** attempt:

```
murph-derived/
  labels/{attempt_id}/segment-{seq}.json
  keypoints/{attempt_id}/segment-{seq}.jsonl   ← referenced, uploaded at submit
```

Exports are idempotent (upsert). When a user's latest `training_data` consent
row is a revocation, their attempts are excluded **and** prior exports pruned
at the next export run (§9.2). Deleted attempts disappear via the same sweep.

## Segment JSON schema

Field names for `rep_events[]` match the `src/repStandards.js` emission schema
1:1 — the Python harness's existing test vectors port without renaming.

| Field | Type | Notes |
|---|---|---|
| `schema_version` | string | `"labels-v1"`. Bump = new doc section, never silent mutation. |
| `attempt_id` | uuid | |
| `exported_at` | ISO timestamp | Export run time, not decision time. |
| `segment.seq` | int | Order within the attempt (ledger `UNIQUE(attempt_id, seq)`). |
| `segment.exercise` | `pullups \| pushups \| squats` | Rest segments are never exported. |
| `segment.video_part` | int | Recording part index (parts roll over on interruption, §5.6). |
| `segment.video_offset_start_ms` / `_end_ms` | int \| null | Offsets are **per part**, reset at each part boundary. |
| `segment.pose_quality` | number 0–1 \| null | Mean keypoint coverage across the segment. |
| `segment.keypoints_path` | string \| null | JSONL in `murph-derived`; null when capture skipped it. |
| `counts.ai` | int | Assistive count for this segment (`ai_reps`). |
| `counts.ai_norep` | int | AI-flagged no-reps in this segment. |
| `counts.athlete_claimed` | int \| null | **Attempt-level** claim for this exercise, not per-segment. |
| `counts.human_verified` | int \| null | **Attempt-level** reviewer-final count for this exercise. |
| `decision` | object \| null | `{decision: verified\|rejected\|needs_info, decided_at, is_appeal}` from the latest decided review. |
| `rep_events[]` | array | Every rep event inside this segment's `[start, end]` offset window on the same part. |

### `rep_events[]` entries (repStandards emission schema)

| Field | Type | Notes |
|---|---|---|
| `idx` | int | Journal order across the whole attempt (not per segment). |
| `t` | number \| null | Session-monotonic ms. |
| `exercise` | string | Same domain as `segment.exercise`. |
| `video_part`, `video_offset_ms` | int \| null | Jump-to-timestamp anchor. |
| `accepted` | bool | `false` = AI no-rep. |
| `norep_reason` | string \| null | `rom` (depth/extension not met) or `bodyline` (push-up body-line, advisory). Codes: `repStandards.NOREP`. |
| `confidence` | number 0–1 \| null | |
| `advisory` | string \| null | Advisory gates that still count the rep (e.g. `bodyline`). |
| `reviewer_judgment` | `confirmed \| overturned \| null` | §7.5 tick: `confirmed` = reviewer agrees it's a no-rep; `overturned` = it counts after all; `null` = not flagged (or not ticked). |

### Semantics worth respecting

- **Per-segment vs per-attempt:** `counts.ai`/`counts.ai_norep` are segment-local;
  `athlete_claimed`/`human_verified` are attempt totals for that exercise.
  Summing `counts.ai` across a partitioned attempt's segments reproduces the
  attempt's `ai_*` total; comparing a single segment's `ai` against
  `human_verified` is a category error.
- **Ground-truth labels for training:** a rep event's effective label is
  `accepted`, unless `reviewer_judgment == "overturned"` (then it counts) —
  a confirmed or un-ticked no-rep stays a no-rep.
- **Event↔segment matching is positional** (part + offset window). The ledger
  has no segment id; boundary events land in the segment whose window contains
  their `video_offset_ms` (windows are closed intervals; ties go to the earlier
  segment by iteration order).

## Fixture

A synthetic but shape-complete example lives at
[docs/fixtures/labels/segment-0.json](fixtures/labels/segment-0.json): a
25-claimed / 24-verified pull-up segment with one confirmed no-rep, one
overturned no-rep, and one bodyline advisory.

## Consuming from Python (harness checklist)

The snippet below is the compatibility contract in miniature — it parses the
fixture and asserts every invariant the eval harness relies on:

```python
import json, pathlib

label = json.loads(pathlib.Path("docs/fixtures/labels/segment-0.json").read_text())

assert label["schema_version"] == "labels-v1"
seg, counts = label["segment"], label["counts"]
assert seg["exercise"] in {"pullups", "pushups", "squats"}
assert seg["video_offset_start_ms"] <= seg["video_offset_end_ms"]

for e in label["rep_events"]:
    assert {"idx", "t", "exercise", "video_part", "video_offset_ms", "accepted",
            "norep_reason", "confidence", "advisory", "reviewer_judgment"} <= e.keys()
    assert e["exercise"] == seg["exercise"]
    assert seg["video_offset_start_ms"] <= e["video_offset_ms"] <= seg["video_offset_end_ms"]
    assert e["reviewer_judgment"] in (None, "confirmed", "overturned")

# Effective ground truth after human review (§7.5):
effective = [e["accepted"] or e["reviewer_judgment"] == "overturned"
             for e in label["rep_events"]]
assert sum(effective) == 3 and counts["ai_norep"] == 2
print("labels-v1 fixture OK:", seg["exercise"], counts)
```

Run from the repo root: `python3 -c "$(sed -n '/^```python/,/^```/p' docs/labels-format.md | sed '1d;$d')"`.

## Version history

- **labels-v1** (2026-07, Task 2.2/2.4): initial schema as described above.
