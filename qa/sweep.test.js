// Threshold sweep for rep-standards v2 candidates, against the labeled
// fixture. Replays candidate home/away gates through the same state machine
// semantics as FormRepCounter (home → away → home = rep; home → home = no-rep)
// and scores every combination on all six sets + false positives in the rest
// window and cross-exercise windows. Run:
//   npx vitest run qa/sweep.test.js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { kneeAngle, elbowAngle } from '../src/exercises.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/img6422.json', import.meta.url)));
const FRAMES = fixture.frames.map(([t, kps]) => [t, kps.map(([x, y, score]) => ({ x, y, score }))]);
const SETS = fixture.ground_truth.sets;

const MINCONF = 0.3;
function torsoLen(k) {
  const shx = (k[5].x + k[6].x) / 2, shy = (k[5].y + k[6].y) / 2;
  const hx = (k[11].x + k[12].x) / 2, hy = (k[11].y + k[12].y) / 2;
  return Math.hypot(shx - hx, shy - hy);
}
function conf(k, idxs) { return Math.min(...idxs.map((i) => k[i]?.score ?? 0)); }

function hipAboveKnee(k) {
  if (Math.max(conf(k, [11, 13]), conf(k, [12, 14])) < MINCONF || conf(k, [5, 6, 11, 12]) < MINCONF) return null;
  const t = torsoLen(k);
  if (t <= 1) return null;
  return ((k[13].y + k[14].y) / 2 - (k[11].y + k[12].y) / 2) / t;
}
function noseBelowWrist(k) {
  if ((k[0]?.score ?? 0) < MINCONF) return null;
  const ws = [k[9], k[10]].filter((w) => (w?.score ?? 0) >= MINCONF);
  if (!ws.length) return null;
  const t = torsoLen(k);
  if (t <= 1) return null;
  return (ws.reduce((s, w) => s + w.y, 0) / ws.length - k[0].y) / t; // + = nose above wrist
}

// Generic cycle machine mirroring FormRepCounter semantics.
function replay(frames, signalFn) {
  let state = 'unknown', reps = 0, noreps = 0;
  for (const [, k] of frames) {
    const sig = signalFn(k);
    if (!sig) continue;
    if (state === 'unknown') { if (sig.home) state = 'home'; continue; }
    if (state === 'home') { if (!sig.home) state = sig.away ? 'away' : 'pending'; continue; }
    if (state === 'pending') {
      if (sig.away) state = 'away';
      else if (sig.home) { noreps += 1; state = 'home'; }
      continue;
    }
    if (state === 'away') { if (sig.home) { reps += 1; state = 'home'; } }
  }
  return { reps, noreps };
}

function windows(exercise) { return SETS.filter((s) => s.exercise === exercise); }
function frames(set) { return FRAMES.filter(([t]) => t >= set.start_ms && t < set.end_ms); }
function others(exercise) { return SETS.filter((s) => s.exercise !== exercise); }

function score(exercise, signalFn) {
  let counted = 0, trueReps = 0, noreps = 0, fp = 0;
  for (const s of windows(exercise)) {
    const r = replay(frames(s), signalFn);
    counted += r.reps; noreps += r.noreps; trueReps += s.reps;
  }
  for (const s of others(exercise)) fp += replay(frames(s), signalFn).reps;
  return { counted, trueReps, noreps, fp, err: Math.abs(counted - trueReps) + fp * 2 };
}

describe('threshold sweep', () => {
  it('squats: hip-above-knee ratio gates', () => {
    const results = [];
    for (const home of [0.62, 0.66, 0.70, 0.74]) {
      for (const away of [0.42, 0.46, 0.50, 0.54, 0.58]) {
        if (home - away < 0.1) continue;
        const fn = (k) => { const v = hipAboveKnee(k); return v == null ? null : { home: v > home, away: v < away }; };
        results.push({ home, away, ...score('squats', fn) });
      }
    }
    results.sort((a, b) => a.err - b.err);
    console.table(results.slice(0, 8));
    expect(results.length).toBeGreaterThan(0);
  });

  it('pushups: widened elbow-angle gates', () => {
    const results = [];
    for (const up of [135, 140, 145, 150, 155]) {
      for (const down of [95, 100, 105, 110, 115]) {
        if (up - down < 25) continue;
        const fn = (k) => { const e = elbowAngle(k); return e ? { home: e.deg > up, away: e.deg < down } : null; };
        results.push({ up, down, ...score('pushups', fn) });
      }
    }
    results.sort((a, b) => a.err - b.err);
    console.table(results.slice(0, 8));
    expect(results.length).toBeGreaterThan(0);
  });

  it('pullups: nose-wrist ratio gates', () => {
    const results = [];
    for (const hang of [-0.15, -0.2, -0.25, -0.3, -0.35]) {
      for (const top of [-0.05, 0, 0.05, 0.1]) {
        const fn = (k) => { const v = noseBelowWrist(k); return v == null ? null : { home: v < hang, away: v > top }; };
        results.push({ hang, top, ...score('pullups', fn) });
      }
    }
    results.sort((a, b) => a.err - b.err);
    console.table(results.slice(0, 8));
    expect(results.length).toBeGreaterThan(0);
  });
});
