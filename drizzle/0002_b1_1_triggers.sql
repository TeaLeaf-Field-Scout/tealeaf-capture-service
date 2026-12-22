-- Custom SQL migration (B1.1): deferrable foreign keys and trigger rules that Drizzle cannot express.
-- Forward-only. Functions are owned by the migration role, use a fixed search_path and qualified names.
-- Every refusal raises a message that starts with "capture_rule:" so tests can tell the rules apart.

ALTER TABLE "public"."pending_submissions" ALTER CONSTRAINT "pending_submissions_fence_fk" DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "public"."pending_images" ALTER CONSTRAINT "pending_images_pending_fk" DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint

-- Shared transition table for pending_submissions.state and capture_generation_fence.last_state.
-- Permitted changes (every other pair is refused):
--   evidence_pending -> quarantined | expired | finalized
--   quarantined      -> evidence_pending   (extra conditions are checked by the callers)
CREATE FUNCTION "public"."capture_submission_state_change_allowed"(old_state text, new_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT old_state = new_state
      OR (old_state = 'evidence_pending' AND new_state IN ('quarantined', 'expired', 'finalized'))
      OR (old_state = 'quarantined' AND new_state = 'evidence_pending')
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- capture_generation_fence
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_fence_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.generation <> 1 OR NEW.last_state <> 'evidence_pending' OR NEW.observation_id IS NOT NULL THEN
    RAISE EXCEPTION 'capture_rule:fence_initial_row_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_fence_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (NEW.user_id, NEW.resource_type, NEW.client_id) IS DISTINCT FROM (OLD.user_id, OLD.resource_type, OLD.client_id) THEN
    RAISE EXCEPTION 'capture_rule:fence_key_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- observation_id is set once; after that the row never changes again.
  IF OLD.observation_id IS NOT NULL THEN
    RAISE EXCEPTION 'capture_rule:fence_finalized_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.estate_id IS DISTINCT FROM OLD.estate_id OR NEW.division_id IS DISTINCT FROM OLD.division_id THEN
    RAISE EXCEPTION 'capture_rule:fence_scope_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.last_submission_version < OLD.last_submission_version
     OR NEW.last_manifest_version < OLD.last_manifest_version THEN
    RAISE EXCEPTION 'capture_rule:fence_version_decreased' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.generation < OLD.generation THEN
    RAISE EXCEPTION 'capture_rule:fence_generation_lowered' USING ERRCODE = 'check_violation';
  ELSIF NEW.generation > OLD.generation THEN
    IF NEW.generation <> OLD.generation + 1 THEN
      RAISE EXCEPTION 'capture_rule:fence_generation_skipped' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.last_state <> 'evidence_pending' OR NEW.observation_id IS NOT NULL THEN
      RAISE EXCEPTION 'capture_rule:fence_generation_bump_invalid' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NOT public.capture_submission_state_change_allowed(OLD.last_state, NEW.last_state) THEN
      RAISE EXCEPTION 'capture_rule:fence_state_transition_forbidden' USING ERRCODE = 'check_violation';
    END IF;
    -- null -> value only together with the state finalized (the table CHECK states the converse).
    IF NEW.observation_id IS NOT NULL AND NEW.last_state <> 'finalized' THEN
      RAISE EXCEPTION 'capture_rule:fence_observation_requires_finalized' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_fence_forbid_delete"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:fence_delete_forbidden' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_fence_forbid_truncate"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'capture_rule:fence_truncate_forbidden' USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint

CREATE TRIGGER "capture_generation_fence_a_before_insert" BEFORE INSERT ON "public"."capture_generation_fence"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_fence_before_insert"();--> statement-breakpoint
CREATE TRIGGER "capture_generation_fence_b_before_update" BEFORE UPDATE ON "public"."capture_generation_fence"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_fence_before_update"();--> statement-breakpoint
CREATE TRIGGER "capture_generation_fence_c_no_delete" BEFORE DELETE ON "public"."capture_generation_fence"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_fence_forbid_delete"();--> statement-breakpoint
CREATE TRIGGER "capture_generation_fence_d_no_truncate" BEFORE TRUNCATE ON "public"."capture_generation_fence"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."capture_fence_forbid_truncate"();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- pending_submissions
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_pending_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.state <> 'evidence_pending' THEN
    RAISE EXCEPTION 'capture_rule:pending_initial_state_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_pending_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (NEW.user_id, NEW.resource_type, NEW.client_id) IS DISTINCT FROM (OLD.user_id, OLD.resource_type, OLD.client_id) THEN
    RAISE EXCEPTION 'capture_rule:pending_key_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- A new generation is a new row (delete the old one, insert the new one).
  IF NEW.generation <> OLD.generation THEN
    RAISE EXCEPTION 'capture_rule:pending_generation_immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.capture_submission_state_change_allowed(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'capture_rule:pending_state_transition_forbidden' USING ERRCODE = 'check_violation';
  END IF;
  -- quarantined -> evidence_pending only through a replace with a different photo, which changes
  -- the declared photos and therefore raises the manifest version.
  IF OLD.state = 'quarantined' AND NEW.state = 'evidence_pending'
     AND NEW.manifest_version <= OLD.manifest_version THEN
    RAISE EXCEPTION 'capture_rule:pending_quarantine_release_requires_new_manifest' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_pending_manifest_not_below_images"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.pending_images i
    WHERE i.user_id = NEW.user_id AND i.resource_type = NEW.resource_type AND i.client_id = NEW.client_id
      AND i.manifest_version > NEW.manifest_version
  ) THEN
    RAISE EXCEPTION 'capture_rule:image_manifest_version_ahead_of_pending' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint

