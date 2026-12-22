import type { CaptureDb, QueryRow } from '../db.port';
import type { CaptureStoreConfig } from '../store.config';
import { LOCK_STEP } from '../transaction/lock-order';
import { assertNoTransactionOpen } from '../transaction/transaction-boundary';
import type { TransactionContext } from '../transaction/transaction-context';
import { TransactionConflictError } from '../transaction/transaction-runner';
import type { IdempotencyOperation } from './operations';

/** Injection token of the idempotency repository port. */
export const IDEMPOTENCY_REPOSITORY = Symbol('IDEMPOTENCY_REPOSITORY');

export interface EntryKey {
  userId: string;
  operation: IdempotencyOperation;
  idempotencyKey: string;
}

export interface ResultingVersions {
  generation: number | null;
  submissionVersion: number | null;
  manifestVersion: number | null;
}

export interface EntryView {
  fingerprint: string;
  state: 'reserved' | 'completed';
  ownerEpoch: number;
  /** lease_until later than the database clock at the time of the read. */
  leaseLive: boolean;
  storedStatus: number | null;
  storedBody: Record<string, unknown> | null;
  resulting: ResultingVersions;
}

/** The answer a mutation stores: only a success, and a JSON object that carries no correlation id. */
export interface StoredAnswerInput {
  status: number;
  body: Record<string, unknown>;
  resulting?: Partial<{ generation: number; submissionVersion: number; manifestVersion: number }>;
}

export const STORED_BODY_MAX_BYTES = 65536; // the B1 guard (provisional); the database CHECK stays the authority

/** A programming error: the answer cannot be stored by the rules. Rolls the transaction back. */
export class StoredAnswerInvalidError extends Error {
  constructor(message: string) {
    super(`stored answer: ${message}`);
    this.name = 'StoredAnswerInvalidError';
  }
}

export interface IdempotencyRepository {
  /** Reserve: INSERT ... ON CONFLICT DO NOTHING, epoch 1, lease and retention from the database clock. */
  reserve(entry: EntryKey & { clientId: string; fingerprint: string; leaseMs: number }): Promise<boolean>;
  find(key: EntryKey): Promise<EntryView | null>;
  /** Separate short transaction touching only this row. The new epoch, or null when the compare-and-set lost. */
  takeover(key: EntryKey, seenEpoch: number, leaseMs: number): Promise<number | null>;
  /** Lock 0: FOR UPDATE of the caller's own entry, then a lease check against a clock sampled after the lock. */
  lockOwnEntry(ctx: TransactionContext, key: EntryKey, epoch: number): Promise<boolean>;
  /** Completion in the business transaction. False: nothing matched (lost epoch or lease): roll back. */
  complete(ctx: TransactionContext, key: EntryKey, epoch: number, answer: StoredAnswerInput): Promise<boolean>;
}

const KEY = 'user_id = $1 AND operation = $2 AND idempotency_key = $3';
const keyParams = (k: EntryKey): unknown[] => [k.userId, k.operation, k.idempotencyKey];
const seconds = (ms: number) => ms / 1000;

const SQLSTATE_LOCK_TIMEOUT = '55P03';

export class PgIdempotencyRepository implements IdempotencyRepository {
  constructor(
    private readonly db: CaptureDb,
    private readonly config: Pick<CaptureStoreConfig, 'idempotencyRetentionMs' | 'lockTimeoutMs'>,
  ) {}

  async reserve(entry: EntryKey & { clientId: string; fingerprint: string; leaseMs: number }): Promise<boolean> {
    assertNoTransactionOpen('idempotency reservation');
    const { rows } = await this.db.query(
      `INSERT INTO idempotency_entries
         (user_id, operation, idempotency_key, fingerprint, state, owner_epoch, lease_until, client_id, retain_until)
       VALUES ($1, $2, $3, $4, 'reserved', 1,
               clock_timestamp() + make_interval(secs => $5::double precision), $6,
               clock_timestamp() + make_interval(secs => $7::double precision))
       ON CONFLICT DO NOTHING RETURNING owner_epoch`,
      [...keyParams(entry), entry.fingerprint, seconds(entry.leaseMs), entry.clientId, seconds(this.config.idempotencyRetentionMs)],
    );
    return rows.length === 1;
  }

