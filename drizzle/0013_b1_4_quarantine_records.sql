CREATE TABLE "quarantine_records" (
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"sha256" text NOT NULL,
	"generation" integer NOT NULL,
	"quarantined_at" timestamp with time zone NOT NULL,
	"files_delete_after" timestamp with time zone NOT NULL,
	"record_delete_after" timestamp with time zone NOT NULL,
	CONSTRAINT "quarantine_records_pk" PRIMARY KEY("user_id","client_id","sha256"),
	CONSTRAINT "quarantine_records_client_id_ck" CHECK ("quarantine_records"."client_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "quarantine_records_sha256_ck" CHECK ("quarantine_records"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "quarantine_records_generation_ck" CHECK ("quarantine_records"."generation" >= 1),
	CONSTRAINT "quarantine_records_files_after_ck" CHECK ("quarantine_records"."files_delete_after" > "quarantine_records"."quarantined_at"),
	CONSTRAINT "quarantine_records_record_after_ck" CHECK ("quarantine_records"."record_delete_after" >= "quarantine_records"."files_delete_after")
);
--> statement-breakpoint
DROP INDEX "observations_user_submitted_idx";--> statement-breakpoint
CREATE INDEX "observations_user_submitted_idx" ON "observations" USING btree ("user_id","submitted_at" DESC NULLS FIRST,"id");