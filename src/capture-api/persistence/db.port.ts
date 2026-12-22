import type { Pool } from 'pg';

/**
 * The database handle of the B2 repositories, supplied through an injected token. There is NO default: the
 * composition decides which pool (the runtime role only) is used. B2 never opens a migrator or admin connection.
 */
export const CAPTURE_DB = Symbol('CAPTURE_DB');
export const CAPTURE_STORE_CONFIG = Symbol('CAPTURE_STORE_CONFIG');

export type QueryRow = Record<string, unknown>;

export interface DbResult {
  rows: QueryRow[];
  rowCount: number | null;
}

export interface CaptureDbClient {
  query(text: string, values?: unknown[]): Promise<DbResult>;
  /** `true` (or an error) destroys the connection instead of returning it to the pool. */
  release(destroy?: boolean | Error): void;
}

export interface CaptureDb {
  connect(): Promise<CaptureDbClient>;
  query(text: string, values?: unknown[]): Promise<DbResult>;
}

/** Wraps a pg Pool (opened with the runtime role by the composition) as the port. */
export function fromPgPool(pool: Pool): CaptureDb {
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text, values) => client.query(text, values) as unknown as Promise<DbResult>,
        release: (destroy) => client.release(destroy),
      };
    },
    query: (text, values) => pool.query(text, values) as unknown as Promise<DbResult>,
  };
}
