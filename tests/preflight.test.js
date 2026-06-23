import { describe, it, expect } from 'vitest';
import {
  evaluateBattery, evaluateStorage, gpsFirstFixOk, evaluateFirstFix,
  FramingCheck, framingGuidance, Preflight, STATUS,
  MIN_FREE_STORAGE_BYTES,
} from '../src/preflight.js';

function fullFrame(score = 0.9) { return Array.from({ length: 17 }, () => ({ x: 0, y: 0, score })); }

describe('preflight — pure evaluators', () => {
  it('battery: ≥50% pass, <50% warn, unknown warn', () => {
    expect(evaluateBattery(0.8).status).toBe(STATUS.PASS);
    expect(evaluateBattery(0.4).status).toBe(STATUS.WARN);
    expect(evaluateBattery(null).status).toBe(STATUS.WARN);
  });

  it('storage: ≥4 GB pass, less blocks', () => {
    expect(evaluateStorage(MIN_FREE_STORAGE_BYTES).status).toBe(STATUS.PASS);
    expect(evaluateStorage(2e9).status).toBe(STATUS.BLOCK);
    expect(evaluateStorage(null).status).toBe(STATUS.WARN);
  });

  it('GPS first fix: ≤25 m pass, worse blocks', () => {
    expect(gpsFirstFixOk(20)).toBe(true);
    expect(gpsFirstFixOk(30)).toBe(false);
    expect(evaluateFirstFix(15).status).toBe(STATUS.PASS);
    expect(evaluateFirstFix(50).status).toBe(STATUS.BLOCK);
  });
});

describe('preflight — framing check', () => {
  it('passes after 3 continuous seconds of all 17 keypoints', () => {
    const fc = new FramingCheck();
    expect(fc.update(fullFrame(), 0).passed).toBe(false);
    expect(fc.update(fullFrame(), 1500).passed).toBe(false);
    expect(fc.update(fullFrame(), 3000).passed).toBe(true);
  });

  it('resets when a keypoint drops out', () => {
    const fc = new FramingCheck();
    fc.update(fullFrame(), 0);
    const dropped = fullFrame(); dropped[16] = { x: 0, y: 0, score: 0.1 }; // ankle lost
    fc.update(dropped, 1500);
    expect(fc.heldMs).toBe(0);
    expect(fc.update(fullFrame(), 2000).passed).toBe(false); // only 0 ms held again
  });

  it('framingGuidance suggests the fix', () => {
    const noLegs = fullFrame(); noLegs[15].score = 0.1; noLegs[16].score = 0.1;
    expect(framingGuidance(noLegs)).toMatch(/feet/i);
    const noHead = fullFrame(); [0, 1, 2, 3, 4].forEach((i) => (noHead[i].score = 0.1));
    expect(framingGuidance(noHead)).toMatch(/head/i);
  });
});

describe('preflight — checklist engine', () => {
  const goodDeps = {
    getBatteryLevel: async () => 0.8,
    getFreeBytes: async () => 5e9,
    requestCameraMic: async () => true,
    getConsents: async () => ({ tos: true, video_license: true }),
    serverReachable: async () => true,
    getFirstFix: async () => 15,
  };

  it('all green → verified path allowed', async () => {
    const pf = new Preflight(goodDeps, { vest: false, partition: 'partitioned' });
    const s = await pf.runAll();
    expect(s.canStartVerified).toBe(true);
    expect(s.honorCapped).toBe(false);
  });

  it('insufficient storage blocks the verified path', async () => {
    const pf = new Preflight({ ...goodDeps, getFreeBytes: async () => 2e9 }, {});
    const s = await pf.runAll();
    expect(s.canStartVerified).toBe(false);
    expect(s.blocking).toContain('storage');
  });

  it('missing camera permission blocks', async () => {
    const pf = new Preflight({ ...goodDeps, requestCameraMic: async () => false }, {});
    const s = await pf.runAll();
    expect(s.canStartVerified).toBe(false);
    expect(s.blocking).toContain('camera');
  });

  it('treadmill honor-caps and skips the GPS check', async () => {
    const pf = new Preflight(goodDeps, { treadmill: true });
    const s = await pf.runAll();
    expect(s.honorCapped).toBe(true);
    expect(s.honorCapReasons).toContain('treadmill');
    expect(s.results.gps).toBeUndefined();
  });

  it('GPS failure blocks verified but offers honor-capped calisthenics-only', async () => {
    const pf = new Preflight({ ...goodDeps, getFirstFix: async () => 50 }, {});
    const s = await pf.runAll();
    expect(s.canStartVerified).toBe(false);
    expect(s.honorCapped).toBe(true);
    expect(s.honorCapReasons).toContain('gps_fail');
  });

  it('missing consent blocks', async () => {
    const pf = new Preflight({ ...goodDeps, getConsents: async () => ({ tos: true, video_license: false }) }, {});
    const s = await pf.runAll();
    expect(s.canStartVerified).toBe(false);
    expect(s.blocking).toContain('consent');
  });
});
