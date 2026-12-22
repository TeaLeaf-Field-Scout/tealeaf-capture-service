-- Custom SQL migration (B1.2): idempotency_entries trigger rules and privileges.
-- Same style as B1.1: functions owned by the migration role, fixed search_path, "capture_rule:" messages.
-- Time decisions use clock_timestamp(), never now().

CREATE FUNCTION "public"."capture_idem_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- A reservation is the only way an entry is born.
  IF NEW.state <> 'reserved' THEN
    RAISE EXCEPTION 'capture_rule:idempotency_initial_state_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_idem_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- A completed entry is immutable.
  IF OLD.state = 'completed' THEN
    RAISE EXCEPTION 'capture_rule:idempotency_completed_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.user_id, NEW.operation, NEW.idempotency_key, NEW.fingerprint, NEW.client_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.user_id, OLD.operation, OLD.idempotency_key, OLD.fingerprint, OLD.client_id, OLD.created_at) THEN
    RAISE EXCEPTION 'capture_rule:idempotency_identity_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.retain_until IS DISTINCT FROM OLD.retain_until THEN
    RAISE EXCEPTION 'capture_rule:idempotency_retention_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- reserved -> completed is the only state change.
  IF NEW.state <> OLD.state AND NOT (OLD.state = 'reserved' AND NEW.state = 'completed') THEN
    RAISE EXCEPTION 'capture_rule:idempotency_state_transition_forbidden' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.owner_epoch < OLD.owner_epoch OR NEW.owner_epoch > OLD.owner_epoch + 1 THEN
    RAISE EXCEPTION 'capture_rule:idempotency_epoch_invalid' USING ERRCODE = 'check_violation';
  ELSIF NEW.owner_epoch = OLD.owner_epoch + 1 THEN
    -- Takeover: still reserved after the update (the completion update never changes the epoch), and
    -- only once the previous lease has run out.
    IF OLD.state <> 'reserved' OR NEW.state <> 'reserved' THEN
      RAISE EXCEPTION 'capture_rule:idempotency_takeover_requires_reserved' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (OLD.lease_until < clock_timestamp()) THEN
      RAISE EXCEPTION 'capture_rule:idempotency_takeover_lease_live' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- Same epoch: the lease never changes.
    IF NEW.lease_until IS DISTINCT FROM OLD.lease_until THEN
      RAISE EXCEPTION 'capture_rule:idempotency_lease_change_requires_takeover' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_idem_before_delete"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT (OLD.retain_until < clock_timestamp()) THEN
    RAISE EXCEPTION 'capture_rule:idempotency_delete_before_retention' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_idem_forbid_truncate"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:idempotency_truncate_forbidden' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE TRIGGER "idempotency_entries_a_before_insert" BEFORE INSERT ON "public"."idempotency_entries"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_idem_before_insert"();--> statement-breakpoint
CREATE TRIGGER "idempotency_entries_b_before_update" BEFORE UPDATE ON "public"."idempotency_entries"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_idem_before_update"();--> statement-breakpoint
CREATE TRIGGER "idempotency_entries_c_before_delete" BEFORE DELETE ON "public"."idempotency_entries"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_idem_before_delete"();--> statement-breakpoint
CREATE TRIGGER "idempotency_entries_d_no_truncate" BEFORE TRUNCATE ON "public"."idempotency_entries"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_idem_forbid_truncate"();--> statement-breakpoint

-- Privileges. The roles were created by provisioning (checked by migration 0003).
REVOKE ALL ON TABLE "public"."idempotency_entries" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."idempotency_entries" FROM "capture_runtime";--> statement-breakpoint
REVOKE ALL ON TABLE "public"."idempotency_entries" FROM "capture_readonly";--> statement-breakpoint
-- DELETE is granted; the trigger limits it to entries past retention. Never TRUNCATE.
GRANT SELECT, INSERT, DELETE ON TABLE "public"."idempotency_entries" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("owner_epoch", "lease_until", "state", "stored_status", "stored_body",
              "resulting_generation", "resulting_submission_version", "resulting_manifest_version")
  ON TABLE "public"."idempotency_entries" TO "capture_runtime";--> statement-breakpoint
GRANT SELECT ON TABLE "public"."idempotency_entries" TO "capture_readonly";
