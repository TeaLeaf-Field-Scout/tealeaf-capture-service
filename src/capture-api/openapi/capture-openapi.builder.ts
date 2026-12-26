import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { applyApiPrefix } from '../../common/http/api-prefix';
import { CaptureApiModule } from '../capture-api.module';
import { BEARER_SCHEME } from './capture-openapi.decorators';
import { docStubPorts } from './doc-stub-ports';

/**
 * Builds the DRAFT OpenAPI document of the four implemented Capture operations. It composes CaptureApiModule with
 * inert ports (doc-stub-ports.ts) in a private module, creates a Nest application WITHOUT listening or opening any
 * connection, applies the same global prefix as main.ts and reads the route metadata. Nothing here is imported by
 * AppModule or main.ts (a test guards that), so the running application still serves only health and /api/docs.
 */
@Module({ imports: [CaptureApiModule.forRoot(docStubPorts)] })
class CaptureOpenApiDocumentModule {}

export async function buildCaptureOpenApiDocument(): Promise<OpenAPIObject> {
  const app = await NestFactory.create<NestExpressApplication>(CaptureOpenApiDocumentModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    applyApiPrefix(app);
    const config = new DocumentBuilder()
      .setTitle('Capture service: Capture API (DRAFT, not an agreed contract)')
      .setVersion('0.0.0-draft')
      .setDescription(
        [
          'DRAFT description of the four IMPLEMENTED Capture operations, generated from the code. It is not an agreed contract and not an approval of anything it mentions.',
          '',
          '- These routes are NOT served by the production application yet (activation is slice B7); they run only in tests and in the local development harness.',
          '- Authentication is a bearer access token from Identity (RS256). There is no real Identity adapter yet (slice B6).',
          '- PROVISIONAL (ID-13): the permission names, the 15 MiB photo cap, `image/jpeg` only, the lowercase-UUID-v4 form of Idempotency-Key, and every time limit.',
          '- NOT described here: history/detail, event pull, restart and quarantine routes (proposed only, no code).',
        ].join('\n'),
      )
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access token issued by Identity (RS256). Issuer, audience and signing keys are PROVISIONAL.' },
        BEARER_SCHEME,
      )
      .build();
    return SwaggerModule.createDocument(app, config);
  } finally {
    await app.close();
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeysDeep(value[key])]),
  );
}

/** Stable text of the document: keys sorted at every level, 2-space indent, one trailing newline, no timestamps. */
export function serializeOpenApiDocument(document: OpenAPIObject): string {
  return `${JSON.stringify(sortKeysDeep(document), null, 2)}\n`;
}
