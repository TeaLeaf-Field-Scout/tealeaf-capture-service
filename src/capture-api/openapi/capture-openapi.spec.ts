import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OpenAPIObject } from '@nestjs/swagger';
import { ERROR_REGISTRY } from '../../common/errors/error-registry';
import { buildCaptureOpenApiDocument, serializeOpenApiDocument } from './capture-openapi.builder';
import { ERROR_CODES_FOR_DOC, INTERNAL_ERROR_DOC_CODE } from './capture-openapi.schemas';

/**
 * The committed docs/openapi/capture-v1.json must equal what the code generates now. When this fails after an
 * intended change, regenerate the file:
 *
 *   npx --no-install ts-node --transpile-only scripts/generate-openapi.ts
 */
const COMMITTED = resolve(__dirname, '..', '..', '..', 'docs', 'openapi', 'capture-v1.json');
const BASE = '/api/v1/pending-submissions';

type Json = Record<string, any>;

let document: OpenAPIObject;
let text: string;
let schemas: Json;

beforeAll(async () => {
  document = await buildCaptureOpenApiDocument();
  text = serializeOpenApiDocument(document);
  schemas = (document.components?.schemas ?? {}) as Json;
}, 60_000);

describe('Capture OpenAPI draft', () => {
  it('equals the committed docs/openapi/capture-v1.json (regenerate with scripts/generate-openapi.ts)', () => {
    expect(text).toBe(readFileSync(COMMITTED, 'utf8'));
  });

  it('is deterministic: two builds give the same text', async () => {
    expect(serializeOpenApiDocument(await buildCaptureOpenApiDocument())).toBe(text);
  });

  it('is titled as a DRAFT and declares the bearer scheme', () => {
    expect(document.info.title).toMatch(/DRAFT/);
    expect(document.info.title).toMatch(/not an agreed contract/);
    const schemes: Json = document.components?.securitySchemes ?? {};
    expect(schemes.bearer).toMatchObject({ type: 'http', scheme: 'bearer' });
  });

  it('describes exactly the four implemented operations and nothing proposed', () => {
    const operations = Object.entries(document.paths).flatMap(([path, item]) =>
      (['get', 'put', 'post', 'delete', 'patch'] as const)
        .filter((method) => (item as Json)[method])
        .map((method) => `${method.toUpperCase()} ${path} ${(item as Json)[method].operationId}`),
    );
    expect(operations.sort()).toEqual(
      [
        `GET ${BASE}/{clientId} getPendingSubmissionReceipt`,
        `PUT ${BASE}/{clientId} putPendingSubmission`,
        `PUT ${BASE}/{clientId}/images/{clientImageId} putPendingSubmissionImage`,
        `POST ${BASE}/{clientId}/finalize finalizePendingSubmission`,
      ].sort(),
    );
    expect(Object.keys(document.paths).some((p) => /observations|restart|events|quarantine|health/.test(p))).toBe(false);
  });

  it('every operation requires the bearer token', () => {
    for (const item of Object.values(document.paths)) {
      for (const operation of Object.values(item as Json)) {
        if (operation && typeof operation === 'object' && 'operationId' in operation) {
          expect(operation.security).toEqual([{ bearer: [] }]);
        }
      }
    }
  });

  it('describes the headers each route requires', () => {
    const headersOf = (path: string, method: string) =>
      Object.fromEntries(
        ((document.paths[path] as Json)[method].parameters as Json[])
          .filter((p) => p.in === 'header')
          .map((p) => [p.name, p.required]),
      );
    expect(headersOf(`${BASE}/{clientId}`, 'put')).toMatchObject({ 'Idempotency-Key': true, 'X-Correlation-Id': false });
    expect(headersOf(`${BASE}/{clientId}`, 'get')).toEqual({ 'X-Correlation-Id': false });
    expect(headersOf(`${BASE}/{clientId}/finalize`, 'post')).toMatchObject({ 'Idempotency-Key': true });
    expect(headersOf(`${BASE}/{clientId}/images/{clientImageId}`, 'put')).toMatchObject({
      'Idempotency-Key': true,
      'X-Generation': true,
      'X-Manifest-Version': true,
      'Content-Length': true,
    });
  });

  it('the upload takes a raw binary image/jpeg body and says the limits are provisional', () => {
    const upload = (document.paths[`${BASE}/{clientId}/images/{clientImageId}`] as Json).put;
    expect(Object.keys(upload.requestBody.content)).toEqual(['image/jpeg']);
    expect(upload.requestBody.content['image/jpeg'].schema).toEqual({ type: 'string', format: 'binary' });
    expect(upload.description).toMatch(/PROVISIONAL/);
    expect(upload.description).toMatch(/15 MiB/);
    const length = (upload.parameters as Json[]).find((p) => p.name === 'Content-Length');
    expect(length?.schema.maximum).toBe(15 * 1024 * 1024);
  });

  it('creates answer 201 and 200, finalize 201 and 200, upload and receipt 200', () => {
    const statuses = (path: string, method: string) =>
      Object.keys((document.paths[path] as Json)[method].responses).filter((s) => s.startsWith('2'));
    expect(statuses(`${BASE}/{clientId}`, 'put')).toEqual(['200', '201']);
    expect(statuses(`${BASE}/{clientId}`, 'get')).toEqual(['200']);
    expect(statuses(`${BASE}/{clientId}/finalize`, 'post')).toEqual(['200', '201']);
    expect(statuses(`${BASE}/{clientId}/images/{clientImageId}`, 'put')).toEqual(['200']);
  });

  it('expiresAt is nullable only in the route 5 receipt schema; route 1 stays non-null', () => {
    expect(schemas.Receipt.properties.expiresAt.nullable).toBe(true);
    expect(schemas.CreateReplaceReceipt.properties.expiresAt.nullable).toBeUndefined();
    const nullableExpiry = Object.entries(schemas)
      .filter(([, schema]) => (schema as Json).properties?.expiresAt?.nullable === true)
      .map(([name]) => name);
    expect(nullableExpiry).toEqual(['Receipt']);
    const receiptRef = (document.paths[`${BASE}/{clientId}`] as Json).get.responses['200'].content['application/json'].schema.$ref;
    expect(receiptRef).toBe('#/components/schemas/Receipt');
    const createRef = (document.paths[`${BASE}/{clientId}`] as Json).put.responses['201'].content['application/json'].schema.$ref;
    expect(createRef).toBe('#/components/schemas/CreateReplaceReceipt');
  });

  it('the error body is { code, correlationId, details? } and its code enum is the registry', () => {
    const body = schemas.ErrorBody;
    expect(Object.keys(body.properties).sort()).toEqual(['code', 'correlationId', 'details']);
    expect(body.required).toEqual(['code', 'correlationId']);
    expect(body.properties.code.enum).toEqual(ERROR_CODES_FOR_DOC);
    const byName = (a: string, b: string) => a.localeCompare(b);
    expect([...(body.properties.code.enum as string[])].sort(byName)).toEqual([...Object.keys(ERROR_REGISTRY), INTERNAL_ERROR_DOC_CODE].sort(byName));
    for (const [code, status] of Object.entries(ERROR_REGISTRY)) {
      expect(body.properties.code.description).toContain(`\`${code}\`: ${status}`);
    }
  });

  it('every error code named on a route is in the registry with the status of its response', () => {
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(item as Json)) {
        for (const [status, response] of Object.entries(operation.responses as Json)) {
          if (Number(status) < 400 || status === '500') continue;
          const named = [...String(response.description).matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]).filter((c) => c !== 'code' && c !== 'correlationId' && c !== 'details');
          expect(named.length).toBeGreaterThan(0);
          for (const code of named) {
            expect([path, method, code, ERROR_REGISTRY[code as keyof typeof ERROR_REGISTRY]]).toEqual([path, method, code, Number(status)]);
          }
        }
      }
    }
  });

  it('marks the provisional items in the descriptions', () => {
    expect(text).toMatch(/PROVISIONAL \(ID-13\)/);
    expect(text).toMatch(/capture\.observation\.submit/);
    expect(text).toMatch(/lowercase UUID v4/);
    expect(text).toMatch(/image\/jpeg/);
    expect(text).toMatch(/OPEN RULING/);
  });

  it('contains no secret-looking string, connection string, or absolute path', () => {
    const forbidden: Array<[string, RegExp]> = [
      ['a JWT', /eyJ[A-Za-z0-9_-]{10,}/],
      ['a private key', /-----BEGIN/],
      ['a bearer token value', /Bearer\s+[A-Za-z0-9._~+/-]{20,}/],
      ['a connection string', /postgres(ql)?:\/\//i],
      ['a credential assignment', /(password|passwd|secret|api[_-]?key|access[_-]?key|token)"?\s*[:=]\s*"[^"]{6,}/i],
      ['an access key id', /AKIA[0-9A-Z]{16}/],
      ['a Windows path', /[A-Za-z]:\\\\/],
      ['a user folder', /\/(Users|home)\//],
      ['an environment variable name', /\b(DATABASE_URL|STORAGE_(ACCESS|SECRET)_KEY|MIGRATOR_DATABASE_URL)\b/],
    ];
    for (const [label, pattern] of forbidden) {
      expect([label, pattern.test(text)]).toEqual([label, false]);
    }
  });
});