  async find(key: EntryKey): Promise<EntryView | null> {
    assertNoTransactionOpen('idempotency read');
    const { rows } = await this.db.query(
      `SELECT fingerprint, state, owner_epoch, lease_until > clock_timestamp() AS lease_live,
              stored_status, stored_body, resulting_generation, resulting_submission_version, resulting_manifest_version
         FROM idempotency_entries WHERE ${KEY}`,
      keyParams(key),
    );
    return rows.length === 1 ? mapEntry(rows[0]) : null;
  }

  async takeover(key: EntryKey, seenEpoch: number, leaseMs: number): Promise<number | null> {
    assertNoTransactionOpen('idempotency takeover');
    const client = await this.db.connect();
    let destroy = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query(`SET LOCAL lock_timeout = ${Math.trunc(this.config.lockTimeoutMs)}`);
      const { rows } = await client.query(
        `UPDATE idempotency_entries
            SET owner_epoch = owner_epoch + 1, lease_until = clock_timestamp() + make_interval(secs => $5::double precision)
          WHERE ${KEY} AND state = 'reserved' AND lease_until < clock_timestamp() AND owner_epoch = $4
          RETURNING owner_epoch`,
        [...keyParams(key), seenEpoch, seconds(leaseMs)],
      );
      await client.query('COMMIT');
      return rows.length === 1 ? (rows[0].owner_epoch as number) : null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {
        destroy = true;
      });
      if ((error as { code?: string }).code === SQLSTATE_LOCK_TIMEOUT) throw new TransactionConflictError('lock_timeout');
      throw error;
    } finally {
      client.release(destroy);
    }
  }

  async lockOwnEntry(ctx: TransactionContext, key: EntryKey, epoch: number): Promise<boolean> {
    const locked = await ctx.lock(
      LOCK_STEP.idempotency,
      `SELECT owner_epoch FROM idempotency_entries
        WHERE ${KEY} AND state = 'reserved' AND owner_epoch = $4 FOR UPDATE`,
      [...keyParams(key), epoch],
    );
    if (locked.length !== 1) return false;
    // sampled AFTER the lock is held
    const live = await ctx.read(`SELECT lease_until > clock_timestamp() AS live FROM idempotency_entries WHERE ${KEY}`, keyParams(key));
    return live[0]?.live === true;
  }

  async complete(ctx: TransactionContext, key: EntryKey, epoch: number, answer: StoredAnswerInput): Promise<boolean> {
    assertStorable(answer);
    const changed = await ctx.write(
      LOCK_STEP.idempotency,
      `UPDATE idempotency_entries
          SET state = 'completed', stored_status = $5, stored_body = $6::jsonb,
              resulting_generation = $7, resulting_submission_version = $8, resulting_manifest_version = $9
        WHERE ${KEY} AND state = 'reserved' AND owner_epoch = $4 AND lease_until > clock_timestamp()`,
      [
        ...keyParams(key),
        epoch,
        answer.status,
        JSON.stringify(answer.body),
        answer.resulting?.generation ?? null,
        answer.resulting?.submissionVersion ?? null,
        answer.resulting?.manifestVersion ?? null,
      ],
    );
    return changed === 1;
  }
}

function assertStorable(answer: StoredAnswerInput): void {
  if (!Number.isInteger(answer.status) || answer.status < 200 || answer.status > 299) {
    throw new StoredAnswerInvalidError('only a success (2xx) is stored; a failure never becomes the key\'s result');
  }
  const body: unknown = answer.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new StoredAnswerInvalidError('the body must be a JSON object');
  if ('correlationId' in answer.body) throw new StoredAnswerInvalidError('a stored body must not carry a correlation id');
  if (Buffer.byteLength(JSON.stringify(answer.body), 'utf8') > STORED_BODY_MAX_BYTES) {
    throw new StoredAnswerInvalidError(`the body exceeds ${STORED_BODY_MAX_BYTES} bytes`);
  }
}

function mapEntry(row: QueryRow): EntryView {
  return {
    fingerprint: row.fingerprint as string,
    state: row.state as EntryView['state'],
    ownerEpoch: row.owner_epoch as number,
    leaseLive: row.lease_live === true,
    storedStatus: (row.stored_status as number | null) ?? null,
    storedBody: (row.stored_body as Record<string, unknown> | null) ?? null,
    resulting: {
      generation: (row.resulting_generation as number | null) ?? null,
      submissionVersion: (row.resulting_submission_version as number | null) ?? null,
      manifestVersion: (row.resulting_manifest_version as number | null) ?? null,
    },
  };
}

