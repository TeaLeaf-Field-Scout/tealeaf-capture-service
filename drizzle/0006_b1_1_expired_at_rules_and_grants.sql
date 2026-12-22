-- Custom SQL migration (B1.1 follow-up): fence.expired_at rules, and grants for the new columns.
-- expired_at: set only when last_state changes to expired in the same UPDATE, only once, null in every
-- other state (table CHECK), and cleared by a restart (generation + 1), which is the only change after it is set.

CREATE OR REPLACE FUNCTION "public"."capture_fence_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (NEW.user_id, NEW.resource_type, NEW.client_id) IS DISTINCT FROM (OLD.user_id, OLD.resource_type, OLD.client_id) THEN
    RAISE EXCEPTION 'capture_rule:fence_key_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- observation_id is set once; after that the row never changes again.
  IF OLD.observation_id IS NOT NULL THEN
    RAISE EXCEPTION 'capture_rule:fence_finalized_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.estate_id IS DISTINCT FROM OLD.estate_id OR NEW.division_id IS DISTINCT FROM OLD.division_id THEN
    RAISE EXCEPTION 'capture_rule:fence_scope_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.last_submission_version < OLD.last_submission_version
     OR NEW.last_manifest_version < OLD.last_manifest_version THEN
    RAISE EXCEPTION 'capture_rule:fence_version_decreased' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.generation < OLD.generation THEN
    RAISE EXCEPTION 'capture_rule:fence_generation_lowered' USING ERRCODE = 'check_violation';
  ELSIF NEW.generation > OLD.generation THEN
    IF NEW.generation <> OLD.generation + 1 THEN
      RAISE EXCEPTION 'capture_rule:fence_generation_skipped' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.last_state <> 'evidence_pending' OR NEW.observation_id IS NOT NULL THEN
      RAISE EXCEPTION 'capture_rule:fence_generation_bump_invalid' USING ERRCODE = 'check_violation';
    END IF;
    -- A restart clears expired_at.
    IF NEW.expired_at IS NOT NULL THEN
      RAISE EXCEPTION 'capture_rule:fence_expired_at_not_cleared_on_restart' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NOT public.capture_submission_state_change_allowed(OLD.last_state, NEW.last_state) THEN
      RAISE EXCEPTION 'capture_rule:fence_state_transition_forbidden' USING ERRCODE = 'check_violation';
    END IF;
    -- null -> value only together with the state finalized (the table CHECK states the converse).
    IF NEW.observation_id IS NOT NULL AND NEW.last_state <> 'finalized' THEN
      RAISE EXCEPTION 'capture_rule:fence_observation_requires_finalized' USING ERRCODE = 'check_violation';
    END IF;
    -- Without a restart, expired_at never changes once set, and is only set by the change to expired.
    IF OLD.expired_at IS NOT NULL THEN
      IF NEW.expired_at IS DISTINCT FROM OLD.expired_at THEN
        RAISE EXCEPTION 'capture_rule:fence_expired_at_immutable' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.expired_at IS NOT NULL AND NOT (NEW.last_state = 'expired' AND OLD.last_state <> 'expired') THEN
      RAISE EXCEPTION 'capture_rule:fence_expired_at_requires_expiry_change' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- Application role: expired_at is written by the expiry sweep and cleared by a restart. Replace rewrites the
-- metadata, so the new location and offset columns are updatable like the other metadata columns.
GRANT UPDATE ("expired_at") ON TABLE "public"."capture_generation_fence" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("captured_at_utc_offset_minutes", "location_accuracy_meters", "location_source")
  ON TABLE "public"."pending_submissions" TO "capture_runtime";
