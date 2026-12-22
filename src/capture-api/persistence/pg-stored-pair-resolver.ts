import type { StoredPair, StoredPairResolver } from '../capture-api.tokens';
import type { CaptureDb } from './db.port';
import type { CaptureStoreConfig } from './store.config';

/**
 * The real stored-pair port: a plain read of the fence pair for (user, resource type, clientId). No lock, no
 * transaction, no side effect. The read is scoped to the caller's user, so an unknown clientId and another
 * user's clientId return the same null (ID-03).
 */
export class PgStoredPairResolver implements StoredPairResolver {
  constructor(
    private readonly db: CaptureDb,
    private readonly config: Pick<CaptureStoreConfig, 'resourceType'>,
  ) {}

  async resolve(query: { userId: string; clientId: string }): Promise<StoredPair | null> {
    const { rows } = await this.db.query(
      `SELECT estate_id::text AS estate_id, division_id::text AS division_id
         FROM capture_generation_fence WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
      [query.userId, this.config.resourceType, query.clientId],
    );
    if (rows.length !== 1) return null;
    return { estateId: rows[0].estate_id as string, divisionId: rows[0].division_id as string };
  }
}
