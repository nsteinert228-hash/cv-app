import { describe, it, expect } from 'vitest';
import {
  seededRng, assembleWatchList, validateCoverage,
  claimIsActive, activeClaim, canClaim, canDecide, CLAIM_EXPIRY_MS,
  applyDecision, repShortfallPct, strikesAfterRejection, shouldHonorCapForStrikes,
  canAppeal, appealReviewerOk, REJECT_TAXONOMY,
} from '../src/reviewLogic.js';

// ── Fixtures ─────────────────────────────────────────────────────────
const SEGMENTS = [
  { seq: 0, exercise: 'pullups', video_part: 0, video_offset_start_ms: 40_000, video_offset_end_ms: 340_000 },
  { seq: 1, exercise: 'rest', video_part: 0, video_offset_start_ms: 340_000, video_offset_end_ms: 360_000 },
  { seq: 2, exercise: 'pushups', video_part: 0, video_offset_start_ms: 360_000, video_offset_end_ms: 900_000 },
  { seq: 3, exercise: 'squats', video_part: 1, video_offset_start_ms: 0, video_offset_end_ms: 700_000 },
];
const REP_EVENTS = [
  { accepted: true, video_part: 0, video_offset_ms: 60_000 },
  { accepted: false, norep_reason: 'rom', video_part: 0, video_offset_ms: 120_000 },
  { accepted: false, norep_reason: 'rom', video_part: 1, video_offset_ms: 100_000 },
];
const FLAGS = [{ code: 'RECORDING_GAP', detail: { reason: 'resume', part: 1 } }];

function fullWatch(list) {
  // A watched payload that fully covers every mandatory window.
  return list.map((w) => ({ part: w.part, start_ms: w.start_ms, end_ms: w.end_ms }));
}

describe('reviewLogic — seeded RNG', () => {
  it('is deterministic per seed and differs across seeds', () => {
    const a1 = seededRng('attempt-1'); const a2 = seededRng('attempt-1'); const b = seededRng('attempt-2');
    const seqA1 = [a1(), a1(), a1()];
    const seqA2 = [a2(), a2(), a2()];
    const seqB = [b(), b(), b()];
    expect(seqA1).toEqual(seqA2);
    expect(seqA1).not.toEqual(seqB);
    for (const v of seqA1) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); }
  });
});

describe('reviewLogic — §7.3 watch-list assembly', () => {
  const list = assembleWatchList({ attemptId: 'att-x', segments: SEGMENTS, repEvents: REP_EVENTS, flags: FLAGS });

  it('is deterministic for the same attempt id', () => {
    const again = assembleWatchList({ attemptId: 'att-x', segments: SEGMENTS, repEvents: REP_EVENTS, flags: FLAGS });
    expect(again).toEqual(list);
    const other = assembleWatchList({ attemptId: 'att-y', segments: SEGMENTS, repEvents: REP_EVENTS, flags: FLAGS });
    expect(other.filter((w) => w.kind === 'random')).not.toEqual(list.filter((w) => w.kind === 'random'));
  });

  it('includes the session start window (part 0, 0–30 s)', () => {
    const w = list.find((x) => x.kind === 'session_start');
    expect(w).toMatchObject({ part: 0, start_ms: 0, end_ms: 30_000 });
  });

  it('includes each work segment head (20 s), skipping rest', () => {
    const heads = list.filter((x) => x.kind === 'segment_head');
    expect(heads).toHaveLength(3); // pullups, pushups, squats — not rest
    expect(heads[0]).toMatchObject({ part: 0, start_ms: 40_000, end_ms: 60_000 });
    expect(heads[2]).toMatchObject({ part: 1, start_ms: 0, end_ms: 20_000 });
  });

  it('includes a 10 s window around every no-rep, none for accepted reps', () => {
    const noreps = list.filter((x) => x.kind === 'norep');
    expect(noreps).toHaveLength(2);
    expect(noreps[0]).toMatchObject({ part: 0, start_ms: 115_000, end_ms: 125_000 });
  });

  it('includes the RECORDING_GAP boundary window on the post-gap part', () => {
    const gaps = list.filter((x) => x.kind === 'gap_boundary');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ part: 1, start_ms: 0, end_ms: 30_000 });
  });

  it('includes 3 random windows per exercise, inside that exercise’s spans', () => {
    for (const ex of ['pullups', 'pushups', 'squats']) {
      const wins = list.filter((x) => x.kind === 'random' && x.label.startsWith(ex));
      expect(wins).toHaveLength(3);
      for (const w of wins) {
        const seg = SEGMENTS.find((s) => s.exercise === ex);
        expect(w.part).toBe(seg.video_part);
        expect(w.start_ms).toBeGreaterThanOrEqual(seg.video_offset_start_ms);
        expect(w.end_ms).toBeLessThanOrEqual(seg.video_offset_end_ms);
      }
    }
  });

  it('includes the final 60 s of calisthenics', () => {
    const fin = list.find((x) => x.kind === 'final');
    expect(fin).toMatchObject({ part: 1, start_ms: 640_000, end_ms: 700_000 });
  });
});

