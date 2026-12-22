-- B1.1 correction. capture_generation_fence.expired_at holds the pending row's expiry time (the value of
-- expires_at when it expired), not the time the sweep ran, and is required exactly when last_state = 'expired'.
-- The Drizzle-generated statement was adapted by hand in one way: the new CHECK is added NOT VALID when existing
-- rows would violate it (rows that expired before the column was required, which can never be deleted or
-- rewritten), and fully validated otherwise (a fresh database). The constraint is never validated afterwards:
-- it binds every new and updated row, and leaves the old expired rows alone.
ALTER TABLE "capture_generation_fence" DROP CONSTRAINT "capture_generation_fence_expired_at_ck";--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "public"."capture_generation_fence"
    WHERE ("last_state" = 'expired') <> ("expired_at" IS NOT NULL)
  ) THEN
    ALTER TABLE "public"."capture_generation_fence"
      ADD CONSTRAINT "capture_generation_fence_expired_at_required_ck"
      CHECK (("last_state" = 'expired') = ("expired_at" IS NOT NULL)) NOT VALID;
  ELSE
    ALTER TABLE "public"."capture_generation_fence"
      ADD CONSTRAINT "capture_generation_fence_expired_at_required_ck"
      CHECK (("last_state" = 'expired') = ("expired_at" IS NOT NULL));
  END IF;
END
$$;
