-- ════════════════════════════════════════════════════════════════════
-- 017 — Atomic review claims (Spec §7.2; found by the Task 2.5 gate).
--
-- BUG: review-action's claim was check-then-insert; two concurrent claims
-- both passed canClaim() before either row landed → two "active" claims,
-- and the loser's orphaned undecided row then locked the attempt for
-- 30 minutes against everyone (including the real holder's re-claim).
--
-- FIX: at most ONE undecided review row per attempt, enforced by a partial
-- unique index — the insert itself becomes the race arbiter (23505 → 409).
-- Expired undecided claims are deleted by review-action just before a new
-- claim insert; losing that "claimed but walked away" audit trail is an
-- accepted MVP trade (SPEC-GAPS 2.5).
--
-- Cleanup first: keep only the newest undecided row per attempt so the
-- index can build on already-raced data. Idempotent throughout.
-- ════════════════════════════════════════════════════════════════════

DELETE FROM reviews r
USING reviews newer
WHERE r.attempt_id = newer.attempt_id
  AND r.decided_at IS NULL AND newer.decided_at IS NULL
  AND (newer.claimed_at > r.claimed_at
       OR (newer.claimed_at = r.claimed_at AND newer.id > r.id));

CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_one_active_claim
  ON reviews (attempt_id) WHERE decided_at IS NULL;
