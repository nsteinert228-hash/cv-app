import { describe, it, expect } from 'vitest';
import {
  haversine, GpsLegProcessor, loopMismatchFlag, MILE_M,
} from '../src/gpsTracker.js';

const M_PER_DEG_LAT = 111195; // metres per degree of latitude (meridian)

// Build a straight northbound track: `count` samples, `stepM` apart, `dtMs` apart.
function walkNorth(count, { startLat = 40, startLng = -74, stepM = 20, dtMs = 5000, accuracy = 8, t0 = 0 } = {}) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      t: t0 + i * dtMs,
      lat: startLat + (i * stepM) / M_PER_DEG_LAT,
      lng: startLng,
      accuracy,
      speed: stepM / (dtMs / 1000),
    });
  }
  return out;
}

function feed(proc, samples) { for (const s of samples) proc.addSample(s); return proc; }
function hasFlag(flags, code) { return flags.some((f) => f.code === code); }

describe('haversine', () => {
  it('1° of latitude ≈ 111.2 km', () => {
    expect(haversine(40, -74, 41, -74)).toBeCloseTo(M_PER_DEG_LAT, -2);
  });
  it('zero distance for identical points', () => {
    expect(haversine(40, -74, 40, -74)).toBe(0);
  });
});

describe('GpsLegProcessor — filtering', () => {
  it('rejects low-accuracy samples (drift) and keeps distance small', () => {
    const proc = new GpsLegProcessor();
    // Stationary jitter, all with poor accuracy → rejected.
    const drift = [];
    for (let i = 0; i < 10; i++) drift.push({ t: i * 1000, lat: 40 + (i % 2) * 1e-5, lng: -74, accuracy: 60, speed: 0 });
    feed(proc, drift);
    expect(proc.rejectedCount).toBe(10);
    expect(proc.distanceM).toBe(0);
    expect(proc.sampleCount).toBe(0);
  });

  it('rejects a teleport jump (>7.5 m/s) and flags GPS_TELEPORT', () => {
    const proc = new GpsLegProcessor();
    feed(proc, walkNorth(5)); // normal ~20m steps
    const distBefore = proc.distanceM;
    // One impossible jump: +0.5° (~55 km) in 5 s.
    proc.addSample({ t: 5 * 5000, lat: 40.5, lng: -74, accuracy: 8, speed: 3 });
    expect(hasFlag(proc.flags, 'GPS_TELEPORT')).toBe(true);
    expect(proc.distanceM).toBeCloseTo(distBefore, 5); // jump not added
    expect(proc.rejectedCount).toBe(1);
  });

  it('flags GPS_GAP when accepted samples are > 15 s apart', () => {
    const proc = new GpsLegProcessor();
    proc.addSample({ t: 0, lat: 40, lng: -74, accuracy: 8 });
    // 30 m in 20 s = 1.5 m/s (legal speed) but a 20 s gap.
    proc.addSample({ t: 20000, lat: 40 + 30 / M_PER_DEG_LAT, lng: -74, accuracy: 8 });
    const gap = proc.flags.find((f) => f.code === 'GPS_GAP');
    expect(gap).toBeTruthy();
    expect(gap.detail.durationMs).toBe(20000);
  });
});

describe('GpsLegProcessor — leg completion', () => {
  it('completes the leg at 1609.34 m and interpolates the crossing time', () => {
    const proc = new GpsLegProcessor();
    feed(proc, walkNorth(90, { stepM: 20, dtMs: 5000 })); // ~1800 m total
    const r = proc.finalize();
    expect(r.legComplete).toBe(true);
    expect(r.crossing.distance).toBeCloseTo(MILE_M, 2);
    // Mile reached around 80.5 steps × 5 s ≈ 402 s, well before the last sample (445 s).
    expect(r.durationS).toBeGreaterThan(395);
    expect(r.durationS).toBeLessThan(410);
    expect(r.distanceM).toBeGreaterThan(MILE_M); // ran past the mark
    expect(hasFlag(r.flags, 'RUN_TOO_FAST')).toBe(false);
  });

  it('under-distance + manual end → RUN_MANUAL_END with shortfall, not complete', () => {
    const proc = new GpsLegProcessor();
    feed(proc, walkNorth(40, { stepM: 20, dtMs: 5000 })); // ~780 m
    const r = proc.finalize({ manualEnd: true });
    expect(r.legComplete).toBe(false);
    const f = r.flags.find((x) => x.code === 'RUN_MANUAL_END');
    expect(f).toBeTruthy();
    expect(f.detail.shortfallM).toBeGreaterThan(800);
    expect(f.detail.shortfallM).toBeLessThan(830);
  });

  it('flags RUN_TOO_FAST when a completed mile is under 4:00/mi', () => {
    const proc = new GpsLegProcessor();
    // 7.4 m/s steps → mile in ~217 s (< 240 s floor) but each pair is legal speed.
    feed(proc, walkNorth(90, { stepM: 20, dtMs: 2700 }));
    const r = proc.finalize();
    expect(r.legComplete).toBe(true);
    expect(hasFlag(r.flags, 'RUN_TOO_FAST')).toBe(true);
  });
});

describe('GpsLegProcessor — audio cues & samples export', () => {
  it('emits a 0.25-mi cue roughly every 402 m', () => {
    const proc = new GpsLegProcessor();
    let cues = 0;
    for (const s of walkNorth(90, { stepM: 20, dtMs: 5000 })) cues += proc.addSample(s).newCues;
    // ~1800 m / 402 m ≈ 4 cues.
    expect(cues).toBe(4);
  });

  it('finalize() exports compact [t,lat,lng,acc,spd] samples for the journal', () => {
    const proc = new GpsLegProcessor();
    feed(proc, walkNorth(3));
    const r = proc.finalize({ manualEnd: true });
    expect(r.samples).toHaveLength(3);
    expect(r.samples[0]).toHaveLength(5);
  });
});

describe('loopMismatchFlag', () => {
  it('flags when leg-1 start and leg-2 end are > 200 m apart', () => {
    const leg1 = { startPoint: { lat: 40, lng: -74 } };
    const leg2 = { endPoint: { lat: 40 + 300 / M_PER_DEG_LAT, lng: -74 } };
    expect(loopMismatchFlag(leg1, leg2)?.code).toBe('RUN_LOOP_MISMATCH');
  });
  it('no flag for an out-and-back finishing near the start', () => {
    const leg1 = { startPoint: { lat: 40, lng: -74 } };
    const leg2 = { endPoint: { lat: 40 + 30 / M_PER_DEG_LAT, lng: -74 } };
    expect(loopMismatchFlag(leg1, leg2)).toBeNull();
  });
});