describe('reviewLogic — coverage validation', () => {
  const list = assembleWatchList({ attemptId: 'att-x', segments: SEGMENTS, repEvents: REP_EVENTS, flags: FLAGS });

  it('passes when every window is fully covered', () => {
    expect(validateCoverage(list, fullWatch(list))).toEqual({ complete: true, missing: [] });
  });

  it('fails and names the missing window', () => {
    const watched = fullWatch(list).slice(1); // drop session_start
    const r = validateCoverage(list, watched);
    expect(r.complete).toBe(false);
    expect(r.missing).toContain(list[0].id);
  });

  it('merges adjacent watched intervals (two halves cover one window)', () => {
    const w0 = list[0]; // session_start 0–30s
    const watched = [
      { part: 0, start_ms: 0, end_ms: 15_000 },
      { part: 0, start_ms: 15_000, end_ms: 30_000 },
      ...fullWatch(list).slice(1),
    ];
    expect(validateCoverage(list, watched).missing).not.toContain(w0.id);
  });

  it('does not credit coverage on the wrong part', () => {
    // Isolated case: identical time range, wrong part → not covered.
    // (In the full fixture, union-coverage from overlapping segment windows
    // can legitimately cover a window — that's by design, so test in isolation.)
    const solo = [{ id: 'w', kind: 'x', part: 1, start_ms: 0, end_ms: 30_000 }];
    expect(validateCoverage(solo, [{ part: 0, start_ms: 0, end_ms: 30_000 }]).missing).toContain('w');
    expect(validateCoverage(solo, [{ part: 1, start_ms: 0, end_ms: 30_000 }]).complete).toBe(true);
  });

  it('tolerates edge rounding within epsilon', () => {
    const watched = fullWatch(list).map((w) => ({ ...w, start_ms: w.start_ms + 300, end_ms: w.end_ms - 300 }));
    expect(validateCoverage(list, watched, 500).complete).toBe(true);
  });
});

describe('reviewLogic — §7.2 claims', () => {
  const NOW = 1_800_000_000_000;
  const fresh = { reviewer_id: 'judge-a', claimed_at: new Date(NOW - 5 * 60_000).toISOString(), decided_at: null };
  const stale = { reviewer_id: 'judge-a', claimed_at: new Date(NOW - 45 * 60_000).toISOString(), decided_at: null };
  const decided = { reviewer_id: 'judge-a', claimed_at: new Date(NOW - 5 * 60_000).toISOString(), decided_at: new Date(NOW).toISOString() };
  const attempt = { user_id: 'athlete-1', status: 'submitted' };

  it('claims expire after 30 min; decided rows never hold', () => {
    expect(claimIsActive(fresh, NOW)).toBe(true);
    expect(claimIsActive(stale, NOW)).toBe(false);
    expect(claimIsActive(decided, NOW)).toBe(false);
    expect(CLAIM_EXPIRY_MS).toBe(30 * 60 * 1000);
  });

  it('cannot claim your own attempt', () => {
    expect(canClaim({ attempt, reviews: [], reviewerId: 'athlete-1', nowMs: NOW })).toMatchObject({ ok: false, reason: 'own_attempt' });
  });

  it('cannot claim over an active claim; can claim over an expired one', () => {
    expect(canClaim({ attempt, reviews: [fresh], reviewerId: 'judge-b', nowMs: NOW })).toMatchObject({ ok: false, reason: 'claimed_by_other' });
    expect(canClaim({ attempt: { ...attempt, status: 'in_review' }, reviews: [stale], reviewerId: 'judge-b', nowMs: NOW }).ok).toBe(true);
  });

  it('only reviewable statuses are claimable', () => {
    expect(canClaim({ attempt: { ...attempt, status: 'needs_info' }, reviews: [], reviewerId: 'judge-b', nowMs: NOW }).ok).toBe(false);
    expect(canClaim({ attempt: { ...attempt, status: 'submitted' }, reviews: [], reviewerId: 'judge-b', nowMs: NOW }).ok).toBe(true);
  });

  it('deciding requires holding the active claim', () => {
    expect(canDecide({ reviews: [fresh], reviewerId: 'judge-a', nowMs: NOW }).ok).toBe(true);
    expect(canDecide({ reviews: [fresh], reviewerId: 'judge-b', nowMs: NOW })).toMatchObject({ ok: false, reason: 'not_claim_holder' });
    expect(canDecide({ reviews: [stale], reviewerId: 'judge-a', nowMs: NOW })).toMatchObject({ ok: false, reason: 'no_active_claim' });
  });

  it('activeClaim finds the single live claim', () => {
    expect(activeClaim([decided, stale, fresh], NOW)).toBe(fresh);
    expect(activeClaim([decided, stale], NOW)).toBeNull();
  });
});

