// ════════════════════════════════════════════════════════════════════
// reviewLogic.js — pure review-protocol logic (Spec §7). Shared by the
// review console (client) and the review-action edge function (server),
// so protocol enforcement can't drift between them. No imports — Deno
// loads this verbatim, and it stays dependency-free.
//
// Covers: §7.3 mandatory watch-list assembly (seeded per attempt id),
// watched-window coverage validation, §7.2 claim/expiry semantics,
// §7.1/§7.3 decision effects, §8.5 integrity strikes, appeal routing.
// ════════════════════════════════════════════════════════════════════

export const CLAIM_EXPIRY_MS = 30 * 60 * 1000;          // §7.2
export const REJECT_TAXONOMY = [
  'missing_work', 'standards', 'discontinuity', 'wrong_division', 'unreadable', 'integrity',
];
export const MURPH_TARGETS = { pullups: 100, pushups: 200, squats: 300 };

// Watch-window sizes (§7.3). The spec fixes 30 s / 20 s / 60 s; the no-rep
// window size is unspecified — 10 s centred on the event is the boring choice.
export const WIN = {
  SESSION_START_MS: 30_000,
  SEGMENT_HEAD_MS: 20_000,
  NOREP_MS: 10_000,
  RANDOM_MS: 30_000,
  RANDOM_PER_EXERCISE: 3,
  GAP_BOUNDARY_MS: 30_000,
  FINAL_MS: 60_000,
};

// ── Seeded RNG (deterministic per attempt id — reviewer can't skip) ──
// xmur3 string hash → mulberry32 PRNG. Stable across JS engines.
export function seededRng(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = (h ^= h >>> 16) >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── §7.3 mandatory watch list ─────────────────────────────────────────
// Inputs (all plain rows):
//   attemptId  — seeds the random windows
//   segments   — [{seq, exercise, video_part, video_offset_start_ms, video_offset_end_ms}]
//   repEvents  — [{accepted, norep_reason, video_part, video_offset_ms}]
//   flags      — attempt.flags [{code, detail:{part?}}]
// Output: [{id, kind, label, part, start_ms, end_ms}] — the console renders it
// as a checklist; review-action re-derives it server-side for validation.
export function assembleWatchList({ attemptId, segments = [], repEvents = [], flags = [] }) {
  const windows = [];
  const push = (kind, label, part, start, end) => {
    if (end <= start) return;
    windows.push({ id: `${kind}:${windows.length}`, kind, label, part, start_ms: Math.max(0, Math.round(start)), end_ms: Math.round(end) });
  };

  // 1. Session start (division/vest pan): first 30 s of part 0.
  push('session_start', 'Session start — division & vest pan', 0, 0, WIN.SESSION_START_MS);

  const work = segments.filter((s) => s.exercise !== 'rest' && s.video_offset_start_ms != null);

  // 2. Each segment's first 20 s.
  for (const s of work) {
    const end = s.video_offset_end_ms != null
      ? Math.min(s.video_offset_start_ms + WIN.SEGMENT_HEAD_MS, s.video_offset_end_ms)
      : s.video_offset_start_ms + WIN.SEGMENT_HEAD_MS;
    push('segment_head', `${s.exercise} segment #${s.seq} — first 20 s`, s.video_part ?? 0, s.video_offset_start_ms, end);
  }

  // 3. Every AI-flagged no-rep moment (10 s centred).
  for (const e of repEvents) {
    if (e.accepted || e.video_offset_ms == null) continue;
    push('norep', `No-rep (${e.norep_reason || 'flagged'})`, e.video_part ?? 0,
      e.video_offset_ms - WIN.NOREP_MS / 2, e.video_offset_ms + WIN.NOREP_MS / 2);
  }

  // 4. Every RECORDING_GAP boundary: first 30 s of the post-gap part.
  for (const f of flags) {
    if (f.code !== 'RECORDING_GAP') continue;
    const part = f.detail && f.detail.part != null ? f.detail.part : null;
    if (part == null) continue;
    push('gap_boundary', `After recording gap — part ${part} start`, part, 0, WIN.GAP_BOUNDARY_MS);
  }

  // 5. Three seeded-random 30 s windows per exercise, inside that exercise's
  //    segment spans (duration-weighted pick, deterministic from attempt id).
  const rng = seededRng(String(attemptId));
  for (const exercise of ['pullups', 'pushups', 'squats']) {
    const spans = work
      .filter((s) => s.exercise === exercise && s.video_offset_end_ms != null)
      .map((s) => ({ part: s.video_part ?? 0, start: s.video_offset_start_ms, len: Math.max(0, s.video_offset_end_ms - s.video_offset_start_ms) }))
      .filter((sp) => sp.len > 0);
    const totalLen = spans.reduce((n, sp) => n + sp.len, 0);
    if (!totalLen) continue;
    for (let i = 0; i < WIN.RANDOM_PER_EXERCISE; i++) {
      let point = rng() * totalLen;
      let chosen = spans[spans.length - 1];
      for (const sp of spans) { if (point < sp.len) { chosen = sp; break; } point -= sp.len; }
      const maxStart = Math.max(0, chosen.len - WIN.RANDOM_MS);
      const offset = Math.min(point, maxStart);
      const start = chosen.start + offset;
      push('random', `${exercise} spot-check ${i + 1}`, chosen.part, start, Math.min(start + WIN.RANDOM_MS, chosen.start + chosen.len));
    }
  }

  // 6. Final 60 s of calisthenics (end of the chronologically-last work
  // segment). Offsets reset per video part, so order by (part, offset) —
  // a part-0 segment with a large offset must not beat a later part-1 one.
  const ended = work.filter((s) => s.video_offset_end_ms != null);
  if (ended.length) {
    const last = ended.reduce((a, b) => {
      const ap = a.video_part ?? 0, bp = b.video_part ?? 0;
      if (ap !== bp) return bp > ap ? b : a;
      return b.video_offset_end_ms >= a.video_offset_end_ms ? b : a;
    });
    push('final', 'Final 60 s of calisthenics', last.video_part ?? 0,
      Math.max(0, last.video_offset_end_ms - WIN.FINAL_MS), last.video_offset_end_ms);
  }

  return windows;
}

// ── Coverage validation (server-side gate for decisions) ─────────────
// watched: [{part, start_ms, end_ms}] as logged by the console. Each mandatory
// window must be covered by the union of watched intervals on its part, with a
// small epsilon per edge for player seek rounding.
export function validateCoverage(watchList, watched = [], epsilonMs = 500) {
  const byPart = new Map();
  for (const w of watched) {
    if (w == null || w.part == null) continue;
    if (!byPart.has(w.part)) byPart.set(w.part, []);
    byPart.get(w.part).push([w.start_ms, w.end_ms]);
  }
  // merge intervals per part
  for (const [part, list] of byPart) {
    list.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of list) {
      if (merged.length && s <= merged[merged.length - 1][1]) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      } else merged.push([s, e]);
    }
    byPart.set(part, merged);
  }
  const missing = [];
  for (const win of watchList) {
    const needStart = win.start_ms + epsilonMs;
    const needEnd = win.end_ms - epsilonMs;
    if (needEnd <= needStart) continue; // degenerate after epsilon — auto-pass
    const merged = byPart.get(win.part) || [];
    const ok = merged.some(([s, e]) => s <= needStart && e >= needEnd);
    if (!ok) missing.push(win.id);
  }
  return { complete: missing.length === 0, missing };
}

