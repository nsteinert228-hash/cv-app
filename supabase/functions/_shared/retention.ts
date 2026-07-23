// Retention windows (Spec §6.5). These numbers MUST match the consent copy
// verbatim (src/consentCopy.js). Single source of truth for the sweep.
export const RETENTION = {
  VERIFIED_VIDEO_DAYS: 90,   // verified attempts: video deleted 90 d post-decision
  REJECTED_VIDEO_DAYS: 30,   // rejected: 30 d (appeal window)
  DRAFT_DAYS: 7,             // drafts never finalized: 7 d (E1)
  // Training-consented video is retained until consent revocation or deletion
  // (so the Phase-2/3 pipeline keeps footage) — handled as an exception below.
};

export const VIDEO_BUCKET = "murph-videos";
export const DERIVED_BUCKET = "murph-derived";
