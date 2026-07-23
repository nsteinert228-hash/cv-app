// ════════════════════════════════════════════════════════════════════
// preflight.js — pre-flight checklist engine (Spec §5.2).
//
// Each check is a composable { id, label, required, run() → {status, …} }
// where status ∈ pass | warn | block. The session UI renders the list with
// live statuses. Pure evaluators (battery/storage/GPS/framing) are exported
// and unit-tested; platform probes are injected so the engine is testable.
//
// Outcomes: a `block` on a required check prevents the VERIFIED path (honor
// offered instead); some failures honor-cap the attempt (treadmill, GPS-fail
// "calisthenics-only", storage) per §5.2/§5.3.
// ════════════════════════════════════════════════════════════════════

export const MIN_BATTERY = 0.5;
export const MIN_FREE_STORAGE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB
export const MAX_GPS_ACCURACY_M = 25;
export const GPS_FIRST_FIX_TIMEOUT_MS = 60_000;
export const FRAMING_CONF = 0.3;
export const FRAMING_HOLD_MS = 3_000;
export const FRAMING_KEYPOINTS = 17;
export const VEST_PAN_MS = 5_000;

export const STATUS = { PASS: 'pass', WARN: 'warn', BLOCK: 'block' };

// ── Pure evaluators ──────────────────────────────────────────────────
export function evaluateBattery(level) {
  if (level == null) return { status: STATUS.WARN, message: 'Battery level unknown — make sure you’re above 50%.' };
  if (level >= MIN_BATTERY) return { status: STATUS.PASS, message: `Battery ${Math.round(level * 100)}%` };
  return { status: STATUS.WARN, message: 'Below 50% — verified upload may fail if your phone dies.' };
}

export function evaluateStorage(freeBytes) {
  if (freeBytes == null) return { status: STATUS.WARN, message: 'Free storage unknown.' };
  if (freeBytes >= MIN_FREE_STORAGE_BYTES) {
    return { status: STATUS.PASS, message: `${(freeBytes / 1e9).toFixed(1)} GB free` };
  }
  return { status: STATUS.BLOCK, message: 'Need ~4 GB free to record a verified attempt. Log a time instead?' };
}

export function gpsFirstFixOk(accuracy) {
  return accuracy != null && accuracy <= MAX_GPS_ACCURACY_M;
}

export function evaluateFirstFix(accuracy) {
  if (gpsFirstFixOk(accuracy)) return { status: STATUS.PASS, message: `GPS accuracy ±${Math.round(accuracy)} m` };
  return { status: STATUS.BLOCK, message: 'No solid GPS fix. Use calisthenics-only mode (runs won’t be verified)?' };
}

// ── Framing accumulator (3 s of all 17 keypoints ≥ 0.3) ──────────────
export class FramingCheck {
  constructor({ holdMs = FRAMING_HOLD_MS, conf = FRAMING_CONF } = {}) {
    this.holdMs = holdMs;
    this.conf = conf;
    this._windowStart = null;
    this.heldMs = 0;
    this.passed = false;
  }

  allVisible(keypoints) {
    if (!keypoints || keypoints.length < FRAMING_KEYPOINTS) return false;
    for (let i = 0; i < FRAMING_KEYPOINTS; i++) if ((keypoints[i]?.score ?? 0) < this.conf) return false;
    return true;
  }

  // Returns { passed, heldMs, message } — UI loops with guidance until passed.
  update(keypoints, t) {
    if (this.allVisible(keypoints)) {
      if (this._windowStart == null) this._windowStart = t;
      this.heldMs = t - this._windowStart;
      if (this.heldMs >= this.holdMs) this.passed = true;
    } else {
      this._windowStart = null;
      this.heldMs = 0;
    }
    return { passed: this.passed, heldMs: this.heldMs, message: framingGuidance(keypoints, this.conf) };
  }

  reset() { this._windowStart = null; this.heldMs = 0; this.passed = false; }
}

// On-screen guidance for the framing loop (Spec §5.2 "step back / raise camera").
export function framingGuidance(keypoints, conf = FRAMING_CONF) {
  if (!keypoints) return 'Step into frame.';
  const low = (i) => (keypoints[i]?.score ?? 0) < conf;
  const headMissing = [0, 1, 2, 3, 4].every(low);
  const legsMissing = [15, 16].some(low);
  if (headMissing && legsMissing) return 'Step back so your whole body is visible.';
  if (legsMissing) return 'Lower or angle the camera to include your feet.';
  if (headMissing) return 'Raise the camera to include your head.';
  return 'Hold still — checking your framing…';
}

