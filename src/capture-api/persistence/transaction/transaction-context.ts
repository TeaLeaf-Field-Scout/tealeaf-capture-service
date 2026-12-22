import type { CaptureDbClient, QueryRow } from '../db.port';
import { LOCK_STEP, LockOrderGuard, LockOrderViolation, type LockStep, stepName } from './lock-order';

/**
 * The database clock value of one transaction: clock_timestamp() sampled once after the locks are held, kept as
 * the database's own text (microseconds, with offset) and handed back as `$n::timestamptz`. It never becomes a
 * JavaScript Date, so no decision loses precision or uses the application clock.
 */
export type DbInstant = string & { readonly __dbInstant: unique symbol };

const LOCKING = /\bFOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE)\b|\bFOR\s+KEY\s+SHARE\b/i;
const WRITING = /^\s*(INSERT|UPDATE|DELETE)\b/i;

/**
 * What a repository sees inside a transaction. It holds NO Identity or storage port, so a handler cannot reach
 * one through it; every statement declares its lock step, and the single lock order is enforced here at runtime.
 */
export class TransactionContext {
  private readonly guard = new LockOrderGuard();
  private sampled: DbInstant | undefined;
  private closed = false;
  /** Ordered record of lock acquisitions, writes and the clock sample (for tests and diagnostics). */
  readonly trace: string[] = [];

  constructor(private readonly client: CaptureDbClient) {}

  /** @internal ends the context: later use throws. */
  close(): void {
    this.closed = true;
  }

  private open(): void {
    if (this.closed) throw new Error('transaction context used after the transaction ended');
  }

  /** Step 0. A no-op placeholder until B2.3 (idempotency repository): the position in the order is reserved. */
  reserveIdempotencyStep(): void {
    this.open();
    this.guard.acquire(LOCK_STEP.idempotency);
    this.trace.push('lock:idempotency');
  }

  /**
   * A row-locking SELECT (`FOR UPDATE`). The rows come back in the order they were locked; when `orderBy` is
   * given, that order must be ascending in the key it returns (client_image_id, object_key).
   */
  async lock(
    step: LockStep,
    text: string,
    values: unknown[],
    orderBy?: (row: QueryRow) => string,
  ): Promise<QueryRow[]> {
    this.open();
    if (!LOCKING.test(text)) throw new Error(`lock(${stepName(step)}) needs a FOR UPDATE statement`);
    this.guard.acquire(step);
    this.trace.push(`lock:${stepName(step)}`);
    const { rows } = await this.client.query(text, values);
    if (orderBy) this.guard.checkKeyOrder(step, rows.map(orderBy));
    return rows;
  }

  /** INSERT, UPDATE or DELETE. A write on a step not yet held acquires it, so it obeys the order too. */
  async write(step: LockStep, text: string, values: unknown[]): Promise<number> {
    this.open();
    if (!WRITING.test(text)) throw new Error(`write(${stepName(step)}) needs an INSERT, UPDATE or DELETE`);
    this.guard.acquire(step);
    this.trace.push(`write:${stepName(step)}`);
    const { rowCount } = await this.client.query(text, values);
    return rowCount ?? 0;
  }

  /** As `write`, for a statement with RETURNING. */
  async writeReturning(step: LockStep, text: string, values: unknown[]): Promise<QueryRow[]> {
    this.open();
    if (!WRITING.test(text)) throw new Error(`writeReturning(${stepName(step)}) needs an INSERT, UPDATE or DELETE`);
    this.guard.acquire(step);
    this.trace.push(`write:${stepName(step)}`);
    return (await this.client.query(text, values)).rows;
  }

  /** A plain read: no lock, no write. Refuses statements that would lock or write. */
  async read(text: string, values: unknown[]): Promise<QueryRow[]> {
    this.open();
    if (LOCKING.test(text) || WRITING.test(text)) throw new Error('read() refuses a locking or writing statement');
    return (await this.client.query(text, values)).rows;
  }

  /**
   * clock_timestamp(), sampled once, after the fence lock is held (the decisive locks come first). Later calls
   * return the same value, so every decision of the transaction uses one instant.
   */
  async instant(): Promise<DbInstant> {
    this.open();
    if (this.sampled) return this.sampled;
    if (!this.guard.isHeld(LOCK_STEP.fence)) {
      throw new LockOrderViolation('the clock must be sampled after the locks are held (the fence lock is not held yet)');
    }
    const rows = await this.client.query('SELECT clock_timestamp()::text AS t', []);
    this.sampled = rows.rows[0].t as DbInstant;
    this.trace.push('clock');
    return this.sampled;
  }

  isHeld(step: LockStep): boolean {
    return this.guard.isHeld(step);
  }
}
