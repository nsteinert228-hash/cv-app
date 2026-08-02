// Exercise configurations — classifier-based approach
// Each exercise maps to KNN pose classes for its up/down phases

import { classifyPose } from './classifier.js';
import {
  MIN_CONFIDENCE, SMOOTHING_FRAMES, MIN_KEYPOINT_CONFIDENCE,
  DETECT_WINDOW, DETECT_THRESHOLD, SWITCH_THRESHOLD,
} from './config.js';
import {
  SQUAT_HOME_HIP_KNEE_RATIO, SQUAT_AWAY_HIP_KNEE_RATIO,
  PUSHUP_UP_ELBOW_DEG, PUSHUP_DOWN_ELBOW_DEG, PUSHUP_BODYLINE_TOLERANCE_DEG,
  PULLUP_TOP_NOSE_WRIST_RATIO, PULLUP_HANG_NOSE_WRIST_RATIO, NOREP,
} from './repStandards.js';

export const EXERCISES = {
  squat: {
    name: 'Squats',
    upClass: 'standing_up',
    downClass: 'squat_down',
  },
  pushup: {
    name: 'Pushups',
    upClass: 'pushup_up',
    downClass: 'pushup_down',
  },
  lunge: {
    name: 'Lunges',
    upClass: 'standing_up',
    downClass: 'lunge_down',
  },
  pullup: {
    name: 'Pull-ups',
    upClass: 'pullup_up',
    downClass: 'pullup_down',
  },
};

// States
const IDLE = 'idle';
const UP = 'up';
const DOWN = 'down';

export class RepCounter {
  constructor(exercise, classifier) {
    this.exercise = exercise;
    this.classifier = classifier;
    this.state = IDLE;
    this.count = 0;
    this.prediction = null;
    this._consecutiveUp = 0;
    this._consecutiveDown = 0;
  }

  async update(keypoints, precomputedPrediction = null) {
    const prediction = precomputedPrediction || await classifyPose(this.classifier, keypoints);
    this.prediction = prediction;

    // Skip frame if classification failed (low keypoint confidence or degenerate pose)
    if (!prediction) {
      this._consecutiveUp = 0;
      this._consecutiveDown = 0;
      return { count: this.count, state: this.state, prediction };
    }

    const { upClass, downClass } = this.exercise;
    const upConf = prediction.confidences[upClass] || 0;
    const downConf = prediction.confidences[downClass] || 0;

    // Track consecutive high-confidence frames for each class
    if (upConf > MIN_CONFIDENCE) {
      this._consecutiveUp++;
      this._consecutiveDown = 0;
    } else if (downConf > MIN_CONFIDENCE) {
      this._consecutiveDown++;
      this._consecutiveUp = 0;
    } else {
      // Neither class is confident enough — reset streaks
      this._consecutiveUp = 0;
      this._consecutiveDown = 0;
    }

    // Only transition state after enough consecutive frames agree
    switch (this.state) {
      case IDLE:
        if (this._consecutiveUp >= SMOOTHING_FRAMES) {
          this.state = UP;
        }
        break;

      case UP:
        if (this._consecutiveDown >= SMOOTHING_FRAMES) {
          this.state = DOWN;
        }
        break;

      case DOWN:
        if (this._consecutiveUp >= SMOOTHING_FRAMES) {
          this.state = UP;
          this.count++;
        }
        break;
    }

    return { count: this.count, state: this.state, prediction };
  }

  reset() {
    this.state = IDLE;
    this.count = 0;
    this.prediction = null;
    this._consecutiveUp = 0;
    this._consecutiveDown = 0;
  }
}

// Build reverse mapping from classifier labels → exercise keys.
// Labels shared across exercises (e.g. standing_up) map to null (ambiguous).
function buildLabelMap() {
  const map = {};
  for (const [key, ex] of Object.entries(EXERCISES)) {
    for (const label of [ex.upClass, ex.downClass]) {
      if (!(label in map)) {
        map[label] = key;
      } else if (map[label] !== key) {
        map[label] = null; // shared across exercises — ambiguous
      }
    }
  }
  return map;
}

const LABEL_MAP = buildLabelMap();

