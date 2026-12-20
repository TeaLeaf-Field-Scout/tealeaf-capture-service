/**
 * DESIGN MODEL FOR ISOLATED TESTS ONLY. Nothing is persisted or registered.
 *
 * LOCK ORDER a real database implementation must follow (state design, draft 4,
 * "Fence anchor and lock order"):
 *   1. the generation fence row
 *   2. the pending submission row, if it exists
 *   3. its image rows, in clientImageId order
 *   4. object-key claims, in key order
 * The idempotency entry is changed only by its own compare-and-set and is never waited on
 * while a later lock is wanted. No Identity request runs while any of these is held.
 *
 * Here there are no locks: `execute` is synchronous, so it decides and applies each
 * transition as one step that no other caller can split.
 */
import { formatBusinessId } from '../../common/ids/business-id';
import { obsrId } from '../../common/ids/obsr-id';
import { CaptureHttpError } from '../../common/errors/error-body';
import {
  DEFAULT_PHOTO_MAX_PER_OBSERVATION,
  DEFAULT_PHOTO_MIN_PER_OBSERVATION,
  type PhotoLimits,
} from '../../config/photo-limits';
import { InMemoryClaimStore } from '../../object-claims/infrastructure/in-memory-claim-store';
import {
  decideInMemoryPrecedence,
  type InMemoryRequest,
  type InMemoryTransition,
  type UndecidedReason,
} from '../domain/decide-in-memory-precedence';
import {
  type DeclaredImage,
  type InMemoryFence,
  type InMemoryImageRow,
  type InMemoryModel,
  type InMemoryPendingSubmission,
  type InMemorySubmissionState,
  isLapsed,
} from '../domain/in-memory-submission.model';

const DAY_MS = 24 * 60 * 60 * 1000;
/** PROVISIONAL. */
export const DEFAULT_SUBMISSION_EXPIRY_MS = 7 * DAY_MS;

export interface InMemorySubmissionConfig {
  /** Epoch ms. */
  readonly now: () => number;
  readonly expiryMs?: number;
  readonly photoLimits?: PhotoLimits;
}

export interface InMemoryReceipt {
  readonly clientId: string;
  readonly state: InMemorySubmissionState;
  readonly generation: number;
  readonly submissionVersion: number;
  readonly manifestVersion: number;
  readonly estateId: string;
  readonly divisionId: string;
  readonly images: readonly {
    readonly clientImageId: string;
    readonly status: InMemoryImageRow['status'];
    readonly imageId: string | null;
  }[];
  readonly expiresAt: string;
  readonly restartAllowed: boolean;
  readonly observationId: string | null;
  readonly revisionId: string | null;
}

/**
 * Not a client error and not a registry code: it maps to internal_error 500. Nothing
 * changes, and the caller retries with a fresh object key.
 */
export class InMemoryObjectKeyNotClaimableError extends Error {
  override name = 'InMemoryObjectKeyNotClaimableError';
}

export type InMemoryAnswer =
  | {
      readonly kind: 'accepted';
      readonly status: 200 | 201;
      readonly receipt: InMemoryReceipt;
    }
  | { readonly kind: 'rejected'; readonly error: CaptureHttpError }
  | { readonly kind: 'undecided'; readonly reason: UndecidedReason }
  | {
      readonly kind: 'failed';
      readonly error: InMemoryObjectKeyNotClaimableError;
    };

const declared = (image: DeclaredImage): InMemoryImageRow => ({
  clientImageId: image.clientImageId,
  contentType: image.contentType,
  sizeBytes: image.sizeBytes,
  sha256: image.sha256.toLowerCase(),
  status: 'declared',
  imageId: null,
});

/** Image rows are kept in clientImageId order, the order they would be locked in. */
const inLockOrder = (rows: InMemoryImageRow[]): InMemoryImageRow[] =>
  rows.sort((a, b) => a.clientImageId.localeCompare(b.clientImageId));

