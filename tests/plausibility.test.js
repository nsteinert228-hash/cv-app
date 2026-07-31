import { describe, it, expect } from 'vitest';
import {
  FLAGS, SEVERITY, DEFAULT_THRESHOLDS, severityOf, makeFlag, isKnownFlag,
  isBlocking, highestSeverity, isExtraordinaryUnreviewed,
  computePlausibilityFlags, validateHonorTime,
  addAdminHidden, removeAdminHidden,
} from '../src/plausibility.js';

// The authoritative §6.3 registry — this test is the "mirror": if a code or
// severity drifts from the spec table, it fails.
const EXPECTED_SEVERITY = {
  TIME_IMPLAUSIBLE: 'review', RUN_TOO_FAST: 'review', WORK_TOO_FAST: 'review',
  REP_RATE: 'review', CLAIM_DELTA: 'review', DUPLICATE_VIDEO: 'block',
  CLOCK_DRIFT: 'review', OFFLINE_EVENTS: 'review', GPS_GAP: 'review',
  GPS_TELEPORT: 'review', RUN_LOOP_MISMATCH: 'info', RUN_MANUAL_END: 'review',
  RECORDING_GAP: 'review', DETECTION_DEGRADED: 'info', DETECTION_DISABLED: 'review',
  INCOMPLETE_WORK: 'block', EVICTION_RISK: 'info', DOB_EDIT: 'review', BYSTANDER: 'review',
  ADMIN_HIDDEN: 'block', // moderation (§8.6), not §6.3 plausibility
};

describe('plausibility — flag registry (Spec §6.3)', () => {
  it('contains exactly the expected codes', () => {
    expect(Object.keys(FLAGS).sort()).toEqual(Object.keys(EXPECTED_SEVERITY).sort());
  });

  it('assigns the expected severity to every code', () => {
    for (const [code, sev] of Object.entries(EXPECTED_SEVERITY)) {
      expect(severityOf(code)).toBe(sev);
      expect(FLAGS[code].label).toBeTruthy();
      expect(FLAGS[code].description).toBeTruthy();
    }
  });

  it('block-severity flags are exactly ADMIN_HIDDEN, DUPLICATE_VIDEO and INCOMPLETE_WORK', () => {
    const block = Object.keys(FLAGS).filter((c) => FLAGS[c].severity === SEVERITY.BLOCK).sort();
    expect(block).toEqual(['ADMIN_HIDDEN', 'DUPLICATE_VIDEO', 'INCOMPLETE_WORK']);
  });

  it('makeFlag stamps severity; unknown codes default to review', () => {
    expect(makeFlag('GPS_GAP', { durationMs: 20000 })).toMatchObject({ code: 'GPS_GAP', severity: 'review' });
    expect(isKnownFlag('GPS_GAP')).toBe(true);
    expect(isKnownFlag('NOPE')).toBe(false);
    expect(severityOf('NOPE')).toBe('review');
  });

  it('isBlocking / highestSeverity', () => {
    expect(isBlocking([makeFlag('GPS_GAP'), makeFlag('DUPLICATE_VIDEO')])).toBe(true);
    expect(isBlocking([makeFlag('GPS_GAP'), makeFlag('RUN_LOOP_MISMATCH')])).toBe(false);
    expect(highestSeverity([makeFlag('RUN_LOOP_MISMATCH'), makeFlag('GPS_GAP')])).toBe('review');
    expect(highestSeverity([makeFlag('RUN_LOOP_MISMATCH'), makeFlag('DUPLICATE_VIDEO')])).toBe('block');
    expect(highestSeverity([])).toBeNull();
  });

  it('isExtraordinaryUnreviewed only for honor + TIME_IMPLAUSIBLE', () => {
    expect(isExtraordinaryUnreviewed('honor', [makeFlag('TIME_IMPLAUSIBLE')])).toBe(true);
    expect(isExtraordinaryUnreviewed('verified', [makeFlag('TIME_IMPLAUSIBLE')])).toBe(false);
    expect(isExtraordinaryUnreviewed('honor', [makeFlag('GPS_GAP')])).toBe(false);
  });
});

describe('plausibility — default thresholds mirror app_config seeds (§6.3)', () => {
  it('matches the migration 013 seed values', () => {
    expect(DEFAULT_THRESHOLDS.min_total_seconds_vest).toBe(1920);
    expect(DEFAULT_THRESHOLDS.min_total_seconds_novest).toBe(1680);
    expect(DEFAULT_THRESHOLDS.min_leg_pace_s_per_mi).toBe(240);
    expect(DEFAULT_THRESHOLDS.min_calisthenics_seconds).toBe(900);
    expect(DEFAULT_THRESHOLDS.max_rep_rate_per_min).toEqual({ pullups: 35, pushups: 70, squats: 75 });
    expect(DEFAULT_THRESHOLDS.max_claim_delta_pct).toBe(5);
    expect(DEFAULT_THRESHOLDS.max_recording_gap_s).toBe(120);
    expect(DEFAULT_THRESHOLDS.honor_min_seconds).toBe(900);
    expect(DEFAULT_THRESHOLDS.honor_max_seconds).toBe(21600);
    expect(DEFAULT_THRESHOLDS.honor_max_days_back).toBe(30);
  });
});