export class ExerciseDetector {
  constructor() {
    this._window = [];
    this.detectedKey = null;
  }

  update(prediction) {
    if (!prediction) return null;

    const exerciseKey = LABEL_MAP[prediction.label];
    // Skip labels that don't map to a specific exercise (shared up classes)
    if (!exerciseKey) return null;

    this._window.push(exerciseKey);
    if (this._window.length > DETECT_WINDOW) {
      this._window.shift();
    }

    const counts = {};
    for (const k of this._window) {
      counts[k] = (counts[k] || 0) + 1;
    }

    let bestKey = null;
    let bestCount = 0;
    for (const [k, c] of Object.entries(counts)) {
      if (c > bestCount) { bestKey = k; bestCount = c; }
    }

    const threshold = (this.detectedKey && this.detectedKey !== bestKey)
      ? SWITCH_THRESHOLD
      : DETECT_THRESHOLD;

    if (bestCount >= threshold && EXERCISES[bestKey]) {
      if (this.detectedKey !== bestKey) {
        this.detectedKey = bestKey;
        return bestKey;
      }
    }

    return null;
  }

  reset() {
    this._window = [];
    this.detectedKey = null;
  }
}

// ════════════════════════════════════════════════════════════════════
// Angle-based form gates (Spec §6.6). COCO-17 keypoint indices.
// These are pure functions over a keypoints array ({x,y,score}); exported
// for unit testing. The browser RepCounter mirrors the Python prototype's
// two-threshold hysteresis philosophy with explicit form gates.
// ════════════════════════════════════════════════════════════════════

const KP = {
  nose: 0,
  lShoulder: 5, rShoulder: 6, lElbow: 7, rElbow: 8, lWrist: 9, rWrist: 10,
  lHip: 11, rHip: 12, lKnee: 13, rKnee: 14, lAnkle: 15, rAnkle: 16,
};

// Angle at vertex b formed by a-b-c, in degrees (0–180). 0 if degenerate.
export function angleBetween(a, b, c) {
  const bax = a.x - b.x, bay = a.y - b.y;
  const bcx = c.x - b.x, bcy = c.y - b.y;
  const denom = Math.hypot(bax, bay) * Math.hypot(bcx, bcy);
  if (denom < 1e-9) return 0;
  let cos = (bax * bcx + bay * bcy) / denom;
  cos = Math.max(-1, Math.min(1, cos));
  return (Math.acos(cos) * 180) / Math.PI;
}

function minScore(keypoints, idxs) {
  let m = 1;
  for (const i of idxs) m = Math.min(m, keypoints[i]?.score ?? 0);
  return m;
}

// Joint angle for whichever side (left/right) has higher keypoint confidence.
// Returns { deg, confidence } or null if neither side is confident enough.
function bestSideAngle(keypoints, left, right) {
  const lConf = minScore(keypoints, left);
  const rConf = minScore(keypoints, right);
  const conf = Math.max(lConf, rConf);
  if (conf < MIN_KEYPOINT_CONFIDENCE) return null;
  const [a, b, c] = lConf >= rConf ? left : right;
  return { deg: angleBetween(keypoints[a], keypoints[b], keypoints[c]), confidence: conf };
}

export function kneeAngle(keypoints) {
  return bestSideAngle(keypoints, [KP.lHip, KP.lKnee, KP.lAnkle], [KP.rHip, KP.rKnee, KP.rAnkle]);
}
export function elbowAngle(keypoints) {
  return bestSideAngle(keypoints, [KP.lShoulder, KP.lElbow, KP.lWrist], [KP.rShoulder, KP.rElbow, KP.rWrist]);
}

// Pull-up top gate: nose-y risen above the wrist line (smaller y = higher).
export function noseAboveWrist(keypoints) {
  const nose = keypoints[KP.nose];
  const wrists = [keypoints[KP.lWrist], keypoints[KP.rWrist]].filter((w) => (w?.score ?? 0) >= MIN_KEYPOINT_CONFIDENCE);
  if (!nose || nose.score < MIN_KEYPOINT_CONFIDENCE || !wrists.length) return null;
  const wristY = wrists.reduce((s, w) => s + w.y, 0) / wrists.length;
  return nose.y < wristY;
}