export class InMemorySubmissionStore {
  private readonly fences = new Map<string, InMemoryFence>();
  private readonly pending = new Map<string, InMemoryPendingSubmission>();
  /** Stand-in for idempotency entries, only so that their cleanup can be modelled. */
  private readonly idempotencyEntries = new Set<string>();
  private observations = 0;
  private images = 0;

  constructor(
    private readonly config: InMemorySubmissionConfig,
    readonly claims = new InMemoryClaimStore(),
  ) {}

  /** A read: a lapsed record shows as expired even before `expire` has stored it. */
  model(userId: string, clientId: string): InMemoryModel {
    return this.view(this.keyOf(userId, clientId));
  }

  execute(request: InMemoryRequest): InMemoryAnswer {
    // A malformed request has no usable key; the engine rejects it before any lookup matters.
    let userId: unknown;
    let clientId = '';
    try {
      userId = (request.caller as { userId?: string }).userId;
      clientId = request.operation.clientId;
    } catch {
      // Left unusable: the engine answers for the hostile or missing part.
    }
    const key = this.keyOf(userId, clientId);
    const verdict = decideInMemoryPrecedence(
      request,
      { fence: this.fences.get(key), pending: this.pending.get(key) },
      this.config.photoLimits ?? {
        minPerObservation: DEFAULT_PHOTO_MIN_PER_OBSERVATION,
        maxPerObservation: DEFAULT_PHOTO_MAX_PER_OBSERVATION,
      },
      this.config.now(),
    );
    if (verdict.kind !== 'allowed') return verdict;
    return this.apply(key, clientId, verdict.transition);
  }

  /**
   * The sweep: stores the expiry of a record that is already treated as expired. Returns
   * false when there was nothing to store.
   */
  expire(userId: string, clientId: string): boolean {
    const key = this.keyOf(userId, clientId);
    const row = this.pending.get(key);
    if (!row || !isLapsed(row, this.config.now())) return false;
    row.images.forEach((image) => this.release(image));
    this.commit(key, {
      ...row,
      state: 'expired',
      images: row.images.map((image) => ({
        ...image,
        status: 'deleted',
        objectKey: undefined,
      })),
    });
    return true;
  }

  /** Removes only the expired row. The fence stays. */
  deleteTombstone(userId: string, clientId: string): boolean {
    const key = this.keyOf(userId, clientId);
    return (
      this.pending.get(key)?.state === 'expired' && this.pending.delete(key)
    );
  }

  rememberIdempotencyKey(idempotencyKey: string): void {
    this.idempotencyEntries.add(idempotencyKey);
  }

  /** Removes idempotency entries only. Returns how many. */
  cleanUpIdempotencyEntries(): number {
    const count = this.idempotencyEntries.size;
    this.idempotencyEntries.clear();
    return count;
  }

  private keyOf(userId: unknown, clientId: unknown): string {
    // Only strings make a real key; the engine rejects anything else.
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return JSON.stringify([text(userId), 'pending_submission', text(clientId)]);
  }

