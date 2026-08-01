import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { Journal } from '../src/journal.js';
import { SegmentLedger, frameCoverage, TARGETS } from '../src/segmentLedger.js';

let dbCounter = 0;

// Squat knee-angle frame (full body coverage, score 0.9).
// Generic visible-pose frame (any exercise) — legacy knee-angle synth.
function kneeFrame(deg) {
  const kps = Array.from({ length: 17 }, () => ({ x: 0, y: 0, score: 0.9 }));
  const r = (deg * Math.PI) / 180;
  const ankle = { x: 100 * Math.sin(r), y: -100 * Math.cos(r), score: 0.9 };
  kps[11] = { x: 0, y: -100, score: 0.9 }; kps[12] = { x: 0, y: -100, score: 0.9 };
  kps[13] = { x: 0, y: 0, score: 0.9 };    kps[14] = { x: 0, y: 0, score: 0.9 };
  kps[15] = { ...ankle };                  kps[16] = { ...ankle };
  return kps;
}

function squatFrame(ratio, score = 0.9) {
  const kps = Array.from({ length: 17 }, () => ({ x: 0, y: 0, score }));
  kps[5] = { x: -10, y: -200, score }; kps[6] = { x: 10, y: -200, score };   // shoulders
  kps[11] = { x: -10, y: -100, score }; kps[12] = { x: 10, y: -100, score }; // hips
  const kneeY = -100 + 100 * ratio;
  kps[13] = { x: -10, y: kneeY, score }; kps[14] = { x: 10, y: kneeY, score };
  kps[15] = { x: -10, y: kneeY + 100, score }; kps[16] = { x: 10, y: kneeY + 100, score };
  return kps;
}

describe('segmentLedger', () => {
  let journal, ledger, repEvents;
  beforeEach(async () => {
    dbCounter += 1;
    journal = new Journal(`seg-test-${dbCounter}`);
    await journal.open();
    repEvents = [];
    let offset = 0;
    ledger = new SegmentLedger({
      journal, attemptId: 'a1',
      getVideoOffsetMs: () => (offset += 100),
      onRepEvent: (e) => repEvents.push(e),
    });
  });

  it('frameCoverage counts visible body keypoints', () => {
    const full = Array.from({ length: 17 }, () => ({ x: 0, y: 0, score: 0.9 }));
    expect(frameCoverage(full)).toBe(1);
    const half = full.map((k, i) => (i % 2 === 0 ? { ...k, score: 0.1 } : k));
    expect(frameCoverage(half)).toBeGreaterThan(0);
    expect(frameCoverage(half)).toBeLessThan(1);
  });

  it('counts a squat rep within a segment and journals the rep event', async () => {
    await ledger.startSegment('squats', 0);
    for (const [i, r] of [1.0, 0.4, 1.0].entries()) ledger.onFrame(squatFrame(r), i * 1000);
    expect(ledger.counts.squats).toBe(1);
    expect(repEvents).toHaveLength(1);
    expect(repEvents[0]).toMatchObject({ exercise: 'squats', accepted: true, video_part: 0 });
    expect(repEvents[0].video_offset_ms).toBeGreaterThan(0);
    await ledger.flush();
    const journaled = await journal.getRepEvents('a1');
    expect(journaled).toHaveLength(1);
  });

  it('closing a segment records pose_quality and ai_reps', async () => {
    await ledger.startSegment('squats', 0);
    for (const [i, r] of [1.0, 0.4, 1.0].entries()) ledger.onFrame(squatFrame(r), i * 1000);
    const seg = await ledger.endSegment();
    expect(seg.exercise).toBe('squats');
    expect(seg.ai_reps).toBe(1);
    expect(seg.pose_quality).toBeCloseTo(1, 5); // full coverage frames
    expect(seg.video_offset_end_ms).toBeGreaterThan(seg.video_offset_start_ms);
    const segs = await journal.getSegments('a1');
    expect(segs).toHaveLength(1);
  });

  it('tapping a new exercise closes the previous segment', async () => {
    await ledger.startSegment('squats', 0);
    ledger.onFrame(kneeFrame(170), 0);
    await ledger.startSegment('pushups', 0);
    expect(ledger.segments).toHaveLength(1);
    expect(ledger.segments[0].exercise).toBe('squats');
    expect(ledger.currentExercise).toBe('pushups');
  });

  it('rest segments have no rep counter', async () => {
    await ledger.startSegment('rest', 0);
    ledger.onFrame(kneeFrame(90), 0);
    expect(ledger.counts.squats).toBe(0);
    expect(ledger.currentExercise).toBe('rest');
  });

  it('caps counts at the Murph targets', () => {
    expect(TARGETS).toEqual({ pullups: 100, pushups: 200, squats: 300 });
  });

  it('emits a KNN hint after >10 s of disagreement', async () => {
    const hints = [];
    const l = new SegmentLedger({ journal, attemptId: 'a2', onHint: (h) => hints.push(h) });
    await l.startSegment('pushups', 0);
    l.onFrame(kneeFrame(170), 0, 'squats');      // disagreement starts at t=0
    l.onFrame(kneeFrame(170), 5000, 'squats');   // still disagreeing, < 10 s
    expect(hints.filter(Boolean)).toHaveLength(0);
    l.onFrame(kneeFrame(170), 11000, 'squats');  // > 10 s → hint
    expect(hints.filter(Boolean)).toHaveLength(1);
    expect(hints.find(Boolean)).toMatchObject({ tapped: 'pushups', looksLike: 'squats' });
  });
});
