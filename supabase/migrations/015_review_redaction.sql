-- ════════════════════════════════════════════════════════════════════
-- 015 — Owner-facing review redaction (Spec §6.1 RLS note, §7.1, E10).
--
-- Athletes may read their reviews' decision/notes — but never `watched`
-- (spot-check evidence) or the reviewer's identity. 013 shipped a direct
-- owner SELECT policy on `reviews` as a placeholder; this replaces it with
-- a redacted view:
--   • drop the owner policy (reviewers keep full row access via RLS);
--   • `review_decisions` view exposes only {id, attempt_id, decision,
--     decided_at, adjusted, notes, is_appeal} for decided reviews on the
--     caller's own attempts.
--
-- The view intentionally runs with definer (owner) privileges — that is what
-- lets it bypass the table RLS the athlete no longer has — and gates rows on
-- an explicit auth.uid() ownership predicate instead. Idempotent throughout.
-- ════════════════════════════════════════════════════════════════════

DROP POLICY IF EXISTS reviews_owner_read ON reviews;

CREATE OR REPLACE VIEW review_decisions AS
  SELECT r.id, r.attempt_id, r.decision, r.decided_at, r.adjusted, r.notes, r.is_appeal
  FROM reviews r
  WHERE r.decided_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM murph_attempts a
      WHERE a.id = r.attempt_id AND a.user_id = auth.uid()
    );

-- Owners query the view; anon gets no rows (auth.uid() is NULL).
GRANT SELECT ON review_decisions TO authenticated;
