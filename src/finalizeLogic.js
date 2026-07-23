// ════════════════════════════════════════════════════════════════════
// finalizeLogic.js — pure decision logic for finalize-submission (Spec §6.4
// step 4 + §6.1 lifecycle). Shared by the Deno edge function and the vitest
// suite (the edge function does the DB I/O; this does the maths so it's
// runnable + tested without Deno). Pure ES module — Deno imports it verbatim.
// ════════════════════════════════════════════════════════════════════
import { computePlausibilityFlags, isBlocking, DEFAULT_THRESHOLDS } from './plausibility.js';
import { ageBracket, vestDivision } from './divisions.js';

// tier (Spec §6.4 step 4): honor if honor_capped, else verified_pending.
// 'verified' is only ever written by a human review (Task 2).
export function computeTier({ honorCapped }) {
  return honorCapped ? 'honor' : 'verified_pending';
}

// Board visibility (Spec §6.1): submitted_to_leaderboard = true unless a
// block-severity flag is present (INCOMPLETE_WORK / DUPLICATE_VIDEO).
export function computeBoardVisibility(flags) {
  return !isBlocking(flags);
}

// Event assignment by server_started_at window (E5).
export function assignEventId(serverStartedAt, events = []) {
  if (!serverStartedAt) return null;
  const t = new Date(serverStartedAt).getTime();
  for (const e of events) {
    if (t >= new Date(e.starts_at).getTime() && t <= new Date(e.ends_at).getTime()) return e.id;
  }
  return null;
}

// Denormalised, frozen-at-submission profile fields (bracket integrity, §6.1).
export function denormalizeProfile(profile = {}, declaration = {}, asOf = new Date()) {
  const sex = (profile.sex === 'M' || profile.sex === 'F') ? profile.sex : null;
  const vest_standard = declaration.vest
    ? (sex || (declaration.vestStandard === 'M' || declaration.vestStandard === 'F' ? declaration.vestStandard : null))
    : null;
  return {
    sex,
    vest_standard,
    age_bracket: profile.birthdate ? ageBracket(profile.birthdate, asOf) : null,
    country: profile.country || null,
    display_name_snapshot: profile.display_name || null,
  };
}

// Canonical total: server finish − server start when both exist; else the
// client value (Spec §5.1). A nonsensical client value (≤0) is ignored.
export function canonicalTotalSeconds({ serverStartedAt, serverFinishedAt, clientTotalSeconds }) {
  if (serverStartedAt && serverFinishedAt) {
    return (new Date(serverFinishedAt).getTime() - new Date(serverStartedAt).getTime()) / 1000;
  }
  return clientTotalSeconds != null && clientTotalSeconds > 0 ? clientTotalSeconds : null;
}

// Should DOB lock on this submission? (Spec §9.1 — locked after first submission.)
export function shouldLockDob(profile = {}) {
  return !!profile.birthdate && !profile.birthdate_locked;
}

// Assemble the full murph_attempts update applied by finalize-submission.
// captureFlags = flags emitted during capture (engine); plausibility flags are
// recomputed server-side from `metrics` + live `thresholds`.
export function buildFinalizeUpdate({
  profile = {}, declaration = {}, metrics = {}, captureFlags = [],
  honorCapped = false, serverStartedAt = null, serverFinishedAt = null,
  clientTotalSeconds = null, events = [], duplicateVideo = false,
  thresholds = DEFAULT_THRESHOLDS, asOf = new Date(),
}) {
  const plausFlags = computePlausibilityFlags({ ...metrics, duplicateVideo }, thresholds);
  // De-dupe by code, capture flags first (preserve their detail/timestamps).
  const seen = new Set();
  const flags = [];
  for (const f of [...captureFlags, ...plausFlags]) {
    if (seen.has(f.code)) continue;
    seen.add(f.code);
    flags.push(f);
  }
  const tier = computeTier({ honorCapped });
  const visible = computeBoardVisibility(flags);
  const denorm = denormalizeProfile(profile, declaration, asOf);
  const total = canonicalTotalSeconds({ serverStartedAt, serverFinishedAt, clientTotalSeconds });

  return {
    update: {
      tier,
      submitted_to_leaderboard: visible,
      status: 'submitted',
      flags,
      event_id: assignEventId(serverStartedAt, events),
      server_started_at: serverStartedAt,
      server_finished_at: serverFinishedAt,
      total_time_seconds: total,
      honor_capped: honorCapped,
      ...denorm,
    },
    lockDob: shouldLockDob(profile),
    vestDivision: vestDivision({ vest: declaration.vest, weightLb: declaration.vestWeightLb, sex: denorm.sex, vestStandard: declaration.vestStandard }),
  };
}
