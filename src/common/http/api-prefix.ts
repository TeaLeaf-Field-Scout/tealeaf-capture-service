import type { INestApplication } from '@nestjs/common';

/** The one public prefix of every route. Controllers declare their own segment only ('health', 'pending-submissions'). */
export const API_PREFIX = 'api/v1';

/** The exclusions Nest accepts for the global prefix (route strings or `{ path, method }` objects). */
export type ApiPrefixExclusions = NonNullable<NonNullable<Parameters<INestApplication['setGlobalPrefix']>[1]>['exclude']>;

/**
 * Sets the global prefix `api/v1`. Call before app.init()/listen(). Shared by main.ts, the e2e and integration test
 * apps and the development harness, so every environment serves the same public paths
 * (for example `/api/v1/pending-submissions/{clientId}`).
 *
 * Controllers must NOT repeat the prefix: it would be applied twice (`/api/v1/api/v1/...`). Routes that must stay
 * outside the prefix (only the development harness has any) are passed in `exclude`, never named in `src`.
 */
export function applyApiPrefix(app: Pick<INestApplication, 'setGlobalPrefix'>, options: { exclude?: ApiPrefixExclusions } = {}): void {
  app.setGlobalPrefix(API_PREFIX, options.exclude ? { exclude: options.exclude } : undefined);
}