  private apply(
    key: string,
    clientId: string,
    transition: InMemoryTransition,
  ): InMemoryAnswer {
    const accepted = (status: 200 | 201): InMemoryAnswer => ({
      kind: 'accepted',
      status,
      receipt: this.receipt(key, clientId),
    });

    if (transition.type === 'create') {
      // Insert-if-absent: the engine allows this only when there is no fence.
      this.commit(key, {
        ...transition.pair,
        state: 'evidence_pending',
        generation: 1,
        submissionVersion: 1,
        manifestVersion: 1,
        expiresAt: this.nextExpiry(),
        observationId: null,
        images: inLockOrder(transition.images.map(declared)),
      });
      return accepted(201);
    }
    if (transition.type === 'read' || transition.type === 'return_finalized') {
      return accepted(200);
    }

    // Every other transition needs a live pending row.
    const row = this.pending.get(key)!;
    switch (transition.type) {
      case 'replace': {
        const images = transition.images.map((image) => {
          const kept = row.images.find(
            (old) =>
              old.clientImageId === image.clientImageId &&
              old.contentType === image.contentType &&
              old.sizeBytes === image.sizeBytes &&
              old.sha256 === image.sha256.toLowerCase(),
          );
          return kept ?? declared(image);
        });
        row.images
          .filter((old) => !images.includes(old))
          .forEach((old) => this.release(old));
        this.commit(key, {
          ...row,
          submissionVersion: row.submissionVersion + 1,
          manifestVersion:
            row.manifestVersion + (transition.manifestChanged ? 1 : 0),
          expiresAt: this.nextExpiry(),
          images: inLockOrder(images),
        });
        return accepted(200);
      }
      case 'validate_image': {
        const { clientImageId, objectKey } = transition;
        const owner = { submissionId: clientId, imageId: clientImageId };
        if (this.claims.claimForEvidence(objectKey, owner) !== 'claimed') {
          return {
            kind: 'failed',
            error: new InMemoryObjectKeyNotClaimableError(),
          };
        }
        this.claims.attachEvidence(objectKey);
        this.commit(key, {
          ...row,
          expiresAt: this.nextExpiry(),
          images: row.images.map((image) => {
            if (image.clientImageId !== clientImageId) return image;
            this.release(image);
            return { ...image, status: 'validated', objectKey };
          }),
        });
        return accepted(200);
      }
      case 'quarantine':
        // Not accepted activity, so the expiry is not extended.
        this.commit(key, {
          ...row,
          state: 'quarantined',
          images: row.images.map((image) =>
            image.clientImageId === transition.clientImageId
              ? { ...image, status: 'rejected' }
              : image,
          ),
        });
        return {
          kind: 'rejected',
          error: new CaptureHttpError('submission_quarantined'),
        };
      case 'finalize': {
        this.observations += 1;
        const images = row.images.map((image) => {
          this.claims.finalizeEvidence(image.objectKey!);
          this.images += 1;
          return { ...image, imageId: formatBusinessId('IMG', this.images) };
        });
        this.commit(key, {
          ...row,
          state: 'finalized',
          observationId: formatBusinessId('OBS', this.observations),
          images,
        });
        return accepted(201);
      }
    }
  }

  private nextExpiry(): number {
    return (
      this.config.now() + (this.config.expiryMs ?? DEFAULT_SUBMISSION_EXPIRY_MS)
    );
  }

  /** Turns the object's claim into a deletion claim; finalized evidence is refused. */
  private release(image: InMemoryImageRow): void {
    if (image.objectKey) this.claims.invalidateEvidence(image.objectKey);
  }

  /** The row and its fence are written together. */
  private commit(key: string, row: InMemoryPendingSubmission): void {
    const { images, ...fence } = row;
    this.fences.set(key, Object.freeze(fence));
    this.pending.set(
      key,
      Object.freeze({
        ...fence,
        images: Object.freeze(images.map((image) => Object.freeze(image))),
      }),
    );
  }

  private view(key: string): InMemoryModel {
    const fence = this.fences.get(key);
    const pending = this.pending.get(key);
    if (!fence || !isLapsed(fence, this.config.now())) {
      return { fence, pending };
    }
    return {
      fence: { ...fence, state: 'expired' },
      pending: pending && {
        ...pending,
        state: 'expired',
        images: pending.images.map((image) => ({
          ...image,
          status: 'deleted',
        })),
      },
    };
  }

  private receipt(key: string, clientId: string): InMemoryReceipt {
    const view = this.view(key);
    const fence = view.fence!;
    const images = view.pending?.images ?? [];
    return {
      clientId,
      state: fence.state,
      generation: fence.generation,
      submissionVersion: fence.submissionVersion,
      manifestVersion: fence.manifestVersion,
      estateId: fence.estateId,
      divisionId: fence.divisionId,
      images: images.map(({ clientImageId, status, imageId }) => ({
        clientImageId,
        status,
        imageId,
      })),
      expiresAt: new Date(fence.expiresAt).toISOString(),
      restartAllowed: fence.state === 'expired',
      observationId: fence.observationId,
      revisionId: fence.observationId ? obsrId(fence.observationId, 1) : null,
    };
  }
}
