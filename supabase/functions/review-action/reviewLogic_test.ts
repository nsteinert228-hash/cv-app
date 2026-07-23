// Deno mirror for the shared review-protocol logic — proves src/reviewLogic.js
// imports and behaves identically under the edge-function runtime. Run:
//   deno test supabase/functions/review-action/reviewLogic_test.ts
// The full authorization matrix (anon/athlete/judge/admin × actions) is the
// Task 2.5 two-account staging gate (needs a live Supabase).
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  assembleWatchList, validateCoverage, canClaim, applyDecision, appealReviewerOk,
} from "../../../src/reviewLogic.js";

const SEGMENTS = [
  { seq: 0, exercise: "pullups", video_part: 0, video_offset_start_ms: 40_000, video_offset_end_ms: 340_000 },
  { seq: 1, exercise: "squats", video_part: 1, video_offset_start_ms: 0, video_offset_end_ms: 700_000 },
];

Deno.test("watch list is deterministic per attempt id", () => {
  const a = assembleWatchList({ attemptId: "att-1", segments: SEGMENTS });
  const b = assembleWatchList({ attemptId: "att-1", segments: SEGMENTS });
  assertEquals(a, b);
  assert(a.some((w) => w.kind === "session_start"));
  assert(a.some((w) => w.kind === "final"));
});

Deno.test("coverage validation gates decisions", () => {
  const list = assembleWatchList({ attemptId: "att-1", segments: SEGMENTS });
  const full = list.map((w) => ({ part: w.part, start_ms: w.start_ms, end_ms: w.end_ms }));
  assertEquals(validateCoverage(list, full).complete, true);
  assertEquals(validateCoverage(list, full.slice(1)).complete, false);
});

Deno.test("claim rules: own attempt blocked", () => {
  const r = canClaim({ attempt: { user_id: "u1", status: "submitted" }, reviews: [], reviewerId: "u1", nowMs: 0 });
  assertEquals(r, { ok: false, reason: "own_attempt" });
});

Deno.test("verify restores board visibility; reject clears it", () => {
  const attempt = { claimed_pullups: 100, claimed_pushups: 200, claimed_squats: 300, flags: [] };
  const v = applyDecision({ decision: "verified", attempt, nowIso: "T" });
  assertEquals(v.attemptUpdate.submitted_to_leaderboard, true);
  const rej = applyDecision({ decision: "rejected", attempt, rejectReason: "standards", nowIso: "T" });
  assertEquals(rej.attemptUpdate.submitted_to_leaderboard, false);
});

Deno.test("appeal reviewer routing (E9)", () => {
  assert(appealReviewerOk({ originalReviewerId: "a", candidateId: "b", candidateRole: "judge", reviewerCount: 2 }));
  assert(!appealReviewerOk({ originalReviewerId: "a", candidateId: "a", candidateRole: "judge", reviewerCount: 2 }));
  assert(appealReviewerOk({ originalReviewerId: "a", candidateId: "a", candidateRole: "admin", reviewerCount: 1 }));
});
