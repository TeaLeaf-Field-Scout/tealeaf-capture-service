-- Custom SQL migration (B1.3): observations, observation_revisions, observation_images rules.
-- Same style as B1.1/B1.2: functions owned by the migration role, fixed search_path, "capture_rule:" messages.
-- No revision-creating code exists in B1 (revisions are P1): this only keeps the door safe and open.

-- The observation and its first revision are inserted in one transaction (each references the other).
ALTER TABLE "public"."observations" ALTER CONSTRAINT "observations_current_revision_fk" DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- observations
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_obs_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- An observation is born at its first revision.
  IF NEW.revision_number <> 1 THEN
    RAISE EXCEPTION 'capture_rule:observation_initial_revision_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_obs_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- Only the revision pointer may move: every other column is immutable.
  IF (to_jsonb(NEW) - 'current_revision_id' - 'revision_number')
     IS DISTINCT FROM
     (to_jsonb(OLD) - 'current_revision_id' - 'revision_number') THEN
    RAISE EXCEPTION 'capture_rule:observation_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- The pointer and the number move together, forward by exactly one.
  IF NEW.current_revision_id IS NOT DISTINCT FROM OLD.current_revision_id
     OR NEW.revision_number IS DISTINCT FROM OLD.revision_number + 1 THEN
    RAISE EXCEPTION 'capture_rule:observation_revision_step_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_obs_forbid_delete"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:observation_delete_forbidden' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_obs_forbid_truncate"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:observation_truncate_forbidden' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

-- Deferred to commit: the pointed revision belongs to this observation and carries its revision_number.
-- Together with the one-step rule this means a pointer only moves in a transaction that also inserted the
-- matching new revision. (An unreferenced revision inserted earlier could still be pointed at: it is the
-- next number by construction, so the door stays open for P1 without a loophole in the numbering.)
CREATE FUNCTION "public"."capture_obs_pointer_consistent"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "public"."observations" o
    JOIN "public"."observation_revisions" r ON r.id = o.current_revision_id
    WHERE o.id = NEW.id
      AND r.observation_id = o.id
      AND r.revision_number = o.revision_number
  ) THEN
    RAISE EXCEPTION 'capture_rule:observation_pointer_inconsistent' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint

CREATE TRIGGER "observations_a_before_insert" BEFORE INSERT ON "public"."observations"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obs_before_insert"();--> statement-breakpoint
CREATE TRIGGER "observations_b_before_update" BEFORE UPDATE ON "public"."observations"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obs_before_update"();--> statement-breakpoint
CREATE TRIGGER "observations_c_no_delete" BEFORE DELETE ON "public"."observations"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obs_forbid_delete"();--> statement-breakpoint
CREATE TRIGGER "observations_d_no_truncate" BEFORE TRUNCATE ON "public"."observations"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_obs_forbid_truncate"();--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "observations_pointer_ct" AFTER INSERT OR UPDATE OF "current_revision_id", "revision_number"
ON "public"."observations"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obs_pointer_consistent"();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- observation_revisions: append-only
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_obsrev_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  highest integer;
BEGIN
  -- Revision numbers are consecutive: 1, 2, 3, ... (the unique constraint settles a race between two inserts).
  SELECT COALESCE(MAX(revision_number), 0) INTO highest
  FROM "public"."observation_revisions" WHERE observation_id = NEW.observation_id;
  IF NEW.revision_number <> highest + 1 THEN
    RAISE EXCEPTION 'capture_rule:revision_number_not_consecutive' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_obsrev_forbid_change"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:revision_append_only' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE TRIGGER "observation_revisions_a_before_insert" BEFORE INSERT ON "public"."observation_revisions"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsrev_before_insert"();--> statement-breakpoint
CREATE TRIGGER "observation_revisions_b_no_update" BEFORE UPDATE ON "public"."observation_revisions"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsrev_forbid_change"();--> statement-breakpoint
CREATE TRIGGER "observation_revisions_c_no_delete" BEFORE DELETE ON "public"."observation_revisions"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsrev_forbid_change"();--> statement-breakpoint
CREATE TRIGGER "observation_revisions_d_no_truncate" BEFORE TRUNCATE ON "public"."observation_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_obsrev_forbid_change"();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- observation_images: immutable; the claim must be a finalized evidence claim
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_obsimg_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  claim_kind text;
  claim_finalized boolean;
BEGIN
  SELECT kind, finalized INTO claim_kind, claim_finalized
  FROM "public"."object_key_claims" WHERE object_key = NEW.object_key;
  -- No claim row: the composite foreign key refuses the insert.
  IF FOUND AND NOT (claim_kind = 'evidence' AND claim_finalized) THEN
    RAISE EXCEPTION 'capture_rule:observation_image_claim_not_finalized_evidence' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_obsimg_forbid_change"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:observation_image_immutable' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE TRIGGER "observation_images_a_before_insert" BEFORE INSERT ON "public"."observation_images"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsimg_before_insert"();--> statement-breakpoint
CREATE TRIGGER "observation_images_b_no_update" BEFORE UPDATE ON "public"."observation_images"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsimg_forbid_change"();--> statement-breakpoint
CREATE TRIGGER "observation_images_c_no_delete" BEFORE DELETE ON "public"."observation_images"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_obsimg_forbid_change"();--> statement-breakpoint
CREATE TRIGGER "observation_images_d_no_truncate" BEFORE TRUNCATE ON "public"."observation_images"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_obsimg_forbid_change"();
