// ════════════════════════════════════════════════════════════════════
// plausibility.js — AUTHORITATIVE flag registry (Spec §6.3) + threshold
// engine. Imported by BOTH the client (display) and the finalize-submission
// edge function (server-side flag computation), so the two never drift.
// Adding a flag = editing this one module + the §6.3 table. Pure ES module
// (no Node/Deno-specific imports) so Deno can import it verbatim.
//
// Severities: info (annotate only) · review (route to a human reviewer) ·
// block (keep off the board: clears submitted_to_leaderboard / honor-caps).
// All flags annotate; none auto-reject (Spec §6.3) — block only affects board
// visibility, the human reviewer still decides verified/rejected.
// ════════════════════════════════════════════════════════════════════

export const SEVERITY = { INFO: 'info', REVIEW: 'review', BLOCK: 'block' };
const SEVERITY_RANK = { info: 0, review: 1, block: 2 };

// The complete registry. Codes mirror Spec §6.3 (plausibility codes +
// capture-time codes from §5). Keep in lock-step with the §6.3 table.
export const FLAGS = {
  // ── Plausibility (computed in finalize-submission) ──
  TIME_IMPLAUSIBLE: { severity: SEVERITY.REVIEW, label: 'Time implausible', description: 'Total time below the plausible floor for the division.' },
  RUN_TOO_FAST: { severity: SEVERITY.REVIEW, label: 'Run too fast', description: 'A run leg paced under 4:00/mi.' },
  WORK_TOO_FAST: { severity: SEVERITY.REVIEW, label: 'Calisthenics too fast', description: 'Calisthenics block under the minimum plausible time.' },
  REP_RATE: { severity: SEVERITY.REVIEW, label: 'Rep rate high', description: 'A segment sustained an implausible rep rate.' },
  CLAIM_DELTA: { severity: SEVERITY.REVIEW, label: 'Claim delta', description: 'Athlete-claimed count diverges from the AI count.' },
  DUPLICATE_VIDEO: { severity: SEVERITY.BLOCK, label: 'Duplicate video', description: 'This video hash already exists under another user.' },

  // ── Capture-time (emitted by the session engine, §5) ──
  CLOCK_DRIFT: { severity: SEVERITY.REVIEW, label: 'Clock drift', description: 'Client vs server clock disagreement > 5 s.' },
  OFFLINE_EVENTS: { severity: SEVERITY.REVIEW, label: 'Offline events', description: 'Some phase events were queued offline.' },
  GPS_GAP: { severity: SEVERITY.REVIEW, label: 'GPS gap', description: 'Gap between accepted GPS samples > 15 s.' },
  GPS_TELEPORT: { severity: SEVERITY.REVIEW, label: 'GPS teleport', description: 'An impossible GPS jump was dropped.' },
  RUN_LOOP_MISMATCH: { severity: SEVERITY.INFO, label: 'Loop mismatch', description: 'Run start and finish are far apart (point-to-point routes are legal).' },
  RUN_MANUAL_END: { severity: SEVERITY.REVIEW, label: 'Manual run end', description: 'A run leg was ended manually (GPS death).' },
  RECORDING_GAP: { severity: SEVERITY.REVIEW, label: 'Recording gap', description: 'The recording was interrupted; a new part was started.' },
  DETECTION_DEGRADED: { severity: SEVERITY.INFO, label: 'Detection degraded', description: 'Live pose detection dropped below target fps.' },
  DETECTION_DISABLED: { severity: SEVERITY.REVIEW, label: 'Detection disabled', description: 'Live counting was disabled (thermal); reviewer counts from video.' },
  INCOMPLETE_WORK: { severity: SEVERITY.BLOCK, label: 'Incomplete work', description: 'Targets not met — kept for the athlete, excluded from boards.' },
  EVICTION_RISK: { severity: SEVERITY.INFO, label: 'Eviction risk', description: 'Journal at risk of storage eviction before upload.' },
  DOB_EDIT: { severity: SEVERITY.REVIEW, label: 'DOB edit', description: 'Date of birth changed after first submission.' },
  BYSTANDER: { severity: SEVERITY.REVIEW, label: 'Bystander', description: 'Possible bystanders in frame — routed to admin.' },

  // ── Moderation (admin-action, §8.6) ──
  ADMIN_HIDDEN: { severity: SEVERITY.BLOCK, label: 'Hidden by admin', description: 'Removed from boards by an admin (reason in detail).' },
};

// Default thresholds — MIRROR the app_config seeds in migration 013 (§6.3).
// The server reads the live app_config; the client uses these for preview.
export const DEFAULT_THRESHOLDS = {
  min_total_seconds_vest: 1920,
  min_total_seconds_novest: 1680,
  min_leg_pace_s_per_mi: 240,
  min_calisthenics_seconds: 900,
  max_rep_rate_per_min: { pullups: 35, pushups: 70, squats: 75 },
  max_claim_delta_pct: 5,
  claim_delta_pose_quality_min: 0.6,
  max_rep_shortfall_pct: 2,
  max_recording_gap_s: 120,
  honor_min_seconds: 900,
  honor_max_seconds: 21600,
  honor_max_days_back: 30,
};

