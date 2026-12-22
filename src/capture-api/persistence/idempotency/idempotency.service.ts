import { CaptureHttpError } from '../../../common/errors/error-body';
import type { CaptureStoreConfig } from '../store.config';
import type { EntryKey, IdempotencyRepository, ResultingVersions } from './idempotency.repository';
import type { IdempotencyOperation } from './operations';

/** The caller's claim on one entry: the key, the fingerprint it was reserved with and the owner epoch. */
export interface Ownership extends EntryKey {
  clientId: string;
  fingerprint: string;
  epoch: number;
}

export interface StoredAnswerView {
  status: number;
  body: Record<string, unknown>;
  resulting: ResultingVersions;
}

export type IdempotencyDecision =
  /** No usable entry: the caller owns the key and runs the operation (inside IdempotentUnitOfWork). */
  | { kind: 'proceed'; ownership: Ownership; takenOver: boolean }
  /** A completed entry with the same fingerprint: a replay CANDIDATE. See storedAnswerStillCurrent. */
  | { kind: 'replay'; answer: StoredAnswerView };

export interface BeginInput {
  userId: string;
  operation: IdempotencyOperation;
  idempotencyKey: string;
  clientId: string;
  fingerprint: string;
}

export const leaseMsFor = (operation: IdempotencyOperation, config: Pick<CaptureStoreConfig, 'leaseMs'>): number =>
  operation === 'upload' ? config.leaseMs.upload : config.leaseMs.json;

/**
 * Pipeline step 7: reserve or replay. It runs AFTER authentication and current authorization (steps 4 and 5), so a
 * replay never bypasses authorization and a denied caller never reaches a stored answer; and BEFORE the
 * initial-create-only rule and every record rule. It changes nothing for a different fingerprint.
 *
 * Failures: 422 idempotency_key_reused (never returns the stored answer), 409 request_in_progress.
 */
export class IdempotencyService {
  constructor(
    private readonly repo: IdempotencyRepository,
    private readonly config: Pick<CaptureStoreConfig, 'leaseMs'>,
  ) {}

  async begin(input: BeginInput): Promise<IdempotencyDecision> {
    const key: EntryKey = { userId: input.userId, operation: input.operation, idempotencyKey: input.idempotencyKey };
    const leaseMs = leaseMsFor(input.operation, this.config);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (await this.repo.reserve({ ...key, clientId: input.clientId, fingerprint: input.fingerprint, leaseMs })) {
        return { kind: 'proceed', ownership: { ...key, clientId: input.clientId, fingerprint: input.fingerprint, epoch: 1 }, takenOver: false };
      }
      const entry = await this.repo.find(key);
      if (!entry) continue; // pruned between the two statements: reserve again
      if (entry.fingerprint !== input.fingerprint) throw new CaptureHttpError('idempotency_key_reused');
      if (entry.state === 'completed') return { kind: 'replay', answer: toView(entry) };
      if (entry.leaseLive) throw new CaptureHttpError('request_in_progress');
      const epoch = await this.repo.takeover(key, entry.ownerEpoch, leaseMs);
      if (epoch === null) return this.afterLoss(key, input.fingerprint); // somebody else won, or completed meanwhile
      return { kind: 'proceed', ownership: { ...key, clientId: input.clientId, fingerprint: input.fingerprint, epoch }, takenOver: true };
    }
    throw new CaptureHttpError('request_in_progress');
  }

  /**
   * After a lost lock 0, a lost completion or a lost takeover: the stored answer if the entry completed with this
   * fingerprint, otherwise 409 request_in_progress (by precedence; never a stored answer for another fingerprint).
   */
  async afterLoss(key: EntryKey, fingerprint: string): Promise<IdempotencyDecision & { kind: 'replay' }> {
    const entry = await this.repo.find(key);
    if (entry?.state === 'completed' && entry.fingerprint === fingerprint) return { kind: 'replay', answer: toView(entry) };
    throw new CaptureHttpError('request_in_progress');
  }
}

function toView(entry: NonNullable<Awaited<ReturnType<IdempotencyRepository['find']>>>): StoredAnswerView {
  if (entry.storedStatus === null || entry.storedBody === null) throw new Error('completed idempotency entry without an answer');
  return { status: entry.storedStatus, body: entry.storedBody, resulting: entry.resulting };
}

/**
 * Stored-answer rule (state design, precedence list): a stored success is replayed only while the submission still
 * has the generation, submission version and manifest version that answer was produced for. A `null` resulting
 * value means the answer did not depend on that counter. When this returns false the handler answers with the
 * matching 409 or 410 of rules 6 to 10 instead (B2.5 to B2.8), never the stored answer.
 */
export function storedAnswerStillCurrent(
  resulting: ResultingVersions,
  current: { generation: number; submissionVersion: number; manifestVersion: number },
): boolean {
  return (
    (resulting.generation === null || resulting.generation === current.generation) &&
    (resulting.submissionVersion === null || resulting.submissionVersion === current.submissionVersion) &&
    (resulting.manifestVersion === null || resulting.manifestVersion === current.manifestVersion)
  );
}
