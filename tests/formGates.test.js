import { describe, it, expect } from 'vitest';
import {
  angleBetween, kneeAngle, elbowAngle, noseAboveWrist, bodylineDeviation,
  FormRepCounter,
} from '../src/exercises.js';

// ── Synthetic keypoint frames (COCO-17) ──────────────────────────────
function baseKps(score = 0.9) {
  return Array.from({ length: 17 }, () => ({ x: 0, y: 0, score }));
}

// Squat frame (v2 gate): hip sits `ratio` torso-lengths above the knee line.
// torso = 100 px (shoulders at -200, hips at -100); knees at -100 + 100·ratio.
function squatFrame(ratio, score = 0.9) {
  const kps = baseKps(score);
  kps[5] = { x: -10, y: -200, score }; kps[6] = { x: 10, y: -200, score }; // shoulders
  kps[11] = { x: -10, y: -100, score }; kps[12] = { x: 10, y: -100, score }; // hips
  const kneeY = -100 + 100 * ratio;
  kps[13] = { x: -10, y: kneeY, score }; kps[14] = { x: 10, y: kneeY, score }; // knees
  kps[15] = { x: -10, y: kneeY + 100, score }; kps[16] = { x: 10, y: kneeY + 100, score }; // ankles
  return kps;
}

// Knee angle θ at the knee (hip above, ankle offset). Both legs identical.
function kneeFrame(deg, score = 0.9) {
  const kps = baseKps(score);
  const r = (deg * Math.PI) / 180;
  const ankle = { x: 100 * Math.sin(r), y: -100 * Math.cos(r), score };
  kps[11] = { x: 0, y: -100, score }; kps[12] = { x: 0, y: -100, score }; // hips above
  kps[13] = { x: 0, y: 0, score };    kps[14] = { x: 0, y: 0, score };    // knees
  kps[15] = { ...ankle };             kps[16] = { ...ankle };             // ankles
  return kps;
}

// Elbow angle θ; body-line colinear (vertical) unless bent flag set.
function elbowFrame(deg, { bodylineOk = true, score = 0.9 } = {}) {
  const kps = baseKps(score);
  const r = (deg * Math.PI) / 180;
  const wrist = { x: 100 * Math.sin(r), y: -100 * Math.cos(r), score };
  kps[5] = { x: 0, y: -100, score }; kps[6] = { x: 0, y: -100, score }; // shoulders
  kps[7] = { x: 0, y: 0, score };    kps[8] = { x: 0, y: 0, score };    // elbows
  kps[9] = { ...wrist };             kps[10] = { ...wrist };            // wrists
  // body-line: shoulderMid(0,-100) → hipMid → ankleMid. Colinear vertical = ok.
  const hipX = bodylineOk ? 0 : 120;  // bend the hip sideways to break colinearity
  kps[11] = { x: hipX, y: 0, score }; kps[12] = { x: hipX, y: 0, score };
  kps[15] = { x: 0, y: 100, score };  kps[16] = { x: 0, y: 100, score };
  return kps;
}

// Pull-up frame: elbow extension + nose vs wrist line. Self-contained so the
// wrist position drives BOTH the elbow angle and the nose-vs-wrist gate.
function pullupFrame({ elbowDeg, noseAbove, noseOffset = null, score = 0.9 }) {
  const kps = baseKps(score);
  const r = (elbowDeg * Math.PI) / 180;
  const wristY = -100 * Math.cos(r);
  const wrist = { x: 100 * Math.sin(r), y: wristY, score };
  kps[5] = { x: 0, y: -100, score }; kps[6] = { x: 0, y: -100, score }; // shoulders
  kps[7] = { x: 0, y: 0, score };    kps[8] = { x: 0, y: 0, score };    // elbows
  kps[9] = { ...wrist };             kps[10] = { ...wrist };            // wrists
  // nose rel. to wrist line; torso = 100 so offset 50 = 0.5 torso units
  const off = noseOffset != null ? noseOffset : (noseAbove ? -50 : 50);
  kps[0] = { x: 0, y: wristY + off, score };
  return kps;
}