// ── §7.2 claims ───────────────────────────────────────────────────────
export function claimIsActive(review, nowMs) {
  if (!review || review.decided_at) return false;
  const claimed = new Date(review.claimed_at).getTime();
  return nowMs - claimed < CLAIM_EXPIRY_MS;
}

// The single active (undecided, unexpired) claim among an attempt's reviews.
export function activeClaim(reviews = [], nowMs) {
  for (const r of reviews) if (claimIsActive(r, nowMs)) return r;
  return null;
}

export function canClaim({ attempt, reviews = [], reviewerId, nowMs }) {
  if (!attempt) return { ok: false, reason: 'not_found' };
  if (attempt.user_id === reviewerId) return { ok: false, reason: 'own_attempt' }; // §7.2
  if (!['submitted', 'in_review'].includes(attempt.status)) return { ok: false, reason: 'not_reviewable' };
  const holder = activeClaim(reviews, nowMs);
  if (holder && holder.reviewer_id !== reviewerId) return { ok: false, reason: 'claimed_by_other' };
  return { ok: true, reason: null };
}

// May this reviewer decide right now? (Must hold the active claim.)
export function canDecide({ reviews = [], reviewerId, nowMs }) {
  const holder = activeClaim(reviews, nowMs);
  if (!holder) return { ok: false, reason: 'no_active_claim' };
  if (holder.reviewer_id !== reviewerId) return { ok: false, reason: 'not_claim_holder' };
  return { ok: true, reason: null };
}

// ── Decisions (§7.1, §7.3, §8.5) ─────────────────────────────────────
export function repShortfallPct(counts) {
  let worst = 0;
  for (const ex of Object.keys(MURPH_TARGETS)) {
    const c = counts[ex];
    if (c == null) continue;
    const target = MURPH_TARGETS[ex];
    worst = Math.max(worst, ((target - Math.min(c, target)) / target) * 100);
  }
  return worst;
}

