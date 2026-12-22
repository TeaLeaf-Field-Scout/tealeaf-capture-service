-- B1.3. Drizzle-generated, adapted by hand in two ways:
--  1. the fence UNIQUE (target of observations_fence_scope_fk) is moved before the tables that need it;
--  2. the fence -> observations foreign key is added NOT VALID when leftover rows would violate it (finalized-looking
--     fence rows of earlier test runs whose observation_id points at no observation; fence rows can never be
--     deleted or rewritten), and fully validated otherwise. It binds every new and updated row either way.
ALTER TABLE "capture_generation_fence" ADD CONSTRAINT "capture_generation_fence_scope_uq" UNIQUE("user_id","resource_type","client_id","estate_id","division_id");--> statement-breakpoint
CREATE TABLE "observation_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" bigserial NOT NULL,
	"observation_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"client_id" text NOT NULL,
	"client_image_id" text NOT NULL,
	"generation" integer NOT NULL,
	"object_key" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "observation_images_business_id_uq" UNIQUE("business_id"),
	CONSTRAINT "observation_images_image_uq" UNIQUE("observation_id","client_image_id"),
	CONSTRAINT "observation_images_object_key_uq" UNIQUE("object_key"),
	CONSTRAINT "observation_images_client_id_ck" CHECK ("observation_images"."client_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "observation_images_client_image_id_ck" CHECK ("observation_images"."client_image_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "observation_images_generation_ck" CHECK ("observation_images"."generation" >= 1),
	CONSTRAINT "observation_images_size_bytes_ck" CHECK ("observation_images"."size_bytes" > 0),
	CONSTRAINT "observation_images_sha256_ck" CHECK ("observation_images"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "observation_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" bigserial NOT NULL,
	"observation_id" uuid NOT NULL,
	"revision_number" integer NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "observation_revisions_business_id_uq" UNIQUE("business_id"),
	CONSTRAINT "observation_revisions_number_uq" UNIQUE("observation_id","revision_number"),
	CONSTRAINT "observation_revisions_number_ck" CHECK ("observation_revisions"."revision_number" >= 1),
	CONSTRAINT "observation_revisions_snapshot_ck" CHECK (jsonb_typeof("observation_revisions"."snapshot") = 'object' and pg_column_size("observation_revisions"."snapshot") <= 65536)
);
--> statement-breakpoint
CREATE TABLE "observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" bigserial NOT NULL,
	"user_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"client_id" text NOT NULL,
	"estate_id" uuid NOT NULL,
	"division_id" uuid NOT NULL,
	"state" text NOT NULL,
	"current_revision_id" uuid NOT NULL,
	"revision_number" integer NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"captured_at_utc_offset_minutes" smallint NOT NULL,
	"latitude" double precision NOT NULL,
	"longitude" double precision NOT NULL,
	"location_accuracy_meters" numeric NOT NULL,
	"location_source" text NOT NULL,
	"catalog_version" text NOT NULL,
	"suspected_disease_id" text NOT NULL,
	"severity" text NOT NULL,
	"symptom_ids" text[] NOT NULL,
	"details" jsonb,
	"notes" text,
	"submitted_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "observations_business_id_uq" UNIQUE("business_id"),
	CONSTRAINT "observations_submission_uq" UNIQUE("user_id","resource_type","client_id"),
	CONSTRAINT "observations_owner_id_uq" UNIQUE("user_id","resource_type","client_id","id"),
	CONSTRAINT "observations_client_id_ck" CHECK ("observations"."client_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "observations_state_ck" CHECK ("observations"."state" = 'evidence_complete'),
	CONSTRAINT "observations_revision_number_ck" CHECK ("observations"."revision_number" >= 1),
	CONSTRAINT "observations_coordinates_finite_ck" CHECK ("observations"."latitude" not in ('NaN', 'Infinity', '-Infinity') and "observations"."longitude" not in ('NaN', 'Infinity', '-Infinity')),
	CONSTRAINT "observations_latitude_range_ck" CHECK ("observations"."latitude" between -90 and 90),
	CONSTRAINT "observations_longitude_range_ck" CHECK ("observations"."longitude" between -180 and 180),
	CONSTRAINT "observations_accuracy_ck" CHECK ("observations"."location_accuracy_meters" >= 0 and "observations"."location_accuracy_meters" not in ('NaN', 'Infinity')),
	CONSTRAINT "observations_location_source_ck" CHECK ("observations"."location_source" = 'device'),
	CONSTRAINT "observations_utc_offset_ck" CHECK ("observations"."captured_at_utc_offset_minutes" between -840 and 840),
	CONSTRAINT "observations_symptom_ids_ck" CHECK (array_position("observations"."symptom_ids", null) is null),
	CONSTRAINT "observations_details_ck" CHECK ("observations"."details" is null or jsonb_typeof("observations"."details") = 'object'),
	CONSTRAINT "observations_details_size_ck" CHECK ("observations"."details" is null or pg_column_size("observations"."details") <= 65536),
	CONSTRAINT "observations_notes_ck" CHECK ("observations"."notes" is null or char_length("observations"."notes") <= 500)
);
--> statement-breakpoint
ALTER TABLE "observation_images" ADD CONSTRAINT "observation_images_observation_fk" FOREIGN KEY ("user_id","resource_type","client_id","observation_id") REFERENCES "public"."observations"("user_id","resource_type","client_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observation_images" ADD CONSTRAINT "observation_images_claim_fk" FOREIGN KEY ("object_key","user_id","resource_type","client_id","client_image_id","generation") REFERENCES "public"."object_key_claims"("object_key","user_id","resource_type","client_id","client_image_id","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observation_revisions" ADD CONSTRAINT "observation_revisions_observation_fk" FOREIGN KEY ("observation_id") REFERENCES "public"."observations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "observations_fence_scope_fk" FOREIGN KEY ("user_id","resource_type","client_id","estate_id","division_id") REFERENCES "public"."capture_generation_fence"("user_id","resource_type","client_id","estate_id","division_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "observations_current_revision_fk" FOREIGN KEY ("current_revision_id") REFERENCES "public"."observation_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "observations_user_submitted_idx" ON "observations" USING btree ("user_id","submitted_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "observations_scope_idx" ON "observations" USING btree ("estate_id","division_id");--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_details_size_ck" CHECK ("pending_submissions"."details" is null or pg_column_size("pending_submissions"."details") <= 65536);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "public"."capture_generation_fence" f
    WHERE f."observation_id" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "public"."observations" o
        WHERE o."user_id" = f."user_id" AND o."resource_type" = f."resource_type"
          AND o."client_id" = f."client_id" AND o."id" = f."observation_id")
  ) THEN
    ALTER TABLE "public"."capture_generation_fence"
      ADD CONSTRAINT "capture_generation_fence_observation_fk"
      FOREIGN KEY ("user_id","resource_type","client_id","observation_id")
      REFERENCES "public"."observations"("user_id","resource_type","client_id","id") NOT VALID;
  ELSE
    ALTER TABLE "public"."capture_generation_fence"
      ADD CONSTRAINT "capture_generation_fence_observation_fk"
      FOREIGN KEY ("user_id","resource_type","client_id","observation_id")
      REFERENCES "public"."observations"("user_id","resource_type","client_id","id");
  END IF;
END
$$;
