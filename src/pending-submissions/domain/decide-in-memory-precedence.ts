/**
 * DESIGN MODEL FOR ISOLATED TESTS ONLY.
 *
 * Pure precedence engine: the first rule that applies decides. The numbers below are the
 * rules of the state design (draft 4), "Precedence of outcomes".
 *
 * Not modelled here: rule 4 (idempotency keys and stored answers) and the restart route.
 */
import type { AuthorizationDecision } from '../../authorization/application/map-authorization-decision';
import { CaptureHttpError } from '../../common/errors/error-body';
import { isCanonicalUuid } from '../../common/identifiers/canonical-uuid';
import { isSafeForeignId } from '../../common/ids/foreign-id';
import type { PhotoLimits } from '../../config/photo-limits';
import {
  type CapturePair,
  type DeclaredImage,
  type InMemoryImageRow,
  type InMemoryModel,
  isLapsed,
} from './in-memory-submission.model';

export type InMemoryCaller =
  { readonly userId: string } | { readonly tokenError: CaptureHttpError };

/** An already computed outcome, plus the pair it was evaluated for. */
export interface InMemoryAuthorization extends CapturePair {
  /** A CaptureHttpError here is the mapping of a thrown evaluator error. */
  readonly decision: AuthorizationDecision | CaptureHttpError;
}

interface Route {
  readonly clientId: string;
  /** Rule 3 failure found by the (not yet existing) HTTP layer. */
  readonly shapeError?: CaptureHttpError;
}

interface ManifestBody extends Route, CapturePair {
  readonly images: readonly DeclaredImage[];
}

export type InMemoryOperation =
  /** PUT without generation. */
  | (ManifestBody & { readonly type: 'create' })
  | (ManifestBody & {
      readonly type: 'replace';
      readonly generation: number;
      readonly expectedSubmissionVersion: number;
    })
  | (Route & {
      readonly type: 'upload';
      readonly clientImageId: string;
      readonly generation: number;
      readonly manifestVersion: number;
      /** Measured from the received bytes. */
      readonly sizeBytes: number;
      readonly sha256: string;
      readonly contentCheck: 'passed' | 'failed';
      readonly objectKey: string;
    })
  | (Route & {
      readonly type: 'finalize';
      readonly generation: number;
      readonly manifestVersion: number;
      readonly submissionVersion: number;
    })
  | (Route & { readonly type: 'read' });

export interface InMemoryRequest {
  readonly caller: InMemoryCaller;
  readonly authorization: InMemoryAuthorization;
  readonly operation: InMemoryOperation;
}

export type InMemoryTransition =
  | {
      readonly type: 'create';
      readonly pair: CapturePair;
      readonly images: readonly DeclaredImage[];
    }
  | {
      readonly type: 'replace';
      readonly images: readonly DeclaredImage[];
      readonly manifestChanged: boolean;
    }
  | {
      readonly type: 'validate_image';
      readonly clientImageId: string;
      readonly objectKey: string;
    }
  /** Changes the state AND answers 422 submission_quarantined. */
  | { readonly type: 'quarantine'; readonly clientImageId: string }
  | { readonly type: 'finalize' }
  | { readonly type: 'return_finalized' }
  | { readonly type: 'read' };

/** Excluded from this slice. Nothing changes. */
export type UndecidedReason = 'replace_while_quarantined';

export type InMemoryVerdict =
  | { readonly kind: 'rejected'; readonly error: CaptureHttpError }
  | { readonly kind: 'allowed'; readonly transition: InMemoryTransition }
  | { readonly kind: 'undecided'; readonly reason: UndecidedReason };

type ErrorCode = ConstructorParameters<typeof CaptureHttpError>[0];
type ErrorDetails = ConstructorParameters<typeof CaptureHttpError>[1];

const reject = (code: ErrorCode, details?: ErrorDetails): InMemoryVerdict => ({
  kind: 'rejected',
  error: new CaptureHttpError(code, details),
});
const rejectWith = (error: CaptureHttpError): InMemoryVerdict => ({
  kind: 'rejected',
  error,
});
const allow = (transition: InMemoryTransition): InMemoryVerdict => ({
  kind: 'allowed',
  transition,
});
const undecided = (reason: UndecidedReason): InMemoryVerdict => ({
  kind: 'undecided',
  reason,
});

const SHA256 = /^[0-9a-f]{64}$/i;
const SHAPE_CODES: readonly string[] = [
  'request_malformed',
  'payload_too_large',
  'unsupported_media_type',
];

/** The DTOs require version 4, which is stricter than the shared canonical check. */
const isClientUuid = (value: unknown): boolean =>
  isCanonicalUuid(value) && value[14] === '4';

const isPositiveInteger = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) > 0;

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

const isDeclaredImage = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  const image = value as DeclaredImage;
  return (
    isClientUuid(image.clientImageId) &&
    typeof image.contentType === 'string' &&
    image.contentType.length > 0 &&
    isPositiveInteger(image.sizeBytes) &&
    typeof image.sha256 === 'string' &&
    SHA256.test(image.sha256)
  );
};