// Validate + compute the murph_attempts update for a decision.
// adjusted: {verified_pullups?, verified_pushups?, verified_squats?, division_vest?, …}
// Returns { valid, error, attemptUpdate, reviewPatch, integrityStrike }.
export function applyDecision({ decision, attempt, adjusted = null, rejectReason = null, notes = '', maxRepShortfallPct = 2, nowIso = new Date().toISOString() }) {
  const fail = (error) => ({ valid: false, error, attemptUpdate: null, reviewPatch: null, integrityStrike: false });

  if (decision === 'needs_info') {
    return {
      valid: true, error: null, integrityStrike: false,
      attemptUpdate: { status: 'needs_info' },
      reviewPatch: { decision: 'needs_info', decided_at: nowIso, notes: notes || null },
    };
  }

  if (decision === 'verified') {
    const verified = {
      verified_pullups: adjusted?.verified_pullups ?? attempt.claimed_pullups,
      verified_pushups: adjusted?.verified_pushups ?? attempt.claimed_pushups,
      verified_squats: adjusted?.verified_squats ?? attempt.claimed_squats,
    };
    const adjustedAny = ['verified_pullups', 'verified_pushups', 'verified_squats']
      .some((k) => adjusted && adjusted[k] != null && adjusted[k] !== attempt[k.replace('verified', 'claimed')]);
    if (adjustedAny && !notes) return fail('adjustments_require_note'); // §7.3
    const shortfall = repShortfallPct({
      pullups: verified.verified_pullups, pushups: verified.verified_pushups, squats: verified.verified_squats,
    });
    if (shortfall > maxRepShortfallPct) return fail('shortfall_requires_missing_work_reject'); // §7.3
    // Verification (re)grants board visibility — the appeal path re-verifies
    // attempts whose rejection cleared it — unless a block-severity flag
    // (INCOMPLETE_WORK / DUPLICATE_VIDEO) is present (§6.1).
    const blocked = (attempt.flags || []).some((f) => f && f.severity === 'block');
    return {
      valid: true, error: null, integrityStrike: false,
      attemptUpdate: {
        ...verified, tier: 'verified', status: 'completed', locked_at: nowIso,
        submitted_to_leaderboard: !blocked,
        ...(adjusted && adjusted.division_vest != null ? { division_vest: adjusted.division_vest } : {}),
        ...(adjusted && adjusted.vest_weight_lb != null ? { vest_weight_lb: adjusted.vest_weight_lb } : {}),
        ...(adjusted && adjusted.division_partition ? { division_partition: adjusted.division_partition } : {}),
      },
      reviewPatch: { decision: 'verified', decided_at: nowIso, adjusted, notes: notes || null },
    };
  }

  if (decision === 'rejected') {
    if (!REJECT_TAXONOMY.includes(rejectReason)) return fail('invalid_reject_reason');
    return {
      valid: true, error: null,
      integrityStrike: rejectReason === 'integrity', // §8.5
      attemptUpdate: {
        tier: 'rejected', status: 'completed', locked_at: nowIso,
        submitted_to_leaderboard: false, // rejection clears the board row (§6.1)
      },
      reviewPatch: { decision: 'rejected', decided_at: nowIso, adjusted, notes: `${rejectReason}${notes ? ': ' + notes : ''}` },
    };
  }

  return fail('unknown_decision');
}

export function strikesAfterRejection(currentStrikes, rejectReason) {
  return rejectReason === 'integrity' ? (currentStrikes || 0) + 1 : (currentStrikes || 0);
}

// 2 strikes → all future submissions honor-capped pending admin review (§8.5).
export function shouldHonorCapForStrikes(strikes) { return (strikes || 0) >= 2; }

// ── Appeals (§7.1, E9) ────────────────────────────────────────────────
export function canAppeal({ attempt, reviews = [] }) {
  if (!attempt || attempt.tier !== 'rejected') return { ok: false, reason: 'not_rejected' };
  if (reviews.some((r) => r.is_appeal)) return { ok: false, reason: 'appeal_exhausted' }; // one appeal
  return { ok: true, reason: null };
}

// The appeal reviewer must differ from the original decider; admin may take it
// when they're the only reviewer (E9). The own-attempt rule still applies via canClaim.
export function appealReviewerOk({ originalReviewerId, candidateId, candidateRole, reviewerCount }) {
  if (candidateId !== originalReviewerId) return true;
  return candidateRole === 'admin' && (reviewerCount || 0) <= 1;
}
