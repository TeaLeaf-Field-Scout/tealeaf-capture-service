import type { DbInstant, TransactionContext } from '../transaction/transaction-context';

/**
 * The photo-quarantine record (`quarantine_records`, B1.4) as the refusal list of declared hashes. Read only: a
 * plain SELECT inside the transaction (no lock; the table is append-only). The record is kept 90 days (provisional,
 * set by the application): a record past `record_delete_after` no longer refuses a hash.
 */
export interface QuarantineHashRepository {
  /** The subset of `sha256s` that is still on the refusal list for this user and clientId. */
  findHeld(
    ctx: TransactionContext,
    query: { userId: string; clientId: string; sha256s: readonly string[] },
    instant: DbInstant,
  ): Promise<Set<string>>;
}

export class PgQuarantineHashRepository implements QuarantineHashRepository {
  async findHeld(
    ctx: TransactionContext,
    query: { userId: string; clientId: string; sha256s: readonly string[] },
    instant: DbInstant,
  ): Promise<Set<string>> {
    if (query.sha256s.length === 0) return new Set();
    const rows = await ctx.read(
      `SELECT sha256 FROM quarantine_records
        WHERE user_id = $1 AND client_id = $2 AND sha256 = ANY($3::text[]) AND record_delete_after > $4::timestamptz`,
      [query.userId, query.clientId, [...query.sha256s], instant],
    );
    return new Set(rows.map((row) => row.sha256 as string));
  }
}
