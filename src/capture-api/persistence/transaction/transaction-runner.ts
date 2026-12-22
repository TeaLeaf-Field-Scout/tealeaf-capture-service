import { CaptureHttpError } from '../../../common/errors/error-body';
import type { CaptureDb } from '../db.port';
import type { CaptureStoreConfig } from '../store.config';
import { assertNoTransactionOpen, runInTransactionScope } from './transaction-boundary';
import { TransactionContext } from './transaction-context';

const LOCK_NOT_AVAILABLE = '55P03'; // lock_timeout expired
const DEADLOCK_DETECTED = '40P01';

/**
 * A lock wait that ran out, or a deadlock the server broke. One typed error for both: the pipeline answers
 * 409 request_in_progress (the same key may be retried), through the B2 error filter.
 */
export class TransactionConflictError extends CaptureHttpError {
  constructor(readonly reason: 'lock_timeout' | 'deadlock') {
    super('request_in_progress');
    this.name = 'TransactionConflictError';
  }
}

/** The shortest way to read a database error code without trusting the error's shape. */
const sqlState = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;

/**
 * The unit of work. READ COMMITTED, `SET LOCAL lock_timeout`, one short transaction per call. The callback
 * receives a TransactionContext only: no Identity or storage port exists in it, and a runtime assertion makes any
 * guarded port refuse a call while the transaction is open.
 */
export class TransactionRunner {
  constructor(
    private readonly db: CaptureDb,
    private readonly config: Pick<CaptureStoreConfig, 'lockTimeoutMs'>,
  ) {}

  async run<T>(work: (ctx: TransactionContext) => Promise<T>): Promise<T> {
    assertNoTransactionOpen('a nested transaction');
    const lockTimeout = Math.trunc(this.config.lockTimeoutMs);
    if (!Number.isInteger(lockTimeout) || lockTimeout < 1) throw new Error('lockTimeoutMs must be a positive integer');
    const client = await this.db.connect();
    const ctx = new TransactionContext(client);
    let destroy = false;
    try {
      return await runInTransactionScope(async () => {
        try {
          await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
          await client.query(`SET LOCAL lock_timeout = ${lockTimeout}`);
          const result = await work(ctx);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {
            destroy = true; // the connection is in an unknown state: never reuse it
          });
          throw this.map(error);
        }
      });
    } finally {
      ctx.close();
      client.release(destroy);
    }
  }

  private map(error: unknown): unknown {
    const state = sqlState(error);
    if (state === LOCK_NOT_AVAILABLE) return new TransactionConflictError('lock_timeout');
    if (state === DEADLOCK_DETECTED) return new TransactionConflictError('deadlock');
    return error;
  }
}
