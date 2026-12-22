import {
  type KeyObject,
  createSign,
  generateKeyPairSync,
} from 'node:crypto';
import {
  type AuthorizationEvaluator,
  type EvaluatorRequest,
  EvaluatorTransportError,
} from '../../../src/authorization/domain/evaluator.types';
import { InMemoryKeyResolver } from '../../../src/common/auth/key-provider';
import type {
  StoredPair,
  StoredPairResolver,
} from '../../../src/capture-api/capture-api.tokens';

/**
 * SYNTHETIC IDENTITY, FOR DEVELOPMENT AND TESTS ONLY. It lives under test/, which tsconfig.build.json excludes, and
 * CaptureApiModule has no default ports, so production wiring can neither import nor fall back to it (a spec checks
 * both). It fails closed: whatever is not explicitly granted is denied, and there is no "allow everything" mode.
 */

const KID = 'synthetic-key-1';
export const SYNTHETIC_ISSUER = 'synthetic-issuer';
export const SYNTHETIC_AUDIENCE = 'synthetic-audience';

export interface SyntheticKeys {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyResolver: InMemoryKeyResolver;
}

/** Test keys only: generated in memory, never written anywhere. */
export function syntheticKeys(): SyntheticKeys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, publicKey, keyResolver: new InMemoryKeyResolver({ [KID]: publicKey }) };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function mintToken(
  keys: Pick<SyntheticKeys, 'privateKey'>,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: SYNTHETIC_ISSUER,
    aud: SYNTHETIC_AUDIENCE,
    sub: 'synthetic-user-1',
    exp: now + 600,
    iat: now - 5,
    ...claims, // no device claim by default: the verifier works without it (test 66)
  };
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: KID, ...header })}.${b64(body)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(keys.privateKey).toString('base64url')}`;
}

export type SyntheticBehaviour =
  | { kind: 'decide' }
  | { kind: 'hang' } // never settles, ignores the abort signal
  | { kind: 'transport_error' }
  | { kind: 'raw'; answer: (request: EvaluatorRequest) => unknown }
  | { kind: 'throw'; error: Error };

/** A table of grants (subject, permission, estate, division) and a switchable behaviour. */
export class SyntheticIdentityEvaluator implements AuthorizationEvaluator {
  private readonly grants = new Set<string>();
  private readonly permissions = new Set<string>();
  readonly requests: EvaluatorRequest[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  behaviour: SyntheticBehaviour = { kind: 'decide' };
  /** evaluatedAt offset in ms (negative: older). */
  evaluatedAtOffsetMs = 0;
  authorizationVersion: string | number = 1;

  /** Removes a grant (permission or scope removed after the fact). */
  revoke(subject: string, permission: string, pair: StoredPair): this {
    this.grants.delete(`${subject}|${permission}|${pair.estateId}|${pair.divisionId}`);
    return this;
  }

  grant(subject: string, permission: string, pair: StoredPair): this {
    this.grants.add(`${subject}|${permission}|${pair.estateId}|${pair.divisionId}`);
    this.permissions.add(`${subject}|${permission}`);
    return this;
  }

  get callCount(): number {
    return this.requests.length;
  }

  async evaluate(request: EvaluatorRequest, signal?: AbortSignal): Promise<unknown> {
    this.requests.push({ ...request });
    this.signals.push(signal);
    const behaviour = this.behaviour;
    switch (behaviour.kind) {
      case 'hang':
        return new Promise(() => undefined);
      case 'transport_error':
        throw new EvaluatorTransportError('synthetic transport failure');
      case 'throw':
        throw behaviour.error;
      case 'raw':
        return behaviour.answer(request);
      default:
        return this.decide(request);
    }
  }

  private decide(request: EvaluatorRequest) {
    const allowed = this.grants.has(
      `${request.subject}|${request.permission}|${request.estateId}|${request.divisionId}`,
    );
    const hasRole = this.permissions.has(`${request.subject}|${request.permission}`);
    const now = Date.now();
    return {
      subject: request.subject,
      scopes: allowed ? [{ estateId: request.estateId, divisionId: request.divisionId }] : [],
      permission: request.permission,
      decision: allowed ? 'ALLOW' : 'DENY',
      ...(allowed ? {} : { denyReason: hasRole ? 'scope' : 'role' }),
      authorizationVersion: this.authorizationVersion,
      evaluatedAt: new Date(now + this.evaluatedAtOffsetMs).toISOString(),
      correlationId: request.correlationId,
      sessionExpiresAt: new Date(now + 3_600_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(),
    };
  }
}

/** Stored pairs by (user, clientId). A user only ever sees their own records. */
export class SyntheticStoredPairs implements StoredPairResolver {
  private readonly records = new Map<string, StoredPair>();
  readonly lookups: Array<{ userId: string; clientId: string }> = [];

  add(userId: string, clientId: string, pair: StoredPair): this {
    this.records.set(`${userId}|${clientId}`, pair);
    return this;
  }

  async resolve(query: { userId: string; clientId: string }): Promise<StoredPair | null> {
    this.lookups.push({ ...query });
    return this.records.get(`${query.userId}|${query.clientId}`) ?? null;
  }
}

export const SYNTHETIC_PAIR: StoredPair = { estateId: 'EST-000001', divisionId: 'DIV-000001' };
export const OTHER_PAIR: StoredPair = { estateId: 'EST-000002', divisionId: 'DIV-000002' };

/** A well-formed ALLOW answer for a request, with a chosen age and authorization version. */
export function allowAnswer(
  request: EvaluatorRequest,
  options: { evaluatedAtOffsetMs?: number; authorizationVersion?: string | number } = {},
) {
  const now = Date.now();
  return {
    subject: request.subject,
    scopes: [{ estateId: request.estateId, divisionId: request.divisionId }],
    permission: request.permission,
    decision: 'ALLOW',
    authorizationVersion: options.authorizationVersion ?? 1,
    evaluatedAt: new Date(now + (options.evaluatedAtOffsetMs ?? 0)).toISOString(),
    correlationId: request.correlationId,
    sessionExpiresAt: new Date(now + 3_600_000).toISOString(),
    validUntil: new Date(now + 600_000).toISOString(),
  };
}
