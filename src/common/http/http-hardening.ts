import type { NestExpressApplication } from '@nestjs/platform-express';

/** Maximum size of a JSON or urlencoded request body. Larger bodies get 413. */
export const BODY_LIMIT = '256kb';

/**
 * Body size limits and header hardening. Call before app.init()/listen(), so these parsers
 * are used instead of Nest's defaults. Shared by main.ts and the e2e test.
 */
export function applyHttpHardening(app: NestExpressApplication): void {
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: BODY_LIMIT });
  app.useBodyParser('urlencoded', { limit: BODY_LIMIT, extended: true });
}