// ── v2 viewpoint-robust metrics (rep-standards-v2, tuned on real footage) ──

// Shoulder-mid → hip-mid distance: the scale unit for ratio metrics.
export function torsoLength(keypoints) {
  if (minScore(keypoints, [KP.lShoulder, KP.rShoulder, KP.lHip, KP.rHip]) < MIN_KEYPOINT_CONFIDENCE) return null;
  const shx = (keypoints[KP.lShoulder].x + keypoints[KP.rShoulder].x) / 2;
  const shy = (keypoints[KP.lShoulder].y + keypoints[KP.rShoulder].y) / 2;
  const hx = (keypoints[KP.lHip].x + keypoints[KP.rHip].x) / 2;
  const hy = (keypoints[KP.lHip].y + keypoints[KP.rHip].y) / 2;
  const len = Math.hypot(shx - hx, shy - hy);
  return len > 1 ? len : null;
}

// Squat depth (v2): hip height above the knee line in torso units.
// Standing ≈ 0.75–1.0; at depth ≈ 0.35–0.55 — from any camera angle.
// Returns { ratio, confidence } or null.
export function hipAboveKneeRatio(keypoints) {
  const t = torsoLength(keypoints);
  if (t == null) return null;
  const lConf = minScore(keypoints, [KP.lHip, KP.lKnee]);
  const rConf = minScore(keypoints, [KP.rHip, KP.rKnee]);
  const conf = Math.max(lConf, rConf);
  if (conf < MIN_KEYPOINT_CONFIDENCE) return null;
  const hipY = (keypoints[KP.lHip].y + keypoints[KP.rHip].y) / 2;
  const kneeY = (keypoints[KP.lKnee].y + keypoints[KP.rKnee].y) / 2;
  return { ratio: (kneeY - hipY) / t, confidence: conf };
}

// Pull-up depth (v2): nose height relative to the wrist line in torso units.
// Positive = nose above the bar; dead hang ≈ −0.3 and below.
// Returns { ratio, confidence } or null.
export function noseWristRatio(keypoints) {
  const t = torsoLength(keypoints);
  if (t == null) return null;
  const nose = keypoints[KP.nose];
  const wrists = [keypoints[KP.lWrist], keypoints[KP.rWrist]].filter((w) => (w?.score ?? 0) >= MIN_KEYPOINT_CONFIDENCE);
  if (!nose || nose.score < MIN_KEYPOINT_CONFIDENCE || !wrists.length) return null;
  const wristY = wrists.reduce((s, w) => s + w.y, 0) / wrists.length;
  const conf = Math.min(nose.score, ...wrists.map((w) => w.score));
  return { ratio: (wristY - nose.y) / t, confidence: conf };
}

// Push-up body-line deviation: |180 − angle(shoulderMid, hipMid, ankleMid)|.
export function bodylineDeviation(keypoints) {
  const mid = (i, j) => ({
    x: (keypoints[i].x + keypoints[j].x) / 2,
    y: (keypoints[i].y + keypoints[j].y) / 2,
    score: Math.min(keypoints[i].score, keypoints[j].score),
  });
  const sh = mid(KP.lShoulder, KP.rShoulder);
  const hip = mid(KP.lHip, KP.rHip);
  const ank = mid(KP.lAnkle, KP.rAnkle);
  if (Math.min(sh.score, hip.score, ank.score) < MIN_KEYPOINT_CONFIDENCE) return null;
  return Math.abs(180 - angleBetween(sh, hip, ank));
}

