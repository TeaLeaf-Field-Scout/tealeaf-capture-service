-- Custom SQL migration (B1.1 follow-up): the expiry sweep also expires a quarantined submission.
-- Permitted changes of pending_submissions.state and capture_generation_fence.last_state (every other pair is refused):
--   evidence_pending -> quarantined | expired | finalized
--   quarantined      -> evidence_pending | expired
CREATE OR REPLACE FUNCTION "public"."capture_submission_state_change_allowed"(old_state text, new_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT old_state = new_state
      OR (old_state = 'evidence_pending' AND new_state IN ('quarantined', 'expired', 'finalized'))
      OR (old_state = 'quarantined' AND new_state IN ('evidence_pending', 'expired'))
$$;
