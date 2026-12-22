-- Custom SQL migration (B1.4): Capture photo quarantine (quarantine_records) rules and privileges.
-- Append-only. DELETE only once record_delete_after has passed (clock_timestamp(), never now()).
-- The 30-day and 90-day periods are chosen by the application and are not enforced here.

CREATE FUNCTION "public"."capture_quarantine_forbid_change"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:quarantine_record_append_only' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_quarantine_before_delete"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT (OLD.record_delete_after < clock_timestamp()) THEN
    RAISE EXCEPTION 'capture_rule:quarantine_record_delete_before_retention' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;--> statement-breakpoint

CREATE TRIGGER "quarantine_records_a_no_update" BEFORE UPDATE ON "public"."quarantine_records"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_quarantine_forbid_change"();--> statement-breakpoint
CREATE TRIGGER "quarantine_records_b_before_delete" BEFORE DELETE ON "public"."quarantine_records"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_quarantine_before_delete"();--> statement-breakpoint
CREATE TRIGGER "quarantine_records_c_no_truncate" BEFORE TRUNCATE ON "public"."quarantine_records"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_quarantine_forbid_change"();--> statement-breakpoint

-- Privileges. The roles were created by provisioning (checked by migration 0003).
REVOKE ALL ON TABLE "public"."quarantine_records" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."quarantine_records" FROM "capture_runtime";--> statement-breakpoint
REVOKE ALL ON TABLE "public"."quarantine_records" FROM "capture_readonly";--> statement-breakpoint
-- DELETE is granted; the trigger limits it to records past retention. No UPDATE, never TRUNCATE.
GRANT SELECT, INSERT, DELETE ON TABLE "public"."quarantine_records" TO "capture_runtime";--> statement-breakpoint
GRANT SELECT ON TABLE "public"."quarantine_records" TO "capture_readonly";