// Per-exercise signal: { home, away, bodylineOk, confidence } or null.
// home = resting extreme, away = working extreme. A rep is home→away→home.
// v2 gates (rep-standards-v2): tuned against qa/fixtures/img6422.json.
function exerciseSignal(exercise, keypoints) {
  if (exercise === 'squats') {
    const h = hipAboveKneeRatio(keypoints);
    if (!h) return null;
    return {
      home: h.ratio > SQUAT_HOME_HIP_KNEE_RATIO,
      away: h.ratio < SQUAT_AWAY_HIP_KNEE_RATIO,
      bodylineOk: true, confidence: h.confidence,
    };
  }
  if (exercise === 'pushups') {
    const e = elbowAngle(keypoints);
    if (!e) return null;
    const dev = bodylineDeviation(keypoints);
    return {
      home: e.deg > PUSHUP_UP_ELBOW_DEG,
      away: e.deg < PUSHUP_DOWN_ELBOW_DEG,
      bodylineOk: dev == null ? true : dev <= PUSHUP_BODYLINE_TOLERANCE_DEG,
      confidence: e.confidence,
    };
  }
  if (exercise === 'pullups') {
    const n = noseWristRatio(keypoints);
    if (!n) return null;
    return {
      home: n.ratio < PULLUP_HANG_NOSE_WRIST_RATIO,
      away: n.ratio > PULLUP_TOP_NOSE_WRIST_RATIO,
      bodylineOk: true, confidence: n.confidence,
    };
  }
  return null;
}

// ════════════════════════════════════════════════════════════════════
// FormRepCounter — angle-based, form-gated rep counter that emits an event
// for every accepted rep AND every rejected attempt (no-rep). Event shape
// (Spec §6.6): { t, exercise, accepted, norep_reason, confidence, advisory }.
// A rep = leaving the resting extreme, reaching the working extreme, and
// returning. Returning WITHOUT reaching the working extreme → no-rep:rom.
// ════════════════════════════════════════════════════════════════════
export class FormRepCounter {
  constructor(exercise, { onRepEvent = null } = {}) {
    this.exercise = exercise; // 'pullups' | 'pushups' | 'squats'
    this.onRepEvent = onRepEvent;
    this.count = 0;
    this.norepCount = 0;
    this._state = 'unknown';     // 'home' | 'away_pending' | 'reached_away'
    this._reachedAway = false;
    this._cycleBodylineOk = true;
    this._cycleConfidence = 1;
  }

  update(keypoints, t = 0) {
    const sig = exerciseSignal(this.exercise, keypoints);
    if (!sig) return { count: this.count, state: this._state, norepCount: this.norepCount };

    switch (this._state) {
      case 'unknown':
        if (sig.home) this._state = 'home';
        break;

      case 'home':
        if (!sig.home) {
          // Left the resting extreme — a rep attempt has begun.
          this._state = sig.away ? 'reached_away' : 'away_pending';
          this._reachedAway = sig.away;
          this._cycleBodylineOk = sig.bodylineOk;
          this._cycleConfidence = sig.confidence;
        }
        break;

      case 'away_pending':
        this._cycleConfidence = Math.min(this._cycleConfidence, sig.confidence);
        if (sig.away) {
          this._state = 'reached_away';
          this._reachedAway = true;
          this._cycleBodylineOk = sig.bodylineOk;
        } else if (sig.home) {
          // Returned home without reaching the working extreme → no-rep.
          this._emit(t, false, NOREP.ROM, this._cycleConfidence, null);
          this.norepCount += 1;
          this._state = 'home';
        }
        break;

      case 'reached_away':
        if (!sig.bodylineOk) this._cycleBodylineOk = false;
        this._cycleConfidence = Math.min(this._cycleConfidence, sig.confidence);
        if (sig.home) {
          // Full cycle complete → accepted rep. Bodyline is advisory only.
          const advisory = (this.exercise === 'pushups' && !this._cycleBodylineOk) ? NOREP.BODYLINE : null;
          this.count += 1;
          this._emit(t, true, null, this._cycleConfidence, advisory);
          this._state = 'home';
        }
        break;
    }
    return { count: this.count, state: this._state, norepCount: this.norepCount };
  }

  _emit(t, accepted, norep_reason, confidence, advisory) {
    if (typeof this.onRepEvent === 'function') {
      this.onRepEvent({ t, exercise: this.exercise, accepted, norep_reason, confidence, advisory });
    }
  }

  reset() {
    this.count = 0;
    this.norepCount = 0;
    this._state = 'unknown';
    this._reachedAway = false;
    this._cycleBodylineOk = true;
    this._cycleConfidence = 1;
  }
}
