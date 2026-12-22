-- Custom SQL migration (B1.3): privileges. The roles were created by provisioning (checked by migration 0003).
-- Runtime: INSERT and SELECT on the three tables; UPDATE only of the revision pointer on observations;
-- no DELETE, no TRUNCATE, no DDL. Readonly: SELECT. Business-id sequences: USAGE for the runtime role.

REVOKE ALL ON TABLE "public"."observations", "public"."observation_revisions", "public"."observation_images" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."observations", "public"."observation_revisions", "public"."observation_images" FROM "capture_runtime";--> statement-breakpoint
REVOKE ALL ON TABLE "public"."observations", "public"."observation_revisions", "public"."observation_images" FROM "capture_readonly";--> statement-breakpoint

GRANT SELECT, INSERT ON TABLE "public"."observations", "public"."observation_revisions", "public"."observation_images" TO "capture_runtime";--> statement-breakpoint
GRANT UPDATE ("current_revision_id", "revision_number") ON TABLE "public"."observations" TO "capture_runtime";--> statement-breakpoint
GRANT SELECT ON TABLE "public"."observations", "public"."observation_revisions", "public"."observation_images" TO "capture_readonly";--> statement-breakpoint

REVOKE ALL ON SEQUENCE "public"."observations_business_id_seq", "public"."observation_revisions_business_id_seq", "public"."observation_images_business_id_seq" FROM PUBLIC;--> statement-breakpoint
GRANT USAGE ON SEQUENCE "public"."observations_business_id_seq", "public"."observation_revisions_business_id_seq", "public"."observation_images_business_id_seq" TO "capture_runtime";--> statement-breakpoint
GRANT SELECT ON SEQUENCE "public"."observations_business_id_seq", "public"."observation_revisions_business_id_seq", "public"."observation_images_business_id_seq" TO "capture_readonly";

