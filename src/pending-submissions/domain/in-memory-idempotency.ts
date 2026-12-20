/**
 * DESIGN MODEL FOR ISOLATED TESTS ONLY. Nothing is persisted, registered or approved.
 *
 * What an in-memory idempotency entry holds, and which parts of a request identify it.
 */
import { computeRequestFingerprint } from '../../common/identifiers/request-fingerprint';
import type { InMemoryOperation } from './decide-in-memory-precedence';

/** The versions a stored answer was produced for. */
export interface InMemoryVersions {
  readonly generation: number;
  readonly submissionVersion: number;
  readonly manifestVersion: number;
}

/** What rule 4 found for the key of this request. */
export type InMemoryKeyLookup =
  /** The key, or what it must be sent with, is unusable. */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'live_reservation' }
  | { readonly kind: 'fingerprint_differs' }
  /** No entry, or an abandoned one with the same fingerprint. */
  | { readonly kind: 'none' }
  | {
      readonly kind: 'stored_answer';
      readonly resulting: InMemoryVersions;
      readonly succeeded: boolean;
    };

export interface InMemoryOperationIdentity {
  /** The route. A key is scoped to the user, this name and the key itself. */
  readonly name: 'put_submission' | 'put_image' | 'finalize' | 'restart';
  readonly fingerprint: string;
}

const SUBMISSION = '/pending-submissions/:clientId';

/**
 * Returns undefined for a read, and for an upload without its declared headers. Server
 * side values (object key, content check, measured bytes) are never part of the
 * fingerprint, so a retry after a hash mismatch keeps it.
 */
export function identifyInMemoryOperation(
  operation: InMemoryOperation,
): InMemoryOperationIdentity | undefined {
  const identity = (
    name: InMemoryOperationIdentity['name'],
    method: string,
    routeTemplate: string,
    body: unknown,
    pathParams: Record<string, string> = { clientId: operation.clientId },
    headers: { generation?: number; manifestVersion?: number } = {},
  ): InMemoryOperationIdentity => ({
    name,
    fingerprint: computeRequestFingerprint({
      method,
      routeTemplate,
      pathParams,
      body,
      ...headers,
    }),
  });

  switch (operation.type) {
    case 'create':
    case 'replace':
    case 'restart': {
      const { estateId, divisionId, images, metadata } = operation;
      const body = { estateId, divisionId, images, metadata };
      if (operation.type === 'restart') {
        const { expectedExpiredGeneration } = operation;
        return identity('restart', 'POST', `${SUBMISSION}/restart`, {
          ...body,
          expectedExpiredGeneration,
        });
      }
      return identity('put_submission', 'PUT', SUBMISSION, {
        ...body,
        ...(operation.type === 'replace' && {
          generation: operation.generation,
          expectedSubmissionVersion: operation.expectedSubmissionVersion,
        }),
      });
    }
    case 'upload': {
      const { declared, generation, manifestVersion } = operation;
      if (typeof declared !== 'object' || declared === null) return undefined;
      const { contentType, sizeBytes, sha256 } = declared;
      return identity(
        'put_image',
        'PUT',
        `${SUBMISSION}/images/:clientImageId`,
        { contentType, sizeBytes, sha256 },
        {
          clientId: operation.clientId,
          clientImageId: operation.clientImageId,
        },
        { generation, manifestVersion },
      );
    }
    case 'finalize': {
      const { generation, manifestVersion, submissionVersion } = operation;
      return identity('finalize', 'POST', `${SUBMISSION}/finalize`, {
        generation,
        manifestVersion,
        submissionVersion,
      });
    }
    default:
      return undefined;
  }
}
