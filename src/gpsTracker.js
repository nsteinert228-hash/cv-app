// ════════════════════════════════════════════════════════════════════
// gpsTracker.js — native run tracking (Spec §5.3). No Strava, ever (§1.4).
//
// Two layers:
//   • GpsLegProcessor — PURE logic (filtering, haversine, leg interpolation,
//     flags). Fed synthetic samples; fully unit-tested. No browser APIs.
//   • GpsTracker — browser wrapper (watchPosition, Screen Wake Lock, Web Audio
//     0.25-mi cues). Delegates all maths to the processor; exposes injectSample
//     for the dev hook / tests.
// ════════════════════════════════════════════════════════════════════

export const MILE_M = 1609.34;
export const QUARTER_MILE_M = MILE_M / 4;          // 402.335 m — audio cue cadence
export const MAX_ACCURACY_M = 35;                  // reject samples worse than this
export const MAX_SPEED_MPS = 7.5;                  // ~3:35/mi — teleport / impossible
export const GAP_MS = 15_000;                      // > this between accepted → GPS_GAP
export const MIN_LEG_PACE_S_PER_MI = 240;          // < 4:00/mi → RUN_TOO_FAST
export const LOOP_MISMATCH_M = 200;                // leg1 start vs leg2 end (soft)

// Great-circle distance between two lat/lng points, in metres.
export function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ── Pure leg processor ───────────────────────────────────────────────
export class GpsLegProcessor {
  constructor(opts = {}) {
    this.legDistanceM = opts.legDistanceM ?? MILE_M;
    this.maxAccuracyM = opts.maxAccuracyM ?? MAX_ACCURACY_M;
    this.maxSpeedMps = opts.maxSpeedMps ?? MAX_SPEED_MPS;
    this.gapMs = opts.gapMs ?? GAP_MS;
    this.cueIntervalM = opts.cueIntervalM ?? QUARTER_MILE_M;

    this.accepted = [];          // [{t,lat,lng,accuracy,speed,cumDist}]
    this.distanceM = 0;
    this.rejectedCount = 0;
    this.flags = [];             // [{code, detail}]
    this.legComplete = false;
    this.crossing = null;        // {t, lat, lng, distance} at the 1-mile mark
    this._cuesEmitted = 0;
  }

  get sampleCount() { return this.accepted.length; }
  get startPoint() { return this.accepted[0] || null; }
  get endPoint() { return this.accepted[this.accepted.length - 1] || null; }

  _flag(code, detail) { this.flags.push({ code, detail }); }

  // Ingest one raw sample. Returns { accepted, reason, newCues, legJustCompleted }.
  addSample(s) {
    const result = { accepted: false, reason: null, newCues: 0, legJustCompleted: false };

    if (s == null || !isFinite(s.lat) || !isFinite(s.lng)) {
      this.rejectedCount += 1; result.reason = 'invalid'; return result;
    }
    if (s.accuracy != null && s.accuracy > this.maxAccuracyM) {
      this.rejectedCount += 1; result.reason = 'accuracy'; return result;
    }

    const prev = this.endPoint;
    if (prev) {
      const seg = haversine(prev.lat, prev.lng, s.lat, s.lng);
      const dtS = (s.t - prev.t) / 1000;
      const impliedSpeed = dtS > 0 ? seg / dtS : Infinity;
      if (impliedSpeed > this.maxSpeedMps) {
        // Teleport / GPS jump — drop it (Spec §5.3). Belt-and-braces flag.
        this.rejectedCount += 1; result.reason = 'teleport';
        this._flag('GPS_TELEPORT', { impliedSpeed: round(impliedSpeed), atT: s.t });
        return result;
      }
      if (s.t - prev.t > this.gapMs) {
        this._flag('GPS_GAP', { durationMs: s.t - prev.t, atT: s.t });
      }

      const before = this.distanceM;
      this.distanceM += seg;
      const after = this.distanceM;

      // Leg crossing interpolation (only the first time we pass the mark).
      if (!this.legComplete && after >= this.legDistanceM && before < this.legDistanceM) {
        const frac = (this.legDistanceM - before) / (after - before);
        this.crossing = {
          t: prev.t + frac * (s.t - prev.t),
          lat: prev.lat + frac * (s.lat - prev.lat),
          lng: prev.lng + frac * (s.lng - prev.lng),
          distance: this.legDistanceM,
        };
        this.legComplete = true;
        result.legJustCompleted = true;
      }

      // 0.25-mi audio cue milestones.
      const cuesNow = Math.floor(after / this.cueIntervalM);
      if (cuesNow > this._cuesEmitted) {
        result.newCues = cuesNow - this._cuesEmitted;
        this._cuesEmitted = cuesNow;
      }

      const sample = { ...s, cumDist: after };
      this.accepted.push(sample);
    } else {
      // First accepted sample anchors the leg.
      this.accepted.push({ ...s, cumDist: 0 });
    }

    result.accepted = true;
    return result;
  }

