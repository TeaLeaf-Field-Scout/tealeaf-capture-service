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
 * Here there are no locks: each decision and its transition run synchronously, as one step
 * that no other caller can split.
 *
 * `execute` decides without an idempotency key. `begin` and `complete` are the keyed path:
 * rules 1 to 4 and the reservation, then rules 5 to 12, the change and the stored answer.
 */
import { formatBusinessId } from '../../common/ids/business-id';
import { obsrId } from '../../common/ids/obsr-id';
import { CaptureHttpError } from '../../common/errors/error-body';
import { validateIdempotencyKey } from '../../common/identifiers/idempotency-key';
import {
  DEFAULT_PHOTO_MAX_PER_OBSERVATION,
  DEFAULT_PHOTO_MIN_PER_OBSERVATION,
  type PhotoLimits,
} from '../../config/photo-limits';
import { InMemoryClaimStore } from '../../object-claims/infrastructure/in-memory-claim-store';
import {
  decideInMemoryPrecedence,
  type InMemoryIdempotencyStep,
  type InMemoryRequest,
  type InMemoryTransition,
  type InMemoryVerdict,
} from '../domain/decide-in-memory-precedence';
import {
  identifyInMemoryOperation,
  type InMemoryOperationIdentity,
} from '../domain/in-memory-idempotency';
import {
  type DeclaredImage,
  type InMemoryFence,
  type InMemoryImageRow,
  type InMemoryModel,
  type InMemoryPendingSubmission,
  type InMemoryQuarantineRecord,
  type InMemorySubmissionState,
  isLapsed,
} from '../domain/in-memory-submission.model';
import {
  type InMemoryIdempotencyConfig,
  InMemoryIdempotencyStore,
} from './in-memory-idempotency-store';

const DAY_MS = 24 * 60 * 60 * 1000;
/** PROVISIONAL. */
export const DEFAULT_SUBMISSION_EXPIRY_MS = 7 * DAY_MS;
/** PROVISIONAL. */
export const DEFAULT_QUARANTINE_RECORD_MS = 90 * DAY_MS;

export interface InMemorySubmissionConfig extends InMemoryIdempotencyConfig {
  readonly expiryMs?: number;
  readonly quarantineRecordMs?: number;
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
  | {
      readonly kind: 'failed';
      readonly error: InMemoryObjectKeyNotClaimableError;
    };

/** The right to commit one request. `complete` works once, and only for the owner. */
export interface InMemoryReservation {
  readonly kind: 'reserved';
  readonly ownerEpoch: number;
  readonly complete: () => InMemoryAnswer;
}

const rejected = (
  code: ConstructorParameters<typeof CaptureHttpError>[0],
): InMemoryAnswer => ({ kind: 'rejected', error: new CaptureHttpError(code) });

interface Located {
  readonly userId: unknown;
  readonly clientId: string;
  readonly key: string;
}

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
  private readonly quarantines = new Map<string, InMemoryQuarantineRecord[]>();
  readonly idempotency: InMemoryIdempotencyStore<InMemoryAnswer>;
  private observations = 0;
  private images = 0;

  constructor(
    private readonly config: InMemorySubmissionConfig,
    readonly claims = new InMemoryClaimStore(),
  ) {
    this.idempotency = new InMemoryIdempotencyStore(config);
  }

  /** A read: a lapsed record shows as expired even before `expire` has stored it. */
  model(userId: string, clientId: string): InMemoryModel {
    const key = this.keyOf(userId, clientId);
    return { ...this.view(key), quarantined: this.heldRecords(key) };
  }

  execute(request: InMemoryRequest): InMemoryAnswer {
    const located = this.locate(request);
    return this.settle(located, this.decide(request, located.key));
  }

  /**
   * Rules 1 to 4. Returns a final answer (a refusal or a replay), or the reservation of
   * the key, taking over an abandoned one. A read needs no key and is answered here.
   */
  begin(request: InMemoryRequest): InMemoryAnswer | InMemoryReservation {
    try {
      if (request.operation.type === 'read') return this.execute(request);
    } catch {
      // Not readable: the engine answers below.
    }
    const located = this.locate(request);
    let identity: InMemoryOperationIdentity | undefined;
    let idempotencyKey = '';
    let scope = '';
    const verdict = this.decide(request, located.key, () => {
      const checked = validateIdempotencyKey(request.idempotencyKey);
      identity = identifyInMemoryOperation(request.operation);
      if (!checked.ok || !identity) return { kind: 'invalid' };
      idempotencyKey = checked.key;
      scope = JSON.stringify([located.userId, identity.name, checked.key]);
      return this.idempotency.lookup(scope, identity.fingerprint);
    });
    if (verdict.kind === 'replay') {
      // The stored answer is returned as it was; a finalize replay says 200.
      const stored = this.idempotency.get(scope)!.answer!.body;
      return stored.kind === 'accepted' && identity!.name === 'finalize'
        ? { ...stored, status: 200 }
        : stored;
    }
    if (verdict.kind !== 'reserve') return this.settle(located, verdict);
    const ownerEpoch = this.idempotency.reserve(
      scope,
      idempotencyKey,
      identity!,
    );
    return {
      kind: 'reserved',
      ownerEpoch,
      complete: () => this.complete(request, located, scope, ownerEpoch),
    };
  }