// ── Checklist engine ─────────────────────────────────────────────────
// deps (all injectable for tests):
//   getBatteryLevel() → 0..1 | null
//   getFreeBytes() → bytes | null
//   requestCameraMic() → boolean (granted)
//   getFirstFix() → accuracy m | null   (treadmill/calisthenics-only skips)
//   serverReachable() → boolean
//   getConsents() → { tos, video_license } booleans
export class Preflight {
  constructor(deps = {}, declaration = {}) {
    this.deps = deps;
    this.declaration = declaration; // { vest, vestWeightLb, partition, treadmill, trainingConsent }
    this.results = {};
    this.honorCapReasons = [];
  }

  buildChecks() {
    const d = this.deps;
    const decl = this.declaration;
    const checks = [
      { id: 'battery', label: 'Battery', required: false, run: async () => evaluateBattery(await safe(d.getBatteryLevel)) },
      { id: 'storage', label: 'Free storage', required: true, run: async () => evaluateStorage(await safe(d.getFreeBytes)) },
      {
        id: 'camera', label: 'Camera + mic', required: true,
        run: async () => (await safe(d.requestCameraMic))
          ? { status: STATUS.PASS, message: 'Camera + mic granted' }
          : { status: STATUS.BLOCK, message: 'Camera and microphone are required to record.' },
      },
      {
        id: 'consent', label: 'Consent', required: true,
        run: async () => {
          const c = (await safe(d.getConsents)) || {};
          if (!c.tos || !c.video_license) return { status: STATUS.BLOCK, message: 'Accept the terms and video license to record.' };
          return { status: STATUS.PASS, message: decl.trainingConsent ? 'Consents OK (training data ON)' : 'Consents OK (training data OFF)' };
        },
      },
      {
        id: 'time', label: 'Server time', required: false,
        run: async () => (await safe(d.serverReachable))
          ? { status: STATUS.PASS, message: 'Server reachable' }
          : { status: STATUS.WARN, message: 'Offline — start allowed; events will sync later (flagged).' },
      },
    ];

    // Run legs: GPS unless treadmill (treadmill → honor-capped, timer-only runs).
    if (decl.treadmill) {
      checks.push({
        id: 'treadmill', label: 'Treadmill', required: false,
        run: async () => { this._honorCap('treadmill'); return { status: STATUS.WARN, message: 'Treadmill: runs can’t be GPS-verified — this attempt is honor-capped.' }; },
      });
    } else {
      checks.push({
        id: 'gps', label: 'GPS first fix', required: true,
        run: async () => {
          const acc = await safe(d.getFirstFix);
          const r = evaluateFirstFix(acc);
          if (r.status === STATUS.BLOCK) this._honorCap('gps_fail'); // calisthenics-only fallback
          return r;
        },
      });
    }

    // Vest evidence pan (only when a vest division is declared).
    if (decl.vest) {
      checks.push({
        id: 'vest_pan', label: 'Vest pan', required: false,
        run: async () => ({ status: STATUS.WARN, message: 'At "start", do a 5-second slow pan of your vest. Skipping downgrades you to no-vest.' }),
      });
    }
    return checks;
  }

  async runAll() {
    this.results = {};
    this.honorCapReasons = [];
    for (const check of this.buildChecks()) {
      let r;
      try { r = await check.run(); } catch (e) { r = { status: STATUS.BLOCK, message: e.message }; }
      this.results[check.id] = { ...check, ...r };
    }
    return this.summary();
  }

  _honorCap(reason) { if (!this.honorCapReasons.includes(reason)) this.honorCapReasons.push(reason); }

  // Verified path is allowed iff no REQUIRED check is blocking. honorCapped =
  // any honor-cap reason (treadmill / gps_fail / storage handled at block).
  summary() {
    const list = Object.values(this.results);
    const blocking = list.filter((r) => r.required && r.status === STATUS.BLOCK);
    return {
      results: this.results,
      canStartVerified: blocking.length === 0,
      honorCapped: this.honorCapReasons.length > 0,
      honorCapReasons: [...this.honorCapReasons],
      blocking: blocking.map((b) => b.id),
      warnings: list.filter((r) => r.status === STATUS.WARN).map((w) => w.id),
    };
  }
}

async function safe(fn) { try { return typeof fn === 'function' ? await fn() : null; } catch { return null; } }
