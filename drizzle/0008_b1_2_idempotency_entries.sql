CREATE TABLE "idempotency_entries" (
	"user_id" text NOT NULL,
	"operation" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"state" text NOT NULL,
	"owner_epoch" integer NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"client_id" text NOT NULL,
	"stored_status" integer,
	"stored_body" jsonb,
	"resulting_generation" integer,
	"resulting_submission_version" integer,
	"resulting_manifest_version" integer,
	"retain_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_entries_pk" PRIMARY KEY("user_id","operation","idempotency_key"),
	CONSTRAINT "idempotency_entries_operation_ck" CHECK ("idempotency_entries"."operation" in ('create', 'replace', 'restart', 'finalize', 'upload')),
	CONSTRAINT "idempotency_entries_key_ck" CHECK ("idempotency_entries"."idempotency_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "idempotency_entries_fingerprint_ck" CHECK ("idempotency_entries"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "idempotency_entries_state_ck" CHECK ("idempotency_entries"."state" in ('reserved', 'completed')),
	CONSTRAINT "idempotency_entries_owner_epoch_ck" CHECK ("idempotency_entries"."owner_epoch" >= 1),
	CONSTRAINT "idempotency_entries_client_id_ck" CHECK ("idempotency_entries"."client_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "idempotency_entries_stored_body_ck" CHECK ("idempotency_entries"."stored_body" is null or (jsonb_typeof("idempotency_entries"."stored_body") = 'object' and pg_column_size("idempotency_entries"."stored_body") <= 65536)),
	CONSTRAINT "idempotency_entries_resulting_ck" CHECK (("idempotency_entries"."resulting_generation" is null or "idempotency_entries"."resulting_generation" >= 1)
        and ("idempotency_entries"."resulting_submission_version" is null or "idempotency_entries"."resulting_submission_version" >= 1)
        and ("idempotency_entries"."resulting_manifest_version" is null or "idempotency_entries"."resulting_manifest_version" >= 1)),
	CONSTRAINT "idempotency_entries_retain_until_ck" CHECK ("idempotency_entries"."retain_until" > "idempotency_entries"."created_at"),
	CONSTRAINT "idempotency_entries_reserved_empty_ck" CHECK ("idempotency_entries"."state" <> 'reserved' or ("idempotency_entries"."stored_status" is null and "idempotency_entries"."stored_body" is null and "idempotency_entries"."resulting_generation" is null and "idempotency_entries"."resulting_submission_version" is null and "idempotency_entries"."resulting_manifest_version" is null)),
	CONSTRAINT "idempotency_entries_completed_stored_ck" CHECK ("idempotency_entries"."state" <> 'completed' or ("idempotency_entries"."stored_status" is not null and "idempotency_entries"."stored_body" is not null))
);
--> statement-breakpoint
CREATE INDEX "idempotency_entries_retain_until_idx" ON "idempotency_entries" USING btree ("retain_until");--> statement-breakpoint
CREATE INDEX "idempotency_entries_lease_until_idx" ON "idempotency_entries" USING btree ("lease_until") WHERE "idempotency_entries"."state" = 'reserved';