  /** `begin` and, if it reserved the key, `complete` at once. */
  submit(request: InMemoryRequest): InMemoryAnswer {
    const started = this.begin(request);
    return started.kind === 'reserved' ? started.complete() : started;
  }

  private complete(
    request: InMemoryRequest,
    located: Located,
    scope: string,
    ownerEpoch: number,
  ): InMemoryAnswer {
    // A previous owner can neither change anything nor store an answer.
    if (!this.idempotency.owns(scope, ownerEpoch)) {
      return rejected('request_in_progress');
    }
    const verdict = this.decide(request, located.key);
    const answer = this.settle(located, verdict);
    const quarantined =
      verdict.kind === 'allowed' && verdict.transition.type === 'quarantine';
    const fence = this.fences.get(located.key);
    // Only an answer that goes with a state (success or quarantine) is stored.
    if (fence && (answer.kind === 'accepted' || quarantined)) {
      const { generation, submissionVersion, manifestVersion } = fence;
      this.idempotency.complete(scope, ownerEpoch, {
        body: answer,
        resulting: { generation, submissionVersion, manifestVersion },
        succeeded: answer.kind === 'accepted',
      });
    } else {
      this.idempotency.release(scope, ownerEpoch);
    }
    return answer;
  }

  private locate(request: InMemoryRequest): Located {
    // A malformed request has no usable key; the engine rejects it before any lookup matters.
    let userId: unknown;
    let clientId = '';
    try {
      userId = (request.caller as { userId?: string }).userId;
      clientId = request.operation.clientId;
    } catch {
      // Left unusable: the engine answers for the hostile or missing part.
    }
    return { userId, clientId, key: this.keyOf(userId, clientId) };
  }

  private decide(
    request: InMemoryRequest,
    key: string,
    lookup?: InMemoryIdempotencyStep['lookup'],
  ): InMemoryVerdict {
    return decideInMemoryPrecedence(
      request,
      {
        fence: this.fences.get(key),
        pending: this.pending.get(key),
        quarantined: this.heldRecords(key),
      },
      this.config.photoLimits ?? {
        minPerObservation: DEFAULT_PHOTO_MIN_PER_OBSERVATION,
        maxPerObservation: DEFAULT_PHOTO_MAX_PER_OBSERVATION,
      },
      this.config.now(),
      lookup && { lookup },
    );
  }

  private settle(
    { key, clientId }: Located,
    verdict: InMemoryVerdict,
  ): InMemoryAnswer {
    if (verdict.kind === 'rejected') return verdict;
    // `reserve` and `replay` come only from the keyed path, which handles them itself.
    if (verdict.kind !== 'allowed') return rejected('request_malformed');
    return this.apply(key, clientId, verdict.transition);
  }

  private heldRecords(key: string): InMemoryQuarantineRecord[] {
    const retention =
      this.config.quarantineRecordMs ?? DEFAULT_QUARANTINE_RECORD_MS;
    return (this.quarantines.get(key) ?? []).filter(
      (record) => this.config.now() < record.quarantinedAt + retention,
    );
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

  /** Removes idempotency entries only. Returns how many. */
  cleanUpIdempotencyEntries(): number {
    return this.idempotency.clear();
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

    if (transition.type === 'restart') {
      // Works from the fence alone. An unswept old row still has objects to release.
      const { estateId, divisionId, generation } = this.fences.get(key)!;
      this.pending.get(key)?.images.forEach((image) => this.release(image));
      this.commit(key, {
        estateId,
        divisionId,
        state: 'evidence_pending',
        generation: generation + 1,
        submissionVersion: 1,
        manifestVersion: 1,
        expiresAt: this.nextExpiry(),
        observationId: null,
        images: inLockOrder(transition.images.map(declared)),
      });
      return accepted(201);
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
        // While quarantined, only a new manifest recovers and extends the expiry.
        const stays =
          row.state === 'quarantined' && !transition.manifestChanged;
        this.commit(key, {
          ...row,
          state: stays ? 'quarantined' : 'evidence_pending',
          submissionVersion: row.submissionVersion + 1,
          manifestVersion:
            row.manifestVersion + (transition.manifestChanged ? 1 : 0),
          expiresAt: stays ? row.expiresAt : this.nextExpiry(),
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
        this.quarantines.set(key, [
          ...this.heldRecords(key),
          ...row.images
            .filter((i) => i.clientImageId === transition.clientImageId)
            .map(({ clientImageId, sha256 }) =>
              Object.freeze({
                clientImageId,
                sha256,
                quarantinedAt: this.config.now(),
              }),
            ),
        ]);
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