CREATE TRIGGER "pending_submissions_a_before_insert" BEFORE INSERT ON "public"."pending_submissions"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_pending_before_insert"();--> statement-breakpoint
CREATE TRIGGER "pending_submissions_b_before_update" BEFORE UPDATE ON "public"."pending_submissions"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_pending_before_update"();--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "pending_submissions_manifest_ct" AFTER UPDATE OF "manifest_version" ON "public"."pending_submissions"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.manifest_version < OLD.manifest_version)
EXECUTE FUNCTION "public"."capture_pending_manifest_not_below_images"();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- object_key_claims
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_claim_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.finalized THEN
    RAISE EXCEPTION 'capture_rule:claim_insert_finalized_forbidden' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_claim_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- finalized true never changes.
  IF OLD.finalized THEN
    RAISE EXCEPTION 'capture_rule:claim_finalized_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- Ownership lives only in the claim and never moves.
  IF (NEW.object_key, NEW.user_id, NEW.resource_type, NEW.client_id, NEW.client_image_id, NEW.generation)
     IS DISTINCT FROM
     (OLD.object_key, OLD.user_id, OLD.resource_type, OLD.client_id, OLD.client_image_id, OLD.generation) THEN
    RAISE EXCEPTION 'capture_rule:claim_owner_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- kind: evidence -> deletion only (finalized is false here); a deletion claim never changes kind.
  IF NEW.kind <> OLD.kind AND NOT (OLD.kind = 'evidence' AND NEW.kind = 'deletion') THEN
    RAISE EXCEPTION 'capture_rule:claim_kind_transition_forbidden' USING ERRCODE = 'check_violation';
  END IF;
  -- finalized: false -> true only for an evidence claim that stays evidence.
  IF NEW.finalized AND NOT (OLD.kind = 'evidence' AND NEW.kind = 'evidence') THEN
    RAISE EXCEPTION 'capture_rule:claim_finalize_requires_evidence' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_claim_before_delete"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.finalized THEN
    RAISE EXCEPTION 'capture_rule:claim_finalized_delete_forbidden' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;--> statement-breakpoint

CREATE TRIGGER "object_key_claims_a_before_insert" BEFORE INSERT ON "public"."object_key_claims"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_claim_before_insert"();--> statement-breakpoint
CREATE TRIGGER "object_key_claims_b_before_update" BEFORE UPDATE ON "public"."object_key_claims"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_claim_before_update"();--> statement-breakpoint
CREATE TRIGGER "object_key_claims_c_before_delete" BEFORE DELETE ON "public"."object_key_claims"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_claim_before_delete"();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- pending_images
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION "public"."capture_image_before_insert"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status <> 'declared' THEN
    RAISE EXCEPTION 'capture_rule:image_initial_status_invalid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_image_before_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  claim record;
