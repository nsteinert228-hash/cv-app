// ════════════════════════════════════════════════════════════════════
// segmentLedger.js — the calisthenics chapter ledger (Spec §5.4, §6.6).
//
// Tap-to-switch segments (pullups/pushups/squats/rest). Each segment stamps
// its video part + offset, owns a FormRepCounter, accumulates pose_quality
// (mean fraction of the 12 body keypoints ≥ 0.3), journals every rep event,
// and tracks KNN-disagreement hints (> 10 s). Segments are the review chapter
// markers and the labeled-data unit.
// ════════════════════════════════════════════════════════════════════

import { FormRepCounter } from './exercises.js';
import { MIN_KEYPOINT_CONFIDENCE } from './config.js';
import { POSE_QUALITY_GREY_THRESHOLD } from './repStandards.js';

export const TARGETS = { pullups: 100, pushups: 200, squats: 300 };
const BODY_KP = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]; // 12 body keypoints
const KNN_DISAGREE_MS = 10_000; // Spec §5.4 — hint after 10 s of disagreement

// Fraction of body keypoints visible (≥ 0.3) — the per-frame coverage.
export function frameCoverage(keypoints) {
  if (!keypoints) return 0;
  let n = 0;
  for (const i of BODY_KP) if ((keypoints[i]?.score ?? 0) >= MIN_KEYPOINT_CONFIDENCE) n += 1;
  return n / BODY_KP.length;
}

export class SegmentLedger {
  constructor({ journal, attemptId, getVideoOffsetMs = () => 0, onRepEvent = null, onHint = null, onUpdate = null } = {}) {
    this.journal = journal;
    this.attemptId = attemptId;
    this.getVideoOffsetMs = getVideoOffsetMs;
    this.onRepEvent = onRepEvent;
    this.onHint = onHint;
    this.onUpdate = onUpdate;

    this.counts = { pullups: 0, pushups: 0, squats: 0 };
    this.segments = [];
    this._pending = [];       // in-flight journal writes (flushed on endSegment)
    this._seq = 0;
    this._current = null;     // { seq, exercise, started_at, video_part, video_offset_start_ms }
    this._counter = null;     // FormRepCounter for the current exercise
    this._qualSum = 0;        // pose-quality accumulators for the current segment
    this._qualFrames = 0;
    this._disagreeSinceMs = null;
    this._hintActive = false;
  }

  get currentExercise() { return this._current ? this._current.exercise : null; }

  // Tap a segment button. Closes any open segment and opens a new one.
  async startSegment(exercise, videoPart = 0) {
    if (!['pullups', 'pushups', 'squats', 'rest'].includes(exercise)) throw new Error(`bad exercise ${exercise}`);
    if (this._current && this._current.exercise === exercise) return this._current;
    await this.endSegment();

    const seg = {
      seq: this._seq++,
      exercise,
      started_at: nowIso(),
      video_part: videoPart,
      video_offset_start_ms: Math.round(this.getVideoOffsetMs()),
      ai_reps: 0, ai_norep_count: 0, pose_quality: null,
    };
    this._current = seg;
    this._qualSum = 0; this._qualFrames = 0;
    this._disagreeSinceMs = null; this._hintActive = false;

    // rest has no counter.
    this._counter = exercise === 'rest' ? null : new FormRepCounter(exercise, {
      onRepEvent: (e) => this._handleRepEvent(e, seg),
    });

    await this.journal.putSegment(this.attemptId, seg);
    this._emit();
    return seg;
  }

  // Feed one detection frame: keypoints + (optional) KNN-classified exercise.
  onFrame(keypoints, t = 0, classifiedExercise = null) {
    if (!this._current) return;
    // pose quality
    this._qualSum += frameCoverage(keypoints);
    this._qualFrames += 1;

    // rep counting
    if (this._counter) this._counter.update(keypoints, t);

    // KNN disagreement hint (Spec §5.4)
    this._trackDisagreement(classifiedExercise, t);
    this._emit();
  }

  _trackDisagreement(classified, t) {
    if (!this._current || this._current.exercise === 'rest' || !classified) {
      this._disagreeSinceMs = null;
      if (this._hintActive) { this._hintActive = false; if (this.onHint) this.onHint(null); }
      return;
    }
    if (classified !== this._current.exercise) {
      if (this._disagreeSinceMs == null) this._disagreeSinceMs = t;
      else if (!this._hintActive && t - this._disagreeSinceMs >= KNN_DISAGREE_MS) {
        this._hintActive = true;
        if (this.onHint) this.onHint({ tapped: this._current.exercise, looksLike: classified });
      }
    } else {
      this._disagreeSinceMs = null;
      if (this._hintActive) { this._hintActive = false; if (this.onHint) this.onHint(null); }
    }
  }

  // Called synchronously from FormRepCounter.update so the HUD updates
  // immediately; the journal write is backgrounded and flushed on endSegment.
  _handleRepEvent(e, seg) {
    const enriched = {
      ...e,
      video_part: seg.video_part,
      video_offset_ms: Math.round(this.getVideoOffsetMs()),
      seq: seg.seq,
    };
    if (e.accepted) {
      this.counts[e.exercise] = Math.min(TARGETS[e.exercise], (this.counts[e.exercise] || 0) + 1);
      seg.ai_reps += 1;
    } else {
      seg.ai_norep_count += 1;
    }
    this._pending.push(this.journal.appendRepEvent(this.attemptId, enriched).catch(() => {}));
    if (this.onRepEvent) this.onRepEvent(enriched);
    this._emit();
  }

  // Await all in-flight rep-event journal writes (test + pre-finalize flush).
  async flush() {
    const pending = this._pending;
    this._pending = [];
    await Promise.all(pending);
  }

  async endSegment() {
    if (!this._current) return null;
    await this.flush(); // ensure rep events are durable before closing
    const seg = this._current;
    seg.ended_at = nowIso();
    seg.video_offset_end_ms = Math.round(this.getVideoOffsetMs());
    seg.pose_quality = this._qualFrames ? this._qualSum / this._qualFrames : null;
    if (this._counter) { seg.ai_reps = this._counter.count; seg.ai_norep_count = this._counter.norepCount; }
    this.segments.push(seg);
    await this.journal.putSegment(this.attemptId, seg);
    this._current = null;
    this._counter = null;
    return seg;
  }

  // HUD state (Spec §5.4, §6.6). lowConfidence → display the count grey.
  hudState() {
    const quality = this._qualFrames ? this._qualSum / this._qualFrames : 1;
    return {
      counts: { ...this.counts },
      targets: { ...TARGETS },
      currentExercise: this.currentExercise,
      poseQuality: quality,
      lowConfidence: quality < POSE_QUALITY_GREY_THRESHOLD,
      hint: this._hintActive,
    };
  }

  // Sum of AI reps by exercise across all (closed + current) segments.
  aiTotals() {
    const totals = { pullups: 0, pushups: 0, squats: 0 };
    for (const s of this.segments) if (totals[s.exercise] != null) totals[s.exercise] += s.ai_reps || 0;
    if (this._current && totals[this._current.exercise] != null && this._counter) {
      totals[this._current.exercise] += this._counter.count;
    }
    return totals;
  }

  _emit() { if (this.onUpdate) this.onUpdate(this.hudState()); }
}

function nowIso() { return new Date().toISOString(); }
