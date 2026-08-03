// Rep-model eval — replays EVERY labeled fixture in qa/fixtures/ through the
// PRODUCTION FormRepCounter and enforces each fixture's counted-rep bounds.
// Runs as part of `npm test`: a gate change that passes synthetic tests but
// regresses on real footage fails here. Run alone:
//   npx vitest run qa/eval.test.js
//
// Fixtures are produced headlessly (qa/tools/extract-keypoints.cjs — MoveNet
// via tfjs-node over ffmpeg-extracted, letterboxed 256x192 PNG frames at
// 15 fps, the production detection cap). Ground truth is athlete-confirmed.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { FormRepCounter } from '../src/exercises.js';

const dir = new URL('./fixtures/', import.meta.url);
const FIXTURES = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ name: f, fx: JSON.parse(readFileSync(new URL(f, dir))) }))
  .filter(({ fx }) => fx.fixture_version === 'eval-v1');

describe.each(FIXTURES)('rep-model eval — $name', ({ fx }) => {
  it('production counter stays within the fixture bounds', () => {
    const FRAMES = fx.frames.map(([t, kps]) => [t, kps.map(([x, y, score]) => ({ x, y, score }))]);
    const rows = [];
    let counted = 0, trueReps = 0;
    for (const set of fx.ground_truth.sets.filter((s) => s.exercise !== 'rest')) {
      const c = new FormRepCounter(set.exercise);
      for (const [t, kps] of FRAMES.filter(([t2]) => t2 >= set.start_ms && t2 < set.end_ms)) c.update(kps, t);
      rows.push({ set: `${set.exercise}@${set.start_ms / 1000}s (${set.view})`, true_reps: set.reps, counted: c.count, noreps: c.norepCount });
      counted += c.count;
      trueReps += set.reps;
    }
    console.table(rows);
    console.log(`${fx.source.split(' ')[0]}: ${counted}/${trueReps} counted — bounds [${fx.eval_bounds.min_counted}, ${fx.eval_bounds.max_counted}] (${fx.eval_bounds.note})`);
    expect(counted).toBeGreaterThanOrEqual(fx.eval_bounds.min_counted);
    expect(counted).toBeLessThanOrEqual(fx.eval_bounds.max_counted);
  });
});