BEGIN
  IF (NEW.user_id, NEW.resource_type, NEW.client_id, NEW.client_image_id, NEW.generation)
     IS DISTINCT FROM
     (OLD.user_id, OLD.resource_type, OLD.client_id, OLD.client_image_id, OLD.generation) THEN
    RAISE EXCEPTION 'capture_rule:image_identity_immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- The declaration (content type, size, hash) never changes after the image is declared.
  IF NEW.content_type IS DISTINCT FROM OLD.content_type
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256 THEN
    RAISE EXCEPTION 'capture_rule:image_declaration_immutable' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'declared' AND NEW.status = 'validated' THEN
      -- The claim must be an unfinalized evidence claim owned by this very image and generation.
      -- (Hash and size equal the declaration: guaranteed by the immutability rule above.)
      IF NEW.object_key IS NULL THEN
        RAISE EXCEPTION 'capture_rule:image_validate_requires_claim' USING ERRCODE = 'check_violation';
      END IF;
      SELECT c.kind, c.finalized,
             (c.user_id, c.resource_type, c.client_id, c.client_image_id, c.generation)
               = (NEW.user_id, NEW.resource_type, NEW.client_id, NEW.client_image_id, NEW.generation) AS owner_matches
        INTO claim
        FROM public.object_key_claims c
       WHERE c.object_key = NEW.object_key;
      IF NOT FOUND OR claim.kind <> 'evidence' OR claim.finalized OR NOT claim.owner_matches THEN
        RAISE EXCEPTION 'capture_rule:image_validate_claim_invalid' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.status IN ('declared', 'validated') AND NEW.status IN ('rejected', 'deleted') THEN
      IF EXISTS (
        SELECT 1 FROM public.pending_submissions p
        WHERE p.user_id = NEW.user_id AND p.resource_type = NEW.resource_type
          AND p.client_id = NEW.client_id AND p.state = 'finalized'
      ) THEN
        RAISE EXCEPTION 'capture_rule:image_discard_after_finalized' USING ERRCODE = 'check_violation';
      END IF;
      -- The claim must become a deletion claim in the same transaction: checked at commit by
      -- pending_images_discard_claim_ct.
    ELSE
      RAISE EXCEPTION 'capture_rule:image_status_transition_forbidden' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_image_discard_needs_deletion_claim"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.object_key IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.object_key_claims c WHERE c.object_key = NEW.object_key AND c.kind = 'deletion'
  ) THEN
    RAISE EXCEPTION 'capture_rule:image_discard_requires_deletion_claim' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint

CREATE FUNCTION "public"."capture_image_manifest_not_ahead"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  parent_version integer;
BEGIN
  SELECT p.manifest_version INTO parent_version
    FROM public.pending_submissions p
   WHERE p.user_id = NEW.user_id AND p.resource_type = NEW.resource_type AND p.client_id = NEW.client_id;
  IF FOUND AND NEW.manifest_version > parent_version THEN
    RAISE EXCEPTION 'capture_rule:image_manifest_version_ahead_of_pending' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint

CREATE TRIGGER "pending_images_a_before_insert" BEFORE INSERT ON "public"."pending_images"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_image_before_insert"();--> statement-breakpoint
CREATE TRIGGER "pending_images_b_before_update" BEFORE UPDATE ON "public"."pending_images"
FOR EACH ROW EXECUTE FUNCTION "public"."capture_image_before_update"();--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "pending_images_discard_claim_ct" AFTER UPDATE OF "status" ON "public"."pending_images"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.status IN ('rejected', 'deleted') AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION "public"."capture_image_discard_needs_deletion_claim"();--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "pending_images_manifest_ct" AFTER INSERT OR UPDATE OF "manifest_version" ON "public"."pending_images"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION "public"."capture_image_manifest_not_ahead"();