  // Close the leg. `manualEnd` = athlete tapped "end run leg" (GPS death).
  finalize({ manualEnd = false } = {}) {
    const first = this.startPoint;
    const last = this.endPoint;
    const startT = first ? first.t : 0;

    let durationS;
    if (this.legComplete && this.crossing) {
      durationS = (this.crossing.t - startT) / 1000;
    } else {
      durationS = last ? (last.t - startT) / 1000 : 0;
      if (manualEnd) {
        this._flag('RUN_MANUAL_END', {
          shortfallM: round(Math.max(0, this.legDistanceM - this.distanceM)),
          distanceM: round(this.distanceM),
        });
      }
    }

    // RUN_TOO_FAST: completed-leg pace below the floor (4:00/mi).
    if (this.legComplete) {
      const miles = this.legDistanceM / MILE_M;
      const paceSPerMi = durationS / miles;
      if (paceSPerMi < MIN_LEG_PACE_S_PER_MI) {
        this._flag('RUN_TOO_FAST', { paceSPerMi: round(paceSPerMi) });
      }
    }

    return {
      distanceM: round(this.distanceM),
      durationS: round(durationS),
      sampleCount: this.sampleCount,
      rejectedCount: this.rejectedCount,
      legComplete: this.legComplete,
      crossing: this.crossing,
      startPoint: first ? { lat: first.lat, lng: first.lng } : null,
      endPoint: last ? { lat: last.lat, lng: last.lng } : null,
      flags: this.flags,
      samples: this.accepted.map((a) => [a.t, a.lat, a.lng, a.accuracy ?? null, a.speed ?? null]),
    };
  }
}

// Cross-leg soft flag: leg-1 start vs leg-2 end > 200 m apart (Spec §5.3).
export function loopMismatchFlag(leg1Result, leg2Result) {
  const a = leg1Result?.startPoint, b = leg2Result?.endPoint;
  if (!a || !b) return null;
  const d = haversine(a.lat, a.lng, b.lat, b.lng);
  return d > LOOP_MISMATCH_M ? { code: 'RUN_LOOP_MISMATCH', detail: { metersApart: round(d) } } : null;
}

function round(n) { return Math.round(n * 100) / 100; }

// ════════════════════════════════════════════════════════════════════
// GpsTracker — browser wrapper. watchPosition + wake lock + audio cues.
// The pure GpsLegProcessor does all the maths; this only handles platform
// glue and is exercised manually / via the dev hook (injectSample).
// ════════════════════════════════════════════════════════════════════
export class GpsTracker {
  constructor({ leg = 1, geolocation = null, onSample = null, onCue = null, onLegComplete = null, audio = null } = {}) {
    this.leg = leg;
    this.geolocation = geolocation || (typeof navigator !== 'undefined' ? navigator.geolocation : null);
    this.onSample = onSample;
    this.onCue = onCue;
    this.onLegComplete = onLegComplete;
    this.audio = audio; // pre-unlocked AudioContext (Spec §5.3)
    this.processor = new GpsLegProcessor();
    this._watchId = null;
    this._wakeLock = null;
    this._startWall = null;
  }

  async start() {
    this._startWall = nowWall();
    await this._acquireWakeLock();
    if (typeof document !== 'undefined') {
      this._visHandler = () => { if (document.visibilityState === 'visible') this._acquireWakeLock(); };
      document.addEventListener('visibilitychange', this._visHandler);
    }
    if (this.geolocation && this.geolocation.watchPosition) {
      this._watchId = this.geolocation.watchPosition(
        (pos) => this.injectSample(toSample(pos, this._startWall)),
        (err) => console.warn('GPS error:', err && err.message),
        { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 },
      );
    }
  }

  // Feed one sample through the processor — used by watchPosition AND the dev
  // hook / tests for injecting synthetic tracks (gate item #3).
  injectSample(sample) {
    const r = this.processor.addSample(sample);
    if (r.accepted && this.onSample) this.onSample(sample, this.processor.distanceM);
    for (let i = 0; i < r.newCues; i++) { this._playCue(); if (this.onCue) this.onCue(); }
    if (r.legJustCompleted && this.onLegComplete) this.onLegComplete(this.processor.crossing);
    return r;
  }

  finalize(opts) { return this.processor.finalize(opts); }

  async stop() {
    if (this._watchId != null && this.geolocation) this.geolocation.clearWatch(this._watchId);
    this._watchId = null;
    if (this._visHandler && typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._visHandler);
    await this._releaseWakeLock();
  }

  async _acquireWakeLock() {
    try {
      if (typeof navigator !== 'undefined' && navigator.wakeLock && !this._wakeLock) {
        this._wakeLock = await navigator.wakeLock.request('screen');
        this._wakeLock.addEventListener?.('release', () => { this._wakeLock = null; });
      }
    } catch { /* wake lock unsupported / denied — run mode warns the user */ }
  }

  async _releaseWakeLock() {
    try { await this._wakeLock?.release(); } catch {}
    this._wakeLock = null;
  }

  _playCue() {
    const ctx = this.audio;
    if (!ctx || !ctx.createOscillator) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.15;
      osc.connect(gain); gain.connect(ctx.destination);
      const t = ctx.currentTime;
      osc.start(t); osc.stop(t + 0.15);
    } catch {}
  }
}

function nowWall() { return typeof Date !== 'undefined' ? Date.parse(new Date().toISOString()) : 0; }

// Convert a Geolocation position into a session sample relative to leg start.
function toSample(pos, startWall) {
  const c = pos.coords;
  return {
    t: (pos.timestamp ?? startWall) - startWall,
    lat: c.latitude, lng: c.longitude,
    accuracy: c.accuracy, speed: c.speed,
  };
}
