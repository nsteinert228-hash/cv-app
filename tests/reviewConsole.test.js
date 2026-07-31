import { describe, it, expect } from 'vitest';
import { WatchTracker, claimState, buildAdjusted, fmtMs, judgmentsArray, TICK_SLACK_MS } from '../src/reviewConsole.js';
import { assembleWatchList, validateCoverage } from '../src/reviewLogic.js';

// ── WatchTracker ──────────────────────────────────────────────────────

describe('reviewConsole — WatchTracker', () => {
  it('accumulates continuous playback into one interval', () => {
    const t = new WatchTracker();
    let wall = 1000;
    for (let ms = 0; ms <= 5000; ms += 250) {
      t.tick(0, ms, wall, 1);
      wall += 250;
    }
    expect(t.intervals()).toEqual([{ part: 0, start_ms: 0, end_ms: 5000 }]);
  });

  it('tolerates sparse timeupdate at 8× (2 s media per 250 ms wall)', () => {
    const t = new WatchTracker();
    let wall = 0;
    for (let ms = 0; ms <= 40_000; ms += 2000) {
      t.tick(0, ms, wall, 8);
      wall += 250;
    }
    expect(t.intervals()).toHaveLength(1);
    expect(t.intervals()[0]).toEqual({ part: 0, start_ms: 0, end_ms: 40_000 });
  });

  it('a forward seek splits the interval', () => {
    const t = new WatchTracker();
    t.tick(0, 0, 0, 1);
    t.tick(0, 500, 500, 1);
    // Jump far beyond wall-clock × rate + slack:
    t.tick(0, 60_000, 1000, 1);
    t.tick(0, 60_500, 1500, 1);
    expect(t.intervals()).toEqual([
      { part: 0, start_ms: 0, end_ms: 500 },
      { part: 0, start_ms: 60_000, end_ms: 60_500 },
    ]);
  });

  it('a backward seek splits the interval', () => {
    const t = new WatchTracker();
    t.tick(0, 10_000, 0, 1);
    t.tick(0, 10_500, 500, 1);
    t.tick(0, 2000, 1000, 1);
    t.tick(0, 2500, 1500, 1);
    expect(t.intervals()).toEqual([
      { part: 0, start_ms: 10_000, end_ms: 10_500 },
      { part: 0, start_ms: 2000, end_ms: 2500 },
    ]);
  });

  it('a part switch splits the interval', () => {
    const t = new WatchTracker();
    t.tick(0, 0, 0, 1);
    t.tick(0, 1000, 1000, 1);
    t.tick(1, 0, 2000, 1);
    t.tick(1, 1000, 3000, 1);
    expect(t.intervals()).toEqual([
      { part: 0, start_ms: 0, end_ms: 1000 },
      { part: 1, start_ms: 0, end_ms: 1000 },
    ]);
  });

  it('break_ closes the open interval; zero-length intervals are dropped', () => {
    const t = new WatchTracker();
    t.tick(0, 100, 0, 1);
    t.break_();                       // 100→100: zero-length, dropped
    t.tick(0, 200, 500, 1);
    t.tick(0, 700, 1000, 1);
    t.break_();
    expect(t.intervals()).toEqual([{ part: 0, start_ms: 200, end_ms: 700 }]);
  });

  it('cannot fake coverage by pausing wall-clock: paused gap > slack splits', () => {
    const t = new WatchTracker();
    t.tick(0, 0, 0, 1);
    // Same wall instant, media leapt past slack (scrub while "playing"):
    t.tick(0, TICK_SLACK_MS + 1, 0, 1);
    t.tick(0, TICK_SLACK_MS + 301, 300, 1);
    // Split: the pre-seek zero-length interval is dropped, and nothing
    // claims the skipped 0→slack range as watched.
    expect(t.intervals()).toEqual([
      { part: 0, start_ms: TICK_SLACK_MS + 1, end_ms: TICK_SLACK_MS + 301 },
    ]);
  });
});

// ── Coverage integration: tracker output satisfies reviewLogic gate ──