describe('angle helpers', () => {
  it('angleBetween: colinear → 180°, right angle → 90°', () => {
    expect(angleBetween({ x: -1, y: 0 }, { x: 0, y: 0 }, { x: 1, y: 0 })).toBeCloseTo(180, 4);
    expect(angleBetween({ x: 0, y: -1 }, { x: 0, y: 0 }, { x: 1, y: 0 })).toBeCloseTo(90, 4);
  });

  it('kneeAngle / elbowAngle compute the synthesised angle', () => {
    expect(kneeAngle(kneeFrame(170)).deg).toBeCloseTo(170, 1);
    expect(kneeAngle(kneeFrame(90)).deg).toBeCloseTo(90, 1);
    expect(elbowAngle(elbowFrame(160)).deg).toBeCloseTo(160, 1);
  });

  it('returns null when keypoint confidence is too low', () => {
    expect(kneeAngle(kneeFrame(90, 0.1))).toBeNull();
    expect(elbowAngle(elbowFrame(90, { score: 0.1 }))).toBeNull();
  });

  it('noseAboveWrist detects crossing the wrist line', () => {
    expect(noseAboveWrist(pullupFrame({ elbowDeg: 60, noseAbove: true }))).toBe(true);
    expect(noseAboveWrist(pullupFrame({ elbowDeg: 170, noseAbove: false }))).toBe(false);
  });

  it('bodylineDeviation ~0 when colinear, large when bent', () => {
    expect(bodylineDeviation(elbowFrame(120, { bodylineOk: true }))).toBeLessThan(10);
    expect(bodylineDeviation(elbowFrame(120, { bodylineOk: false }))).toBeGreaterThan(20);
  });
});

describe('FormRepCounter — squats', () => {
  it('counts a full rep [stand, depth, stand] and emits an accepted event', () => {
    const events = [];
    const c = new FormRepCounter('squats', { onRepEvent: (e) => events.push(e) });
    [1.0, 0.4, 1.0].forEach((r, i) => c.update(squatFrame(r), i));
    expect(c.count).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ exercise: 'squats', accepted: true, norep_reason: null });
    expect(events[0].confidence).toBeGreaterThan(0.8);
  });

  it('rejects a half-depth attempt (hip never reaches knee level) as no-rep:rom', () => {
    const events = [];
    const c = new FormRepCounter('squats', { onRepEvent: (e) => events.push(e) });
    [1.0, 0.64, 1.0].forEach((r, i) => c.update(squatFrame(r), i));
    expect(c.count).toBe(0);
    expect(c.norepCount).toBe(1);
    expect(events[0]).toMatchObject({ accepted: false, norep_reason: 'rom' });
  });

  it('counts five reps', () => {
    const c = new FormRepCounter('squats');
    const seq = [1.0];
    for (let i = 0; i < 5; i++) seq.push(0.4, 1.0);
    seq.forEach((r, i) => c.update(squatFrame(r), i));
    expect(c.count).toBe(5);
  });
});

describe('FormRepCounter — pushups', () => {
  it('counts a full rep [170,80,170]', () => {
    const c = new FormRepCounter('pushups');
    [170, 80, 170].forEach((d, i) => c.update(elbowFrame(d), i));
    expect(c.count).toBe(1);
  });

  it('still counts but flags bodyline as advisory', () => {
    const events = [];
    const c = new FormRepCounter('pushups', { onRepEvent: (e) => events.push(e) });
    c.update(elbowFrame(170), 0);                          // top, ok
    c.update(elbowFrame(80, { bodylineOk: false }), 1);    // bottom, body sagged
    c.update(elbowFrame(170), 2);                          // top
    expect(c.count).toBe(1);
    expect(events[0]).toMatchObject({ accepted: true, advisory: 'bodyline' });
  });
});

describe('FormRepCounter — pullups', () => {
  it('counts a rep: hang(extended) → chin over bar → hang', () => {
    const events = [];
    const c = new FormRepCounter('pullups', { onRepEvent: (e) => events.push(e) });
    c.update(pullupFrame({ elbowDeg: 170, noseAbove: false }), 0); // hang (home)
    c.update(pullupFrame({ elbowDeg: 60, noseAbove: true }), 1);   // chin over bar (away)
    c.update(pullupFrame({ elbowDeg: 170, noseAbove: false }), 2); // back to hang (home)
    expect(c.count).toBe(1);
    expect(events[0]).toMatchObject({ exercise: 'pullups', accepted: true });
  });

  it('rejects a partial pull (never clears the bar) as no-rep:rom', () => {
    const c = new FormRepCounter('pullups');
    c.update(pullupFrame({ elbowDeg: 170, noseAbove: false }), 0);       // dead hang (−0.5 torso)
    c.update(pullupFrame({ elbowDeg: 120, noseOffset: 10 }), 1);         // pulled close, nose still below bar (−0.1)
    c.update(pullupFrame({ elbowDeg: 170, noseAbove: false }), 2);       // back to hang
    expect(c.count).toBe(0);
    expect(c.norepCount).toBe(1);
  });
});
