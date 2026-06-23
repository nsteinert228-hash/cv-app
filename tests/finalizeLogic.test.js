import { describe, it, expect } from 'vitest';
import {
  computeTier, computeBoardVisibility, assignEventId, denormalizeProfile,
  canonicalTotalSeconds, shouldLockDob, buildFinalizeUpdate,
} from '../src/finalizeLogic.js';
import { makeFlag } from '../src/plausibility.js';

const EVENTS = [{ id: 'ev-found', slug: 'founding-summer-2026', starts_at: '2026-05-24T10:00:00Z', ends_at: '2026-10-01T14:00:00Z' }];

describe('finalizeLogic — tier & visibility', () => {
  it('tier: honor when honor-capped, else verified_pending', () => {
    expect(computeTier({ honorCapped: true })).toBe('honor');
    expect(computeTier({ honorCapped: false })).toBe('verified_pending');
  });

  it('visibility: hidden only on block-severity flags', () => {
    expect(computeBoardVisibility([makeFlag('GPS_GAP')])).toBe(true);
    expect(computeBoardVisibility([makeFlag('INCOMPLETE_WORK')])).toBe(false);
    expect(computeBoardVisibility([makeFlag('DUPLICATE_VIDEO')])).toBe(false);
  });
});

describe('finalizeLogic — event assignment (E5)', () => {
  it('assigns by server_started_at within the window', () => {
    expect(assignEventId('2026-06-22T12:00:00Z', EVENTS)).toBe('ev-found');
    expect(assignEventId('2025-01-01T00:00:00Z', EVENTS)).toBeNull();
  });
  it('boundary: started 23:50, finished next day → assigned by START', () => {
    // start inside the window even though finish is later
    expect(assignEventId('2026-09-30T23:50:00Z', EVENTS)).toBe('ev-found');
  });
});

describe('finalizeLogic — denormalization & totals', () => {
  it('denormalizes sex/bracket/standard/name', () => {
    const d = denormalizeProfile(
      { sex: 'M', birthdate: '1984-01-01', country: 'US', display_name: 'Mike' },
      { vest: true }, '2026-06-22',
    );
    expect(d).toMatchObject({ sex: 'M', vest_standard: 'M', age_bracket: '40-44', country: 'US', display_name_snapshot: 'Mike' });
  });

  it('prefer-not athlete uses the chosen vest standard', () => {
    const d = denormalizeProfile({ sex: 'prefer_not', display_name: 'X' }, { vest: true, vestStandard: 'F' });
    expect(d.sex).toBeNull();
    expect(d.vest_standard).toBe('F');
  });

  it('canonical total = server finish − start, else client', () => {
    expect(canonicalTotalSeconds({ serverStartedAt: '2026-06-22T12:00:00Z', serverFinishedAt: '2026-06-22T12:40:00Z' })).toBe(2400);
    expect(canonicalTotalSeconds({ clientTotalSeconds: 2500 })).toBe(2500);
    expect(canonicalTotalSeconds({ clientTotalSeconds: -5 })).toBeNull(); // nonsense ignored (E3)
  });

  it('shouldLockDob only on first submission with a DOB', () => {
    expect(shouldLockDob({ birthdate: '1990-01-01', birthdate_locked: false })).toBe(true);
    expect(shouldLockDob({ birthdate: '1990-01-01', birthdate_locked: true })).toBe(false);
    expect(shouldLockDob({})).toBe(false);
  });
});

describe('finalizeLogic — buildFinalizeUpdate', () => {
  const base = {
    profile: { sex: 'M', birthdate: '1990-01-01', country: 'US', display_name: 'Mike', birthdate_locked: false },
    declaration: { vest: false, partition: 'partitioned' },
    serverStartedAt: '2026-06-22T12:00:00Z', serverFinishedAt: '2026-06-22T12:45:00Z',
    events: EVENTS, asOf: '2026-06-22',
  };

  it('a clean verified-pending attempt is visible and event-assigned', () => {
    const { update } = buildFinalizeUpdate({ ...base, metrics: { totalSeconds: 2700, vest: false } });
    expect(update.tier).toBe('verified_pending');
    expect(update.submitted_to_leaderboard).toBe(true);
    expect(update.status).toBe('submitted');
    expect(update.event_id).toBe('ev-found');
    expect(update.total_time_seconds).toBe(2700); // 45:00 server-derived
    expect(update.age_bracket).toBe('35-39');
  });

  it('honor-capped attempt is honor tier (still visible)', () => {
    const { update } = buildFinalizeUpdate({ ...base, honorCapped: true, metrics: { totalSeconds: 2700, vest: false } });
    expect(update.tier).toBe('honor');
    expect(update.submitted_to_leaderboard).toBe(true);
  });

  it('duplicate video → block flag → hidden from board', () => {
    const { update } = buildFinalizeUpdate({ ...base, duplicateVideo: true, metrics: { totalSeconds: 2700 } });
    expect(update.flags.some((f) => f.code === 'DUPLICATE_VIDEO')).toBe(true);
    expect(update.submitted_to_leaderboard).toBe(false);
  });

  it('recomputes plausibility flags and de-dupes against capture flags', () => {
    const { update } = buildFinalizeUpdate({
      ...base,
      captureFlags: [makeFlag('RUN_TOO_FAST', { leg: 1, fromCapture: true })],
      metrics: { totalSeconds: 1500, vest: false, legPaces: [200, 260] }, // implausible time + fast leg
    });
    const codes = update.flags.map((f) => f.code);
    expect(codes).toContain('TIME_IMPLAUSIBLE');
    expect(codes.filter((c) => c === 'RUN_TOO_FAST')).toHaveLength(1); // de-duped
    // capture flag kept (its detail), not the recomputed duplicate
    expect(update.flags.find((f) => f.code === 'RUN_TOO_FAST').detail.fromCapture).toBe(true);
  });
});