describe('reviewConsole — tracker ⇄ validateCoverage integration', () => {
  const segments = [
    { seq: 0, exercise: 'pullups', video_part: 0, video_offset_start_ms: 0, video_offset_end_ms: 120_000 },
  ];
  const watchList = assembleWatchList({ attemptId: 'itest', segments, repEvents: [], flags: [] });

  it('watching the full part covers every window', () => {
    const t = new WatchTracker();
    let wall = 0;
    for (let ms = 0; ms <= 120_000; ms += 1000) { t.tick(0, ms, wall, 8); wall += 130; }
    const { complete } = validateCoverage(watchList, t.intervals());
    expect(complete).toBe(true);
  });

  it('skipping the middle leaves spot-check windows uncovered', () => {
    const t = new WatchTracker();
    let wall = 0;
    for (let ms = 0; ms <= 31_000; ms += 1000) { t.tick(0, ms, wall, 1); wall += 1000; }
    const { complete, missing } = validateCoverage(watchList, t.intervals());
    expect(complete).toBe(false);
    expect(missing.length).toBeGreaterThan(0);
  });
});

// ── claimState ────────────────────────────────────────────────────────

describe('reviewConsole — claimState', () => {
  const now = Date.parse('2026-07-31T12:00:00Z');
  const attempt = { tier: 'verified_pending', user_id: 'athlete' };

  it('open when no active claim', () => {
    expect(claimState(attempt, [], 'me', now).state).toBe('open');
  });
  it('mine when I hold an unexpired claim', () => {
    const reviews = [{ reviewer_id: 'me', claimed_at: new Date(now - 10 * 60_000).toISOString(), decided_at: null }];
    expect(claimState(attempt, reviews, 'me', now).state).toBe('mine');
  });
  it('locked when another judge holds it; open again after expiry', () => {
    const fresh = [{ reviewer_id: 'other', claimed_at: new Date(now - 10 * 60_000).toISOString(), decided_at: null }];
    const stale = [{ reviewer_id: 'other', claimed_at: new Date(now - 31 * 60_000).toISOString(), decided_at: null }];
    expect(claimState(attempt, fresh, 'me', now).state).toBe('locked');
    expect(claimState(attempt, stale, 'me', now).state).toBe('open');
  });
  it('flags appeals (rejected tier back in the queue)', () => {
    expect(claimState({ ...attempt, tier: 'rejected' }, [], 'me', now).isAppeal).toBe(true);
  });
});

// ── buildAdjusted ─────────────────────────────────────────────────────

describe('reviewConsole — buildAdjusted', () => {
  const attempt = {
    claimed_pullups: 100, claimed_pushups: 200, claimed_squats: 300,
    division_vest: false, vest_weight_lb: null, division_partition: 'partitioned',
  };

  it('returns null when inputs match the claim', () => {
    const { adjusted, noteRequired } = buildAdjusted(attempt, {
      verified_pullups: 100, verified_pushups: 200, verified_squats: 300,
      division_vest: false, vest_weight_lb: null, division_partition: 'partitioned',
    });
    expect(adjusted).toBeNull();
    expect(noteRequired).toBe(false);
  });

  it('includes only the changed rep counts and requires a note', () => {
    const { adjusted, noteRequired } = buildAdjusted(attempt, {
      verified_pullups: 98, verified_pushups: 200, verified_squats: 300,
      division_vest: false, vest_weight_lb: null, division_partition: 'partitioned',
    });
    expect(adjusted).toEqual({ verified_pullups: 98 });
    expect(noteRequired).toBe(true);
  });

  it('captures division changes (vest, weight, partition)', () => {
    const { adjusted } = buildAdjusted(attempt, {
      verified_pullups: 100, verified_pushups: 200, verified_squats: 300,
      division_vest: true, vest_weight_lb: 20, division_partition: 'unbroken',
    });
    expect(adjusted).toEqual({ division_vest: true, vest_weight_lb: 20, division_partition: 'unbroken' });
  });
});

describe('reviewConsole — judgmentsArray', () => {
  it('emits the [{idx, verdict}] wire shape export-labels consumes', () => {
    expect(judgmentsArray({ 3: 'confirmed', 11: 'overturned' })).toEqual([
      { idx: 3, verdict: 'confirmed' },
      { idx: 11, verdict: 'overturned' },
    ]);
    expect(judgmentsArray({})).toEqual([]);
    expect(judgmentsArray(null)).toEqual([]);
  });
});

describe('reviewConsole — fmtMs', () => {
  it('formats mm:ss', () => {
    expect(fmtMs(0)).toBe('0:00');
    expect(fmtMs(65_000)).toBe('1:05');
    expect(fmtMs(30 * 60_000)).toBe('30:00');
    expect(fmtMs(-5)).toBe('0:00');
  });
});
