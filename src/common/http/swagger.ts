import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { HealthModule } from '../../health/health.module';

/** Where the Swagger UI is served (outside the api/v1 prefix). The JSON is served at `${SWAGGER_PATH}-json`. */
export const SWAGGER_PATH = 'api/docs';

/**
 * Serves Swagger at /api/docs, restricted to the health module (nothing else is documented there), only when
 * `enabled` is true. When it is not, neither /api/docs nor /api/docs-json exists (404). Call after the global prefix
 * is set, as main.ts does. `enabled` is decided by the caller (main.ts, from the validated configuration).
 */
export function setupSwagger(app: INestApplication, enabled: boolean): void {
  if (enabled !== true) {
    return;
  }
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle('Capture service').setVersion('0.0.1').build(),
    { include: [HealthModule] },
  );
  SwaggerModule.setup(SWAGGER_PATH, app, document);
}
