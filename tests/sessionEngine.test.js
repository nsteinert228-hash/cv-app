import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { SessionEngine, PHASES, DuplicateSessionError, recoverSession, LEGACY_KEY } from '../src/sessionEngine.js';
import { Journal } from '../src/journal.js';

let dbN = 0;

// Controllable clock: monotonic + wall advance together via tick().
function makeClock() {
  const c = { mono: 1000, wall: 1_700_000_000_000 };
  return {
    now: () => c.mono,
    wallNow: () => c.wall,
    tick: (ms) => { c.mono += ms; c.wall += ms; },
    setWall: (w) => { c.wall = w; },
  };
}

function stubGpsFactory() {
  return () => ({
    start() {},
    injectSample() { return { accepted: true }; },
    finalize() { return { distanceM: 1609.34, durationS: 480, legComplete: true, flags: [], samples: [], startPoint: { lat: 40, lng: -74 }, endPoint: { lat: 40, lng: -74 } }; },
    stop: async () => {},
  });
}

async function freshEngine(overrides = {}) {
  dbN += 1;
  const journal = new Journal(`engine-test-${dbN}`); await journal.open();
  const clock = makeClock();
  const events = [];
  const engine = new SessionEngine({
    journal,
    data: { createAttempt: async () => ({ id: `att-${dbN}` }) },
    now: clock.now, wallNow: clock.wallNow,
    postSessionEvent: async (e) => { events.push(e); return { server_time: clock.wallNow() }; },
    createGpsTracker: stubGpsFactory(),
    ...overrides,
  });
  return { engine, journal, clock, events };
}

describe('sessionEngine — phase machine & timing', () => {
  it('walks setup → run1 → … → finish and computes transition seconds', async () => {
    const { engine, clock } = await freshEngine();
    await engine.start({ vest: false });
    expect(engine.phase).toBe(PHASES.RUN1);
    expect(engine.attemptId).toBe('att-1');

    clock.tick(480_000);                       // run mile 1
    await engine.completeRun1();
    expect(engine.phase).toBe(PHASES.TRANSITION1);

    clock.tick(12_000);                        // 12 s setting up camera
    await engine.beginCalisthenics();
    expect(engine.phase).toBe(PHASES.CALISTHENICS);
    expect(engine.transition1Seconds).toBeCloseTo(12, 1);

    clock.tick(1_200_000);                     // calisthenics block
    await engine.completeCalisthenics();
    expect(engine.phase).toBe(PHASES.TRANSITION2);

    clock.tick(8_000);                         // 8 s grabbing phone
    await engine.beginRun2();
    expect(engine.phase).toBe(PHASES.RUN2);
    expect(engine.transition2Seconds).toBeCloseTo(8, 1);

    clock.tick(500_000);                       // run mile 2
    const summary = await engine.finish();
    expect(engine.phase).toBe(PHASES.FINISH);
    // Canonical total = server finish − server start (wall advanced in lockstep).
    expect(summary.totalTimeSeconds).toBeCloseTo((480_000 + 12_000 + 1_200_000 + 8_000 + 500_000) / 1000, 0);
  });

  it('flags CLOCK_DRIFT when server and client clocks disagree > 5 s', async () => {
    const { engine, clock } = await freshEngine({
      postSessionEvent: async () => ({ server_time: clock.wallNow() + 10_000 }), // 10 s ahead
    });
    await engine.start({});
    expect(engine.flags.some((f) => f.code === 'CLOCK_DRIFT')).toBe(true);
  });

  it('queues offline and flags OFFLINE_EVENTS when session-event fails', async () => {
    const { engine } = await freshEngine({
      postSessionEvent: async () => { throw new Error('network down'); },
    });
    await engine.start({});
    expect(engine.phase).toBe(PHASES.RUN1); // not blocked by offline
    expect(engine.flags.some((f) => f.code === 'OFFLINE_EVENTS')).toBe(true);
  });

  it('throws DuplicateSessionError when session-event reports a duplicate (E2)', async () => {
    const { engine } = await freshEngine({
      postSessionEvent: async () => ({ duplicate: true, existing_attempt_id: 'other' }),
    });
    await expect(engine.start({})).rejects.toBeInstanceOf(DuplicateSessionError);
  });

  it('aggregates per-leg GPS flags onto the attempt at finish', async () => {
    const gpsWithFlag = () => ({
      start() {}, injectSample() {}, stop: async () => {},
      finalize() { return { distanceM: 1609.34, durationS: 200, legComplete: true, flags: [{ code: 'RUN_TOO_FAST', detail: { paceSPerMi: 200 } }], samples: [], startPoint: { lat: 40, lng: -74 }, endPoint: { lat: 40, lng: -74 } }; },
    });
    const { engine, clock } = await freshEngine({ createGpsTracker: gpsWithFlag });
    await engine.start({});
    clock.tick(200_000); await engine.completeRun1();
    await engine.beginCalisthenics();
    await engine.completeCalisthenics();
    await engine.beginRun2();
    clock.tick(200_000); await engine.finish();
    expect(engine.flags.some((f) => f.code === 'RUN_TOO_FAST')).toBe(true);
  });
});

describe('sessionEngine — recovery', () => {
  it('recoverSession returns a journal snapshot and flags a legacy key', async () => {
    dbN += 1;
    const journal = new Journal(`engine-recover-${dbN}`); await journal.open();
    await journal.saveAttempt({ attemptId: 'r1', status: 'in_progress', phase: 'calisthenics', clientStartedAt: 123 });
    const fakeStorage = { _v: 'x', getItem() { return this._v; }, removeItem() { this._v = null; } };
    const { snapshot, legacy } = await recoverSession(journal, fakeStorage);
    expect(snapshot.attemptId).toBe('r1');
    expect(legacy).toBe(true);
  });

  it('recoverSession returns null snapshot when nothing is resumable', async () => {
    dbN += 1;
    const journal = new Journal(`engine-recover-${dbN}`); await journal.open();
    const { snapshot, legacy } = await recoverSession(journal, { getItem: () => null });
    expect(snapshot).toBeNull();
    expect(legacy).toBe(false);
  });
});