describe('plausibility — computePlausibilityFlags', () => {
  const codes = (m) => computePlausibilityFlags(m).map((f) => f.code);

  it('TIME_IMPLAUSIBLE honors the vest/no-vest floors', () => {
    expect(codes({ totalSeconds: 1800, vest: true })).toContain('TIME_IMPLAUSIBLE'); // < 1920
    expect(codes({ totalSeconds: 1800, vest: false })).not.toContain('TIME_IMPLAUSIBLE'); // ≥ 1680
    expect(codes({ totalSeconds: 1500, vest: false })).toContain('TIME_IMPLAUSIBLE'); // < 1680
  });

  it('RUN_TOO_FAST per leg', () => {
    const flags = computePlausibilityFlags({ legPaces: [200, 300] });
    const runFast = flags.filter((f) => f.code === 'RUN_TOO_FAST');
    expect(runFast).toHaveLength(1);
    expect(runFast[0].detail.leg).toBe(1);
  });

  it('WORK_TOO_FAST and REP_RATE', () => {
    expect(codes({ calisthenicsSeconds: 800 })).toContain('WORK_TOO_FAST');
    expect(codes({ repRates: { pullups: 40, pushups: 10, squats: 10 } })).toContain('REP_RATE');
    expect(codes({ repRates: { pullups: 30, pushups: 10, squats: 10 } })).not.toContain('REP_RATE');
  });

  it('CLAIM_DELTA only when pose quality is high enough', () => {
    expect(codes({ claimDeltaPct: 10, poseQuality: 0.7 })).toContain('CLAIM_DELTA');
    expect(codes({ claimDeltaPct: 10, poseQuality: 0.5 })).not.toContain('CLAIM_DELTA');
  });

  it('RECORDING_GAP over budget routes to needs_info; block flags', () => {
    const rg = computePlausibilityFlags({ recordingGapTotalS: 200 }).find((f) => f.code === 'RECORDING_GAP');
    expect(rg.detail.autoNeedsInfo).toBe(true);
    expect(isBlocking(computePlausibilityFlags({ duplicateVideo: true }))).toBe(true);
    expect(isBlocking(computePlausibilityFlags({ incompleteWork: true }))).toBe(true);
  });
});

describe('plausibility — validateHonorTime (only hard rule)', () => {
  it('enforces 15:00 – 6:00:00', () => {
    expect(validateHonorTime(14 * 60)).toBeTruthy();   // 14:00 too fast
    expect(validateHonorTime(45 * 60)).toBeNull();      // 45:00 ok
    expect(validateHonorTime(7 * 3600)).toBeTruthy();   // 7h too slow
  });
});

describe('plausibility — moderation flag surgery (§8.6)', () => {
  it('addAdminHidden appends a block flag with reason + admin id, idempotently', () => {
    const once = addAdminHidden([], 'spam', 'admin-1', 'T1');
    expect(once).toHaveLength(1);
    expect(once[0]).toMatchObject({ code: 'ADMIN_HIDDEN', severity: 'block', detail: { reason: 'spam', by: 'admin-1' }, at: 'T1' });
    const twice = addAdminHidden(once, 'still spam', 'admin-2', 'T2');
    expect(twice.filter((f) => f.code === 'ADMIN_HIDDEN')).toHaveLength(1);
    expect(twice[twice.length - 1].detail.reason).toBe('still spam');
  });

  it('preserves other flags and truncates absurd reasons', () => {
    const base = [makeFlag('GPS_GAP')];
    const flags = addAdminHidden(base, 'x'.repeat(600), 'a', 'T');
    expect(flags[0].code).toBe('GPS_GAP');
    expect(flags[1].detail.reason).toHaveLength(500);
  });

  it('removeAdminHidden strips only ADMIN_HIDDEN — other block flags still block', () => {
    const flags = addAdminHidden([makeFlag('DUPLICATE_VIDEO')], 'reported', 'a', 'T');
    expect(isBlocking(flags)).toBe(true);
    const remaining = removeAdminHidden(flags);
    expect(remaining.map((f) => f.code)).toEqual(['DUPLICATE_VIDEO']);
    expect(isBlocking(remaining)).toBe(true);
    expect(isBlocking(removeAdminHidden(addAdminHidden([], 'oops', 'a', 'T')))).toBe(false);
  });
});