/** Rule 2, first half: only what is needed to ask Identity. Discloses nothing. */
function isMinimallyValid(operation: InMemoryOperation): boolean {
  if (!isObject(operation) || !isClientUuid(operation.clientId)) return false;
  switch (operation.type) {
    case 'create':
      return (
        isSafeForeignId(operation.estateId) &&
        isSafeForeignId(operation.divisionId)
      );
    case 'upload':
      return isClientUuid(operation.clientImageId);
    case 'replace':
    case 'finalize':
    case 'read':
      return true;
    default:
      return false;
  }
}

const samePair = (a: CapturePair, b: CapturePair): boolean =>
  a?.estateId === b.estateId && a?.divisionId === b.divisionId;

/** Rule 2, second half. Nothing from the model is put into these errors. */
function authorizationError(
  authorization: InMemoryAuthorization,
  expected: CapturePair | undefined,
): CaptureHttpError | undefined {
  const unavailable = () => new CaptureHttpError('auth.unavailable');
  const decision: unknown = isObject(authorization)
    ? authorization.decision
    : undefined;
  if (decision instanceof CaptureHttpError) return decision;
  if (!isObject(decision)) return unavailable();

  const result = decision as AuthorizationDecision;
  if (result.outcome === 'deny' || result.outcome === 'unavailable') {
    return result.error instanceof CaptureHttpError
      ? result.error
      : unavailable();
  }
  // "stale" still needs a new evaluation, so it authorizes nothing.
  if (result.outcome !== 'allow') return unavailable();
  // An ALLOW for another pair than the expected one is a mismatch.
  if (expected && !samePair(authorization, expected)) {
    return unavailable();
  }
  return undefined;
}

/** Rule 3. */
function shapeError(
  operation: InMemoryOperation,
): CaptureHttpError | undefined {
  if (operation.shapeError !== undefined) {
    const { shapeError: found } = operation;
    return found instanceof CaptureHttpError && SHAPE_CODES.includes(found.code)
      ? found
      : new CaptureHttpError('request_malformed');
  }
  let valid = true;
  switch (operation.type) {
    case 'create':
    case 'replace': {
      const loose = operation as {
        generation?: unknown;
        expectedSubmissionVersion?: unknown;
      };
      valid =
        isSafeForeignId(operation.estateId) &&
        isSafeForeignId(operation.divisionId) &&
        Array.isArray(operation.images) &&
        Array.from(operation.images).every(isDeclaredImage) &&
        (operation.type === 'create'
          ? loose.generation === undefined &&
            loose.expectedSubmissionVersion === undefined
          : isPositiveInteger(operation.generation) &&
            isPositiveInteger(operation.expectedSubmissionVersion));
      break;
    }
    case 'upload':
      valid =
        isPositiveInteger(operation.generation) &&
        isPositiveInteger(operation.manifestVersion) &&
        isPositiveInteger(operation.sizeBytes) &&
        typeof operation.sha256 === 'string' &&
        SHA256.test(operation.sha256) &&
        (operation.contentCheck === 'passed' ||
          operation.contentCheck === 'failed') &&
        typeof operation.objectKey === 'string' &&
        operation.objectKey.length > 0;
      break;
    case 'finalize':
      valid =
        isPositiveInteger(operation.generation) &&
        isPositiveInteger(operation.manifestVersion) &&
        isPositiveInteger(operation.submissionVersion);
      break;
  }
  return valid ? undefined : new CaptureHttpError('request_malformed');
}

const sameDeclaration = (a: DeclaredImage, b: DeclaredImage): boolean =>
  a.clientImageId === b.clientImageId &&
  a.contentType === b.contentType &&
  a.sizeBytes === b.sizeBytes &&
  a.sha256.toLowerCase() === b.sha256.toLowerCase();

export function manifestChanged(
  rows: readonly InMemoryImageRow[],
  images: readonly DeclaredImage[],
): boolean {
  return (
    rows.length !== images.length ||
    !images.every((image) => rows.some((row) => sameDeclaration(row, image)))
  );
}

/** Rule 12 for a create or replace manifest. */
function manifestRule(
  images: readonly DeclaredImage[],
  limits: PhotoLimits,
): InMemoryVerdict | undefined {
  if (
    images.length < limits.minPerObservation ||
    images.length > limits.maxPerObservation
  ) {
    return reject('photo_count_out_of_range');
  }
  if (
    new Set(images.map((image) => image.clientImageId)).size !== images.length
  ) {
    return reject('validation_failed');
  }
  return undefined;
}

