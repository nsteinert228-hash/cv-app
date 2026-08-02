// ════════════════════════════════════════════════════════════════════
// repStandards.js — shared rep-counting thresholds (Spec §6.6).
//
// v2 (2026-08-01): gates re-tuned against real labeled footage
// (qa/fixtures/img6422.json — 50 athlete-confirmed reps across front-on,
// side-on and floor camera views). The v1 gates were ported from the Python
// prototype's side-view assumptions and scored 7/50 on real video; the v2
// gates below score 50/50 on the same fixture:
//   • squats:  knee-angle → hip-above-knee ratio (viewpoint-robust; knee
//     angle never crosses 100° in a front-on projection)
//   • pushups: elbow-angle hysteresis kept, widened 160/90 → 140/100
//     (projection compresses the extended-arm angle)
//   • pullups: bottom gate elbow-angle → nose-below-wrist depth ratio
//     (extended-elbow reads <160° while hanging; the nose/wrist relation
//     is what "hang → chin over bar" actually measures)
//
// The two-threshold hysteresis philosophy is unchanged and remains the
// contract with the Python repo (~/Documents/ClaudeCode/Murph). The legacy
// v1 knee-angle constants + counter stay exported for the Python-parity
// tests; STANDARDS (v2) is the authoritative blob the Python repo syncs to.
// ════════════════════════════════════════════════════════════════════

// ── Squats (v2): hip-above-knee ratio hysteresis ─────────────────────
// Metric: (kneeY − hipY) / torsoLen — how far the hip sits above the knee
// line, in torso units. Standing ≈ 0.75–1.0; at depth (hip crease near knee
// level) it collapses toward 0.35–0.55 from every camera angle.
export const SQUAT_HOME_HIP_KNEE_RATIO = 0.70;  // standing: hip well above knee
export const SQUAT_AWAY_HIP_KNEE_RATIO = 0.58;  // depth: hip dropped to knee level

// ── Push-ups (v2): elbow-angle hysteresis; body-line gate advisory ───
export const PUSHUP_UP_ELBOW_DEG = 140;   // top: arms extended (v1: 160; 145 merged fast reps whose lockout read 141-143° under projection)
export const PUSHUP_DOWN_ELBOW_DEG = 100; // bottom: elbow bent past this (v1: 90)
export const PUSHUP_BODYLINE_TOLERANCE_DEG = 20; // shoulder–hip–ankle colinearity (advisory)

// ── Pull-ups (v2): nose-vs-wrist depth ratio for BOTH extremes ───────
// Metric: (wristY − noseY) / torsoLen — positive when the nose is above the
// wrist line. Top: > PULLUP_TOP; bottom (dead hang): < PULLUP_HANG.
export const PULLUP_TOP_NOSE_WRIST_RATIO = 0;      // nose over the bar
export const PULLUP_HANG_NOSE_WRIST_RATIO = -0.30; // nose ≥ 0.3 torso below the bar

// ── Legacy v1 constants (Python SquatCounter parity; not used by the
//    production FormRepCounter since v2) ──────────────────────────────
export const SQUAT_DOWN_KNEE_DEG = 100;
export const SQUAT_UP_KNEE_DEG = 165;
export const PULLUP_DOWN_ELBOW_DEG = 160;

// ── Pose-quality display gates (Spec §6.6) ───────────────────────────
export const POSE_QUALITY_GREY_THRESHOLD = 0.4;  // < 0.4 → AI count shown grey
export const POSE_QUALITY_CLAIM_THRESHOLD = 0.6; // ≥ 0.6 → CLAIM_DELTA applies

// Authoritative data blob (no functions) — exportable to the Python repo.
export const STANDARDS = {
  version: 'rep-standards-v2',
  tuned_against: 'qa/fixtures/img6422.json (50 athlete-confirmed reps, 3 views)',
  squats: {
    metric: 'hip_above_knee_torso_ratio',
    home_threshold: SQUAT_HOME_HIP_KNEE_RATIO,
    away_threshold: SQUAT_AWAY_HIP_KNEE_RATIO,
    legacy_v1: { metric: 'knee_angle_deg', down_threshold: SQUAT_DOWN_KNEE_DEG, up_threshold: SQUAT_UP_KNEE_DEG },
  },
  pushups: {
    metric: 'elbow_angle_deg',
    up_threshold: PUSHUP_UP_ELBOW_DEG,
    down_threshold: PUSHUP_DOWN_ELBOW_DEG,
    bodyline_tolerance_deg: PUSHUP_BODYLINE_TOLERANCE_DEG,
    bodyline_advisory: true,
  },
  pullups: {
    metric: 'nose_wrist_torso_ratio',
    top_threshold: PULLUP_TOP_NOSE_WRIST_RATIO,
    hang_threshold: PULLUP_HANG_NOSE_WRIST_RATIO,
    legacy_v1: { down_elbow_threshold: PULLUP_DOWN_ELBOW_DEG, up_rule: 'nose_y_above_wrist_y' },
  },
  pose_quality: {
    grey_below: POSE_QUALITY_GREY_THRESHOLD,
    claim_delta_min: POSE_QUALITY_CLAIM_THRESHOLD,
  },
};

export const STANDARDS_JSON = JSON.stringify(STANDARDS, null, 2);

// No-rep reason codes emitted by the form gates (Spec §6.6).
export const NOREP = {
  ROM: 'rom',            // range of motion not met (depth/extension)
  BODYLINE: 'bodyline',  // push-up body-line gate (advisory; still counts)
};

// ════════════════════════════════════════════════════════════════════
// HysteresisCounter — generic two-threshold rep counter. A rep is one full
// cycle: above `upThreshold` → below `downThreshold` → above `upThreshold`.
// Both thresholds must be crossed, so partial-depth / partial-extension reps
// are rejected. `null`/`undefined` (no pose this frame) leaves state
// unchanged. Mirrors murph/squats.py exactly so test vectors port 1:1.
// ════════════════════════════════════════════════════════════════════
export class HysteresisCounter {
  constructor(downThreshold, upThreshold) {
    if (downThreshold >= upThreshold) {
      throw new Error(
        `down_threshold (${downThreshold}) must be less than up_threshold (${upThreshold})`,
      );
    }
    this.downThreshold = downThreshold;
    this.upThreshold = upThreshold;
    this.reps = 0;
    this._state = 'up';
  }

  // Feed one frame's angle; returns the cumulative rep count.
  update(angle) {
    if (angle == null) return this.reps; // no pose detected this frame
    if (this._state === 'up' && angle < this.downThreshold) {
      this._state = 'down';
    } else if (this._state === 'down' && angle > this.upThreshold) {
      this._state = 'up';
      this.reps += 1;
    }
    return this.reps;
  }

  get state() { return this._state; }

  reset() { this.reps = 0; this._state = 'up'; }
}

// Factory using the LEGACY v1 knee-angle squat thresholds (Python parity).
export function createSquatCounter() {
  return new HysteresisCounter(SQUAT_DOWN_KNEE_DEG, SQUAT_UP_KNEE_DEG);
}
