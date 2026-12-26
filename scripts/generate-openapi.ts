import 'reflect-metadata';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  buildCaptureOpenApiDocument,
  serializeOpenApiDocument,
} from '../src/capture-api/openapi/capture-openapi.builder';

/**
 * Writes docs/openapi/capture-v1.json: the DRAFT OpenAPI description of the four implemented Capture operations.
 * Run from the repository folder:
 *
 *   npx --no-install ts-node --transpile-only scripts/generate-openapi.ts
 *
 * It needs no database, no network and no environment value. The output has sorted keys and no timestamp or
 * absolute path, so the file only changes when a controller or schema changes. The Jest spec
 * src/capture-api/openapi/capture-openapi.spec.ts fails when this file is out of date (run this script again).
 */
async function main(): Promise<void> {
  const target = resolve(__dirname, '..', 'docs', 'openapi', 'capture-v1.json');
  const text = serializeOpenApiDocument(await buildCaptureOpenApiDocument());
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
  console.log(`wrote docs/openapi/capture-v1.json (${text.length} characters)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'generation failed');
  process.exitCode = 1;
});
