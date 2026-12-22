ALTER TABLE "capture_generation_fence" ADD COLUMN "expired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD COLUMN "captured_at_utc_offset_minutes" smallint NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD COLUMN "location_accuracy_meters" numeric NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD COLUMN "location_source" text NOT NULL;--> statement-breakpoint
ALTER TABLE "capture_generation_fence" ADD CONSTRAINT "capture_generation_fence_expired_at_ck" CHECK ("capture_generation_fence"."last_state" = 'expired' or "capture_generation_fence"."expired_at" is null);--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_latitude_range_ck" CHECK ("pending_submissions"."latitude" between -90 and 90);--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_longitude_range_ck" CHECK ("pending_submissions"."longitude" between -180 and 180);--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_accuracy_ck" CHECK ("pending_submissions"."location_accuracy_meters" >= 0 and "pending_submissions"."location_accuracy_meters" not in ('NaN', 'Infinity'));--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_location_source_ck" CHECK ("pending_submissions"."location_source" = 'device');--> statement-breakpoint
ALTER TABLE "pending_submissions" ADD CONSTRAINT "pending_submissions_utc_offset_ck" CHECK ("pending_submissions"."captured_at_utc_offset_minutes" between -840 and 840);