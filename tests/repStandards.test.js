import { describe, it, expect } from 'vitest';
import {
  STANDARDS, STANDARDS_JSON, HysteresisCounter, createSquatCounter,
  SQUAT_DOWN_KNEE_DEG, SQUAT_UP_KNEE_DEG,
} from '../src/repStandards.js';

// Drive a counter with a sequence of knee angles; return final rep count.
function feed(counter, angles) {
  for (const a of angles) counter.update(a);
  return counter.reps;
}

// ── Ported 1:1 from the Python repo's tests/test_squats.py ───────────
describe('repStandards — squat hysteresis (ported from murph/tests/test_squats.py)', () => {
  it('test_initial_state', () => {
    const c = createSquatCounter();
    expect(c.reps).toBe(0);
    expect(c.state).toBe('up');
  });

  it('test_single_full_rep — [170,90,170] → 1', () => {
    const c = createSquatCounter();
    expect(feed(c, [170, 90, 170])).toBe(1);
    expect(c.state).toBe('up');
  });

  it('test_five_reps — [170,80]*5 + [170] → 5', () => {
    const c = createSquatCounter();
    const cycle = [];
    for (let i = 0; i < 5; i++) cycle.push(170, 80);
    cycle.push(170);
    expect(feed(c, cycle)).toBe(5);
  });

  it('test_half_depth_does_not_count — [170,120,170] → 0', () => {
    const c = createSquatCounter();
    expect(feed(c, [170, 120, 170])).toBe(0);
  });

  it('test_partial_extension_does_not_count — [170,80,140] → 0, state down', () => {
    const c = createSquatCounter();
    expect(feed(c, [170, 80, 140])).toBe(0);
    expect(c.state).toBe('down');
  });

  it('test_none_frames_do_not_change_state', () => {
    const c = createSquatCounter();
    c.update(170);
    c.update(null);
    c.update(80);
    c.update(null);
    c.update(170);
    expect(c.reps).toBe(1);
  });

  it('test_invalid_thresholds_raise', () => {
    expect(() => new HysteresisCounter(160, 100)).toThrow();
    expect(() => new HysteresisCounter(100, 100)).toThrow();
  });
});

describe('repStandards — constants & JSON export (v2)', () => {
  it('legacy v1 squat constants stay Python-SquatCounter-identical', () => {
    expect(SQUAT_DOWN_KNEE_DEG).toBe(100);
    expect(SQUAT_UP_KNEE_DEG).toBe(165);
    expect(STANDARDS.squats.legacy_v1.down_threshold).toBe(100);
    expect(STANDARDS.squats.legacy_v1.up_threshold).toBe(165);
  });

  it('v2 gates: viewpoint-robust metrics tuned on real footage', () => {
    expect(STANDARDS.squats.metric).toBe('hip_above_knee_torso_ratio');
    expect(STANDARDS.squats.home_threshold).toBe(0.70);
    expect(STANDARDS.squats.away_threshold).toBe(0.58);
    expect(STANDARDS.pushups.up_threshold).toBe(145);
    expect(STANDARDS.pushups.down_threshold).toBe(100);
    expect(STANDARDS.pushups.bodyline_advisory).toBe(true);
    expect(STANDARDS.pullups.metric).toBe('nose_wrist_torso_ratio');
    expect(STANDARDS.pullups.top_threshold).toBe(0);
    expect(STANDARDS.pullups.hang_threshold).toBe(-0.30);
  });

  it('STANDARDS_JSON is valid pure-data JSON round-trippable for the Python repo', () => {
    const parsed = JSON.parse(STANDARDS_JSON);
    expect(parsed).toEqual(STANDARDS);
    expect(parsed.version).toBe('rep-standards-v2');
  });

  it('reset clears reps and state', () => {
    const c = createSquatCounter();
    feed(c, [170, 90, 170]);
    expect(c.reps).toBe(1);
    c.reset();
    expect(c.reps).toBe(0);
    expect(c.state).toBe('up');
  });
});
