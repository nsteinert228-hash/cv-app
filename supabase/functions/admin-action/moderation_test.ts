// Deno mirror for the shared moderation flag surgery — proves
// src/plausibility.js imports and behaves identically under the edge-function
// runtime. Run:
//   deno test supabase/functions/admin-action/moderation_test.ts
// The authorization matrix (anon/athlete/judge/admin × actions) is part of the
// Task 2.5 two-account staging gate (needs a live Supabase).
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { addAdminHidden, removeAdminHidden, isBlocking, FLAGS } from "../../../src/plausibility.js";

Deno.test("ADMIN_HIDDEN is a block-severity registry flag", () => {
  assertEquals(FLAGS.ADMIN_HIDDEN.severity, "block");
});

Deno.test("hide appends ADMIN_HIDDEN idempotently, with reason + admin id", () => {
  const once = addAdminHidden([], "spam entry", "admin-1", "T1");
  const twice = addAdminHidden(once, "still spam", "admin-2", "T2");
  assertEquals(twice.filter((f) => f.code === "ADMIN_HIDDEN").length, 1);
  assertEquals(twice[twice.length - 1].detail, { reason: "still spam", by: "admin-2" });
  assert(isBlocking(twice));
});

Deno.test("unhide removes only ADMIN_HIDDEN; other block flags keep blocking", () => {
  const flags = addAdminHidden(
    [{ code: "DUPLICATE_VIDEO", severity: "block", detail: null, at: "T0" }],
    "reported", "admin-1", "T1",
  );
  const remaining = removeAdminHidden(flags);
  assertEquals(remaining.length, 1);
  assertEquals(remaining[0].code, "DUPLICATE_VIDEO");
  assert(isBlocking(remaining)); // unhide must NOT restore board visibility here
});

Deno.test("unhide on a clean entry clears blocking", () => {
  const remaining = removeAdminHidden(addAdminHidden([], "oops", "admin-1", "T1"));
  assertEquals(remaining, []);
  assertEquals(isBlocking(remaining), false);
});
