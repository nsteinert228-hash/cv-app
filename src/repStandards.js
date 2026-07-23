// ════════════════════════════════════════════════════════════════════
// repStandards.js — shared rep-counting thresholds (Spec §6.6).
//
// The two-threshold hysteresis philosophy is the contract between the
// browser RepCounter (src/exercises.js) and the Python prototype
// (~/Documents/ClaudeCode/Murph, murph/squats.py). Squat constants are
// IDENTICAL to the Python `SquatCounter` (down<100°, up>165°).
//
// Exported as ES-module constants AND `STANDARDS_JSON` (a pure-data blob the
// Python repo can import so both counters stay in lock-step).
// ════════════════════════════════════════════════════════════════════

// ── Squats: knee-angle hysteresis (identical to Python SquatCounter) ──
export const SQUAT_DOWN_KNEE_DEG = 100;   // bottom: knee bent past this
export const SQUAT_UP_KNEE_DEG = 165;     // standing: knee extended past this

// ── Push-ups: elbow-angle hysteresis; body-line gate advisory only ────
export const PUSHUP_UP_ELBOW_DEG = 160;   // top: arms extended
export const PUSHUP_DOWN_ELBOW_DEG = 90;  // bottom: elbow bent past this
export const PUSHUP_BODYLINE_TOLERANCE_DEG = 20; // shoulder–hip–ankle colinearity (advisory)

// ── Pull-ups: extended at bottom + chin/nose over the bar at top ──────
export const PULLUP_DOWN_ELBOW_DEG = 160; // bottom: arms extended past this
// Top is geometric, not an angle: nose-y must rise above the wrist line.

// ── Pose-quality display gates (Spec §6.6) ───────────────────────────
export const POSE_QUALITY_GREY_THRESHOLD = 0.4;  // < 0.4 → AI count shown grey
export const POSE_QUALITY_CLAIM_THRESHOLD = 0.6; // ≥ 0.6 → CLAIM_DELTA applies

// Authoritative data blob (no functions) — exportable to the Python repo.
export const STANDARDS = {
  version: 'rep-standards-v1',
  squats: {
    metric: 'knee_angle_deg',
    down_threshold: SQUAT_DOWN_KNEE_DEG,
    up_threshold: SQUAT_UP_KNEE_DEG,
  },
  pushups: {
    metric: 'elbow_angle_deg',
    up_threshold: PUSHUP_UP_ELBOW_DEG,
    down_threshold: PUSHUP_DOWN_ELBOW_DEG,
    bodyline_tolerance_deg: PUSHUP_BODYLINE_TOLERANCE_DEG,
    bodyline_advisory: true,
  },
  pullups: {
    metric: 'elbow_angle_deg+nose_over_wrist',
    down_elbow_threshold: PULLUP_DOWN_ELBOW_DEG,
    up_rule: 'nose_y_above_wrist_y',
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

// Factory using the canonical squat thresholds.
export function createSquatCounter() {
  return new HysteresisCounter(SQUAT_DOWN_KNEE_DEG, SQUAT_UP_KNEE_DEG);
}