describe('reviewLogic — decisions (§7.1/§7.3/§8.5)', () => {
  const attempt = {
    user_id: 'athlete-1', status: 'in_review', tier: 'verified_pending',
    claimed_pullups: 100, claimed_pushups: 200, claimed_squats: 300,
    submitted_to_leaderboard: true,
  };

  it('verify with no adjustments uses claimed counts, locks, and grants board visibility', () => {
    const r = applyDecision({ decision: 'verified', attempt, nowIso: 'T' });
    expect(r.valid).toBe(true);
    expect(r.attemptUpdate).toMatchObject({
      tier: 'verified', status: 'completed', locked_at: 'T',
      verified_pullups: 100, verified_pushups: 200, verified_squats: 300,
      submitted_to_leaderboard: true,
    });
  });

  it('verify restores board visibility after an appeal (rejection had cleared it)', () => {
    const rejected = { ...attempt, tier: 'rejected', submitted_to_leaderboard: false };
    const r = applyDecision({ decision: 'verified', attempt: rejected, nowIso: 'T' });
    expect(r.attemptUpdate.submitted_to_leaderboard).toBe(true);
  });

  it('verify does NOT grant visibility when a block-severity flag is present', () => {
    const blocked = { ...attempt, flags: [{ code: 'INCOMPLETE_WORK', severity: 'block' }] };
    const r = applyDecision({ decision: 'verified', attempt: blocked, nowIso: 'T' });
    expect(r.attemptUpdate.submitted_to_leaderboard).toBe(false);
  });

  it('adjustments require a note', () => {
    const r = applyDecision({ decision: 'verified', attempt, adjusted: { verified_pushups: 195 }, notes: '' });
    expect(r).toMatchObject({ valid: false, error: 'adjustments_require_note' });
    const ok = applyDecision({ decision: 'verified', attempt, adjusted: { verified_pushups: 197 }, notes: 'missed 3 on part 1' });
    expect(ok.valid).toBe(true);
    expect(ok.attemptUpdate.verified_pushups).toBe(197);
  });

  it('shortfall beyond max_rep_shortfall_pct cannot be verified', () => {
    const r = applyDecision({ decision: 'verified', attempt, adjusted: { verified_pushups: 180 }, notes: 'short', maxRepShortfallPct: 2 });
    expect(r).toMatchObject({ valid: false, error: 'shortfall_requires_missing_work_reject' }); // 10% short
    expect(repShortfallPct({ pushups: 180 })).toBeCloseTo(10);
    expect(repShortfallPct({ pullups: 100, pushups: 200, squats: 300 })).toBe(0);
  });

  it('reject requires a taxonomy reason, clears the board, and locks', () => {
    expect(applyDecision({ decision: 'rejected', attempt, rejectReason: 'nope' }).valid).toBe(false);
    const r = applyDecision({ decision: 'rejected', attempt, rejectReason: 'standards', notes: 'shallow squats throughout', nowIso: 'T' });
    expect(r.valid).toBe(true);
    expect(r.attemptUpdate).toMatchObject({ tier: 'rejected', status: 'completed', locked_at: 'T', submitted_to_leaderboard: false });
    expect(r.integrityStrike).toBe(false);
    expect(REJECT_TAXONOMY).toContain('missing_work');
  });

  it('integrity rejection carries a strike; 2 strikes honor-cap the future', () => {
    const r = applyDecision({ decision: 'rejected', attempt, rejectReason: 'integrity' });
    expect(r.integrityStrike).toBe(true);
    expect(strikesAfterRejection(0, 'integrity')).toBe(1);
    expect(strikesAfterRejection(1, 'standards')).toBe(1);
    expect(shouldHonorCapForStrikes(1)).toBe(false);
    expect(shouldHonorCapForStrikes(2)).toBe(true);
  });

  it('needs_info flips status only (no lock, no tier change)', () => {
    const r = applyDecision({ decision: 'needs_info', attempt, notes: 'show the transition again?' });
    expect(r.valid).toBe(true);
    expect(r.attemptUpdate).toEqual({ status: 'needs_info' });
  });
});

describe('reviewLogic — appeals (§7.1, E9)', () => {
  it('one appeal, rejections only', () => {
    expect(canAppeal({ attempt: { tier: 'rejected' }, reviews: [] }).ok).toBe(true);
    expect(canAppeal({ attempt: { tier: 'verified' }, reviews: [] })).toMatchObject({ ok: false, reason: 'not_rejected' });
    expect(canAppeal({ attempt: { tier: 'rejected' }, reviews: [{ is_appeal: true }] })).toMatchObject({ ok: false, reason: 'appeal_exhausted' });
  });

  it('appeal reviewer must differ; admin may repeat only as sole reviewer', () => {
    expect(appealReviewerOk({ originalReviewerId: 'a', candidateId: 'b', candidateRole: 'judge', reviewerCount: 3 })).toBe(true);
    expect(appealReviewerOk({ originalReviewerId: 'a', candidateId: 'a', candidateRole: 'judge', reviewerCount: 3 })).toBe(false);
    expect(appealReviewerOk({ originalReviewerId: 'a', candidateId: 'a', candidateRole: 'admin', reviewerCount: 1 })).toBe(true);
    expect(appealReviewerOk({ originalReviewerId: 'a', candidateId: 'a', candidateRole: 'admin', reviewerCount: 2 })).toBe(false);
  });
});