export function severityOf(code) {
  return FLAGS[code] ? FLAGS[code].severity : SEVERITY.REVIEW;
}

export function makeFlag(code, detail = null, at = null) {
  return { code, severity: severityOf(code), detail, at };
}

export function isKnownFlag(code) { return Object.prototype.hasOwnProperty.call(FLAGS, code); }

export function isBlocking(flags = []) {
  return flags.some((f) => severityOf(f.code) === SEVERITY.BLOCK);
}

export function highestSeverity(flags = []) {
  let max = -1;
  for (const f of flags) max = Math.max(max, SEVERITY_RANK[severityOf(f.code)] ?? 0);
  return max < 0 ? null : Object.keys(SEVERITY_RANK).find((k) => SEVERITY_RANK[k] === max);
}

// ── Moderation flag surgery (§8.6) — pure, shared by admin-action ────
// Hide appends ADMIN_HIDDEN (idempotent: replaces a prior one); unhide
// removes it. Board eligibility after unhide is the caller's decision —
// other block-severity flags (e.g. DUPLICATE_VIDEO) still keep it off.
export function addAdminHidden(flags = [], reason = '', by = null, atIso = new Date().toISOString()) {
  return [
    ...flags.filter((f) => f && f.code !== 'ADMIN_HIDDEN'),
    makeFlag('ADMIN_HIDDEN', { reason: String(reason || '').slice(0, 500), by }, atIso),
  ];
}

export function removeAdminHidden(flags = []) {
  return flags.filter((f) => f && f.code !== 'ADMIN_HIDDEN');
}

// "Unreviewed extraordinary time" neutral marker (Spec §6.3, §8.3): honor
// entries flagged TIME_IMPLAUSIBLE render with a neutral marker, not hidden.
export function isExtraordinaryUnreviewed(tier, flags = []) {
  return tier === 'honor' && flags.some((f) => f.code === 'TIME_IMPLAUSIBLE');
}

// ── Threshold engine (shared by finalize-submission) ─────────────────
// metrics: {
//   totalSeconds, vest, legPaces:[s/mi], calisthenicsSeconds,
//   repRates:{pullups,pushups,squats}, claimDeltaPct, poseQuality,
//   recordingGapTotalS, duplicateVideo, incompleteWork
// }
export function computePlausibilityFlags(metrics = {}, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const flags = [];
  const add = (code, detail) => flags.push(makeFlag(code, detail));

  if (metrics.totalSeconds != null) {
    const floor = metrics.vest ? t.min_total_seconds_vest : t.min_total_seconds_novest;
    if (metrics.totalSeconds < floor) add('TIME_IMPLAUSIBLE', { totalSeconds: metrics.totalSeconds, floor });
  }
  if (Array.isArray(metrics.legPaces)) {
    for (const [i, pace] of metrics.legPaces.entries()) {
      if (pace != null && pace < t.min_leg_pace_s_per_mi) add('RUN_TOO_FAST', { leg: i + 1, paceSPerMi: pace });
    }
  }
  if (metrics.calisthenicsSeconds != null && metrics.calisthenicsSeconds < t.min_calisthenics_seconds) {
    add('WORK_TOO_FAST', { calisthenicsSeconds: metrics.calisthenicsSeconds });
  }
  if (metrics.repRates) {
    for (const ex of ['pullups', 'pushups', 'squats']) {
      const r = metrics.repRates[ex];
      if (r != null && r > t.max_rep_rate_per_min[ex]) add('REP_RATE', { exercise: ex, perMin: r });
    }
  }
  if (metrics.claimDeltaPct != null &&
      metrics.claimDeltaPct > t.max_claim_delta_pct &&
      (metrics.poseQuality == null || metrics.poseQuality >= t.claim_delta_pose_quality_min)) {
    add('CLAIM_DELTA', { deltaPct: metrics.claimDeltaPct });
  }
  if (metrics.recordingGapTotalS != null && metrics.recordingGapTotalS > t.max_recording_gap_s) {
    add('RECORDING_GAP', { totalGapS: metrics.recordingGapTotalS, autoNeedsInfo: true });
  }
  if (metrics.duplicateVideo) add('DUPLICATE_VIDEO', {});
  if (metrics.incompleteWork) add('INCOMPLETE_WORK', {});

  return flags;
}

// Honor quick-log hard validation (Spec §6.3 — the only hard rule).
export function validateHonorTime(totalSeconds, thresholds = DEFAULT_THRESHOLDS) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  if (totalSeconds == null || !isFinite(totalSeconds)) return 'Enter a valid time.';
  if (totalSeconds < t.honor_min_seconds) return `Time must be at least ${fmt(t.honor_min_seconds)}.`;
  if (totalSeconds > t.honor_max_seconds) return `Time must be under ${fmt(t.honor_max_seconds)}.`;
  return null;
}

function fmt(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}
