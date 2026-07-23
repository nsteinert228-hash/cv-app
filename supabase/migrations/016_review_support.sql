-- ════════════════════════════════════════════════════════════════════
-- 016 — Review support (Spec §7.3, §7.5, §9.2).
--
-- SPEC-GAP: §6.1's DDL has no per-rep table, but §7.3 (jump-to-timestamp
-- no-rep windows), §7.5 (reviewer confirm/overturn ticks per rep, labeled-
-- data export) and server-side watch-list validation all require the §6.6
-- rep-event ledger on the server. §9.2 classifies assistive counts + flag
-- timestamps as operational data, so no consent gate applies. Additive
-- table, mirroring the client journal's repEvents shape.
--
-- Also: murph_attempts.needs_info_response — the athlete's text-only reply
-- in the needs_info loop (§7.1); one field, latest reply wins (MVP).
-- Idempotent throughout.
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS attempt_rep_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES murph_attempts(id) ON DELETE CASCADE,
  idx INT NOT NULL,                      -- client journal order
  t NUMERIC,                             -- session-monotonic ms
  exercise TEXT NOT NULL CHECK (exercise IN ('pullups','pushups','squats')),
  video_part INT,
  video_offset_ms INT,
  accepted BOOLEAN NOT NULL,
  norep_reason TEXT,
  confidence NUMERIC,
  advisory TEXT,
  UNIQUE (attempt_id, idx)
);
ALTER TABLE attempt_rep_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rep_events_owner ON attempt_rep_events;
CREATE POLICY rep_events_owner ON attempt_rep_events FOR ALL
  USING (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM murph_attempts a WHERE a.id = attempt_id AND a.user_id = auth.uid()));
DROP POLICY IF EXISTS rep_events_reviewer_read ON attempt_rep_events;
CREATE POLICY rep_events_reviewer_read ON attempt_rep_events FOR SELECT USING (public.is_reviewer());

CREATE INDEX IF NOT EXISTS idx_rep_events_attempt ON attempt_rep_events (attempt_id, idx);

ALTER TABLE murph_attempts
  ADD COLUMN IF NOT EXISTS needs_info_response TEXT;
