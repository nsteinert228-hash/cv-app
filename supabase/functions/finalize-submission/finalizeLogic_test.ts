// Deno test for the shared finalize decision logic — proves the src/ modules
// (finalizeLogic → plausibility → divisions) import and run under Deno (the
// edge-function runtime), mirroring the vitest coverage. Run:
//   deno test --allow-read supabase/functions/finalize-submission/finalizeLogic_test.ts
//
// The full edge-function authorization matrix (anon/athlete/other-owner) is
// exercised in Task 2's two-account staging gate — it needs a live Supabase,
// and Deno isn't installed in the Task-1 dev environment.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { computeTier, computeBoardVisibility, assignEventId, buildFinalizeUpdate } from "../../../src/finalizeLogic.js";

const EVENTS = [{ id: "ev", slug: "founding-summer-2026", starts_at: "2026-05-24T10:00:00Z", ends_at: "2026-10-01T14:00:00Z" }];

Deno.test("tier: honor-capped → honor, else verified_pending", () => {
  assertEquals(computeTier({ honorCapped: true }), "honor");
  assertEquals(computeTier({ honorCapped: false }), "verified_pending");
});

Deno.test("board visibility: block flags hide", () => {
  assert(computeBoardVisibility([{ code: "GPS_GAP" }]));
  assert(!computeBoardVisibility([{ code: "DUPLICATE_VIDEO" }]));
});

Deno.test("event assignment by server_started_at (E5)", () => {
  assertEquals(assignEventId("2026-06-22T12:00:00Z", EVENTS), "ev");
  assertEquals(assignEventId("2025-01-01T00:00:00Z", EVENTS), null);
});

Deno.test("buildFinalizeUpdate: clean verified-pending is visible + event-assigned", () => {
  const { update } = buildFinalizeUpdate({
    profile: { sex: "M", birthdate: "1990-01-01", display_name: "Mike" },
    declaration: { vest: false },
    serverStartedAt: "2026-06-22T12:00:00Z", serverFinishedAt: "2026-06-22T12:45:00Z",
    metrics: { totalSeconds: 2700, vest: false }, events: EVENTS, asOf: "2026-06-22",
  });
  assertEquals(update.tier, "verified_pending");
  assertEquals(update.submitted_to_leaderboard, true);
  assertEquals(update.total_time_seconds, 2700);
  assertEquals(update.event_id, "ev");
});

Deno.test("buildFinalizeUpdate: duplicate video blocks the board", () => {
  const { update } = buildFinalizeUpdate({
    profile: {}, declaration: {}, duplicateVideo: true,
    metrics: { totalSeconds: 2700 }, events: EVENTS,
  });
  assertEquals(update.submitted_to_leaderboard, false);
  assert(update.flags.some((f: { code: string }) => f.code === "DUPLICATE_VIDEO"));
});