function decideRules(
  request: InMemoryRequest,
  model: InMemoryModel,
  limits: PhotoLimits,
  now: number,
): InMemoryVerdict {
  const { caller, operation, authorization } = request;

  // Rule 1: token.
  if (isObject(caller) && 'tokenError' in caller) {
    return caller.tokenError instanceof CaptureHttpError
      ? rejectWith(caller.tokenError)
      : reject('auth.token_invalid');
  }
  if (!isObject(caller) || !isSafeForeignId(caller.userId)) {
    return reject('auth.token_missing');
  }

  // Rule 2: minimal validity, then current authorization.
  if (!isMinimallyValid(operation)) return reject('request_malformed');
  const { fence, pending } = model;
  // The stored pair if a record exists, otherwise the requested one.
  const requested =
    operation.type === 'create' || operation.type === 'replace'
      ? operation
      : undefined;
  // A second initial create can only have been authorized for its own requested pair
  // while no record existed yet. It gets the bare 409 below, which discloses only that
  // the clientId is taken.
  const lostCreateRace =
    operation.type === 'create' &&
    fence !== undefined &&
    !samePair(fence, operation) &&
    samePair(authorization, operation);
  const denied = authorizationError(
    authorization,
    lostCreateRace ? operation : (fence ?? requested),
  );
  if (denied) return rejectWith(denied);

  // A receipt read applies rules 1, 2 and 5 only.
  if (operation.type === 'read') {
    return fence ? allow({ type: 'read' }) : reject('not_found');
  }

  // Rule 3: request shape.
  const malformed = shapeError(operation);
  if (malformed) return rejectWith(malformed);

  // Rule 5: record. Only an initial create continues without a fence.
  if (!fence) {
    if (operation.type !== 'create') return reject('not_found');
    return (
      manifestRule(operation.images, limits) ??
      allow({
        type: 'create',
        pair: {
          estateId: operation.estateId,
          divisionId: operation.divisionId,
        },
        images: operation.images,
      })
    );
  }
  const { clientId } = operation;
  if (lostCreateRace) {
    return reject('submission_generation_stale', { clientId });
  }
  const state = isLapsed(fence, now) ? 'expired' : fence.state;
  const currentGeneration = fence.generation;

  // Rule 6: finalized.
  if (state === 'finalized') {
    return operation.type === 'finalize'
      ? allow({ type: 'return_finalized' })
      : reject('submission_already_finalized', { clientId });
  }

  // Rule 7: expired. A PUT without generation is never a restart.
  if (state === 'expired') {
    return operation.type === 'create'
      ? reject('submission_generation_stale', {
          clientId,
          currentGeneration,
          state,
          restartAllowed: true,
        })
      : reject('submission_expired', { restartAllowed: true });
  }

  // Rule 8: stale generation; an existing record is never overwritten without one.
  if (
    operation.type === 'create' ||
    operation.generation !== fence.generation
  ) {
    return reject('submission_generation_stale', {
      clientId,
      currentGeneration,
    });
  }

  // Rule 9: stale manifest version.
  if (
    (operation.type === 'upload' || operation.type === 'finalize') &&
    operation.manifestVersion !== fence.manifestVersion
  ) {
    return reject('manifest_changed');
  }

  // Rule 10: stale submission version.
  if (
    (operation.type === 'replace' &&
      operation.expectedSubmissionVersion !== fence.submissionVersion) ||
    (operation.type === 'finalize' &&
      operation.submissionVersion !== fence.submissionVersion)
  ) {
    return reject('submission_version_conflict', {
      currentSubmissionVersion: fence.submissionVersion,
    });
  }

  const rows = pending?.images ?? [];
  const row =
    operation.type === 'upload'
      ? rows.find((r) => r.clientImageId === operation.clientImageId)
      : undefined;

  // Rule 11: quarantine.
  if (
    state === 'quarantined' &&
    (operation.type === 'finalize' || row?.status === 'rejected')
  ) {
    return reject('submission_quarantined');
  }

  // Rule 12: business rules, then the action.
  switch (operation.type) {
    case 'replace': {
      if (
        operation.estateId !== fence.estateId ||
        operation.divisionId !== fence.divisionId
      ) {
        return reject('capture_context_immutable');
      }
      // The quarantine recovery table is out of scope.
      if (state === 'quarantined') {
        return undecided('replace_while_quarantined');
      }
      return (
        manifestRule(operation.images, limits) ??
        allow({
          type: 'replace',
          images: operation.images,
          manifestChanged: manifestChanged(rows, operation.images),
        })
      );
    }
    case 'upload': {
      const { clientImageId, objectKey } = operation;
      if (!row) return reject('not_found');
      if (
        operation.sizeBytes !== row.sizeBytes ||
        operation.sha256.toLowerCase() !== row.sha256.toLowerCase()
      ) {
        return reject('image_hash_mismatch', {
          clientImageId,
        });
      }
      return operation.contentCheck === 'failed'
        ? allow({ type: 'quarantine', clientImageId })
        : allow({ type: 'validate_image', clientImageId, objectKey });
    }
    case 'finalize':
      return rows.length > 0 && rows.every((r) => r.status === 'validated')
        ? allow({ type: 'finalize' })
        : reject('submission_incomplete');
  }
}

/**
 * `now` is epoch ms from the caller's clock. Never throws: hostile input is answered like
 * any other malformed request.
 */
export function decideInMemoryPrecedence(
  request: InMemoryRequest,
  model: InMemoryModel,
  limits: PhotoLimits,
  now: number,
): InMemoryVerdict {
  try {
    return decideRules(request, model, limits, now);
  } catch {
    return reject('request_malformed');
  }
}
