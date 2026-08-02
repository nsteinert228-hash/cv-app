// Rep-model eval — replays the labeled IMG_6422 keypoint fixture through the
// PRODUCTION FormRepCounter and prints per-set diagnostics. Run:
//   npx vitest run qa/eval.test.js
// This is the tuning workbench for repStandards thresholds: fast (no video,
// no MoveNet), deterministic, against athlete-confirmed ground truth.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { FormRepCounter, kneeAngle, elbowAngle, noseAboveWrist } from '../src/exercises.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/img6422.json', import.meta.url)));
const FRAMES = fixture.frames.map(([t, kps]) => [t, kps.map(([x, y, score]) => ({ x, y, score }))]);
const SETS = fixture.ground_truth.sets.filter((s) => s.exercise !== 'rest');

const q = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const fmt = (v) => (v == null ? '  — ' : String(Math.round(v)).padStart(4));

function windowFrames(set) {
  return FRAMES.filter(([t]) => t >= set.start_ms && t < set.end_ms);
}

// Candidate viewpoint-robust metrics (image-space, uniform-scale invariant).
function torsoLen(k) {
  const shx = (k[5].x + k[6].x) / 2, shy = (k[5].y + k[6].y) / 2;
  const hx = (k[11].x + k[12].x) / 2, hy = (k[11].y + k[12].y) / 2;
  return Math.hypot(shx - hx, shy - hy);
}
// Squat depth: hip height above knee line, in torso units (small/negative = deep).
function hipAboveKnee(k) {
  const hipY = (k[11].y + k[12].y) / 2;
  const kneeY = (k[13].y + k[14].y) / 2;
  const t = torsoLen(k);
  return t > 1 ? (kneeY - hipY) / t : null;   // + = hip above knee
}
// Pull-up: nose rise above wrist line in torso units (+ = nose above wrists).
function noseAboveWristRatio(k) {
  const wy = (k[9].y + k[10].y) / 2;
  const t = torsoLen(k);
  return t > 1 ? (wy - k[0].y) / t : null;
}
// Push-up depth: shoulder height above wrist line in torso units.
function shoulderAboveWrist(k) {
  const sy = (k[5].y + k[6].y) / 2;
  const wy = (k[9].y + k[10].y) / 2;
  const t = torsoLen(k);
  return t > 1 ? (wy - sy) / t : null;
}

describe('rep-model eval vs IMG_6422 ground truth', () => {
  it('replays each set through the production FormRepCounter', () => {
    const rows = [];
    let totalCounted = 0, totalTrue = 0;
    for (const set of SETS) {
      const events = [];
      const counter = new FormRepCounter(set.exercise, { onRepEvent: (e) => events.push(e) });
      for (const [t, kps] of windowFrames(set)) counter.update(kps, t);
      rows.push({ set: `${set.exercise}@${set.start_ms / 1000}s (${set.view})`, true_reps: set.reps, counted: counter.count, noreps: counter.norepCount });
      totalCounted += counter.count;
      totalTrue += set.reps;
    }
    console.table(rows);
    console.log(`TOTAL: ${totalCounted}/${totalTrue} counted`);
    expect(totalTrue).toBe(50);
    // Regression floor (rep-standards-v2.1, 2026-08-01): 50/50 on this fixture.
    // If a threshold change drops below this, it's a regression on real video.
    expect(totalCounted).toBeGreaterThanOrEqual(50);
  });

  it('prints signal distributions per set (tuning diagnostics)', () => {
    for (const set of SETS) {
      const frames = windowFrames(set);
      const knee = [], elbow = [], hak = [], nawr = [], saw = [], naw = [];
      for (const [, k] of frames) {
        const ka = kneeAngle(k); if (ka) knee.push(ka.deg);
        const ea = elbowAngle(k); if (ea) elbow.push(ea.deg);
        const h = hipAboveKnee(k); if (h != null) hak.push(h);
        const n = noseAboveWristRatio(k); if (n != null) nawr.push(n);
        const s = shoulderAboveWrist(k); if (s != null) saw.push(s);
        const a = noseAboveWrist(k); if (a != null) naw.push(a ? 1 : 0);
      }
      const line = (name, arr, scale = 1) =>
        `  ${name.padEnd(18)} p05 ${fmt(q(arr, 0.05) * scale)}  p25 ${fmt(q(arr, 0.25) * scale)}  p50 ${fmt(q(arr, 0.5) * scale)}  p75 ${fmt(q(arr, 0.75) * scale)}  p95 ${fmt(q(arr, 0.95) * scale)}  (n=${arr.length}/${frames.length})`;
      console.log(`\n■ ${set.exercise} @${set.start_ms / 1000}s — ${set.view}, true reps ${set.reps}`);
      console.log(line('kneeAngle°', knee));
      console.log(line('elbowAngle°', elbow));
      console.log(line('hipAboveKnee%t', hak, 100));
      console.log(line('noseAbvWrist%t', nawr, 100));
      console.log(line('shldrAbvWrist%t', saw, 100));
      console.log(line('noseAboveWrist01', naw, 100));
    }
    expect(true).toBe(true);
  });
});
