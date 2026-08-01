// ════════════════════════════════════════════════════════════════════
// consentCopy.js — versioned consent strings (Spec §9.2). THIS is the file
// the startup lawyer edits; everything else references it by key. Bump the
// `version` when copy changes — the consents ledger records which version a
// user granted, so prior grants stay auditable.
//
// ⚠️ Engineering placeholder copy — NOT legal advice. Needs a counsel pass
// before public launch (§9). Retention numbers below MUST match
// supabase/functions/_shared/retention.ts (90 / 30 / 7 days).
// ════════════════════════════════════════════════════════════════════

export const CONSENT = {
  tos: {
    version: '2026-06-01',
    title: 'Terms of Service & Privacy',
    required: true,
    body: `By creating an account you agree to our Terms of Service and Privacy Policy. ` +
      `You grant a non-exclusive, worldwide, royalty-free license to host, transcode, and ` +
      `display your submitted workout videos TO REVIEWERS for verification only — never ` +
      `for public display. This license survives until you delete the content or your account. ` +
      `You must be 18 or older to create an account.`,
  },
  video_license: {
    version: '2026-08-01', // divisions removed: dropped "vest plates" from the audio example
    title: 'Video for verification',
    required: true,
    body: `Your recorded video is private. It is used only to verify your attempt and is ` +
      `viewable solely by you and our reviewers. It is NEVER shown publicly or to other ` +
      `athletes. Audio is recorded for verification context (rep sounds). ` +
      `Verified attempt videos are deleted 90 days after the review decision; rejected ` +
      `attempts after 30 days; unfinished drafts after 7 days.`,
  },
  training_data: {
    version: '2026-06-01',
    title: 'Help improve verification (optional)',
    required: false,
    defaultOn: false,
    body: `Allow my workout videos and derived movement data (pose keypoints) to be used to ` +
      `improve this product's automated verification models. Optional — verification works ` +
      `either way. Revocable anytime; revocation stops future use and removes your data from ` +
      `training sets built after revocation. If you turn this ON, your attempt videos are ` +
      `retained until you revoke consent or delete them (rather than the standard 90 days), ` +
      `so the model-training pipeline has footage.`,
  },
  // Shown in pre-flight, not a ledger grant (Spec §9.2.4 / §9.2.5).
  bystander_notice:
    `Position your camera to capture you, not others. By recording in a shared space you ` +
    `confirm you have any permission your gym requires.`,
  mic_notice:
    `Your microphone is recorded along with video for verification context.`,
};

// The three ledger-tracked consent kinds.
export const CONSENT_KINDS = ['tos', 'video_license', 'training_data'];
