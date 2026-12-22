-- Custom SQL migration (B1.1): privileges of the application role (capture_runtime) and the
-- read-only role (capture_readonly). The roles are created by docker/provision/provision.sql,
-- which must run before the migrations. A missing role fails the migration loudly instead of
-- silently leaving the tables without grants.
-- Order independent: the REVOKE first clears any grant left by the former default privileges.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capture_runtime')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capture_readonly') THEN
    RAISE EXCEPTION 'capture_runtime and capture_readonly must exist: run the provisioning step before the migrations';
  END IF;
END
$$;--> statement-breakpoint

REVOKE ALL ON TABLE "public"."capture_generation_fence", "public"."pending_submissions", "public"."pending_images", "public"."object_key_claims" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."capture_generation_fence", "public"."pending_submissions", "public"."pending_images", "public"."object_key_claims" FROM "capture_runtime";--> statement-breakpoint
REVOKE ALL ON TABLE "public"."capture_generation_fence", "public"."pending_submissions", "public"."pending_images", "public"."object_key_claims" FROM "capture_readonly";--> statement-breakpoint

-- Fence: never deleted, never truncated.
GRANT SELECT, INSERT ON TABLE "public"."capture_generation_fence" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("generation", "last_state", "last_submission_version", "last_manifest_version", "observation_id", "updated_at")
  ON TABLE "public"."capture_generation_fence" TO "capture_runtime";--> statement-breakpoint

-- Pending rows: deleted at restart and at the tombstone. The generation never changes.
GRANT SELECT, INSERT, DELETE ON TABLE "public"."pending_submissions" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("state", "submission_version", "manifest_version", "captured_at", "latitude", "longitude",
              "catalog_version", "suspected_disease_id", "severity", "symptom_ids", "details", "notes",
              "expires_at", "last_activity_at", "quarantined_at", "updated_at")
  ON TABLE "public"."pending_submissions" TO "capture_runtime";--> statement-breakpoint

-- Images: the declaration (content type, size, hash) is never updated.
GRANT SELECT, INSERT, DELETE ON TABLE "public"."pending_images" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("status", "object_key", "validated_at", "updated_at")
  ON TABLE "public"."pending_images" TO "capture_runtime";--> statement-breakpoint

-- Claims: no DELETE for the application role (removal belongs to the cleanup worker, B5).
GRANT SELECT, INSERT ON TABLE "public"."object_key_claims" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("kind", "finalized", "reappeared", "confirmed_absent", "updated_at")
  ON TABLE "public"."object_key_claims" TO "capture_runtime";--> statement-breakpoint

GRANT SELECT ON TABLE "public"."capture_generation_fence", "public"."pending_submissions", "public"."pending_images", "public"."object_key_claims" TO "capture_readonly";--> statement-breakpoint

-- The fixture table keeps the access it had when provisioning granted it by default.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."fixture_healthcheck" TO "capture_runtime";
