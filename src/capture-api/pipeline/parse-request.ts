import type { Request } from 'express';
import { CaptureHttpError } from '../../common/errors/error-body';
import {
  parseGenerationHeader,
  parseIdempotencyKeyHeader,
  parseManifestVersionHeader,
} from '../../common/http/header-parsing';

/**
 * Steps 2 and 3 of the pipeline: strict header and route parameter parsing. Every failure is the same
 * 400 request_malformed with NO detail: nothing about the rejected value, the record or its existence is disclosed.
 */
export type HeaderRule = 'required' | 'optional';

export interface HeaderRules {
  idempotencyKey?: HeaderRule;
  generation?: HeaderRule;
  manifestVersion?: HeaderRule;
}

export interface ParsedHeaders {
  idempotencyKey?: string;
  generation?: number;
  manifestVersion?: number;
}

export type RouteParamName = 'clientId' | 'clientImageId';
export type ParsedParams = Partial<Record<RouteParamName, string>>;

const HEADER_NAMES = {
  idempotencyKey: 'idempotency-key',
  generation: 'x-generation',
  manifestVersion: 'x-manifest-version',
} as const;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Lowercase hyphenated UUID, version 4 only (the foundation helper also accepts version 7). */
export const isLowercaseUuidV4 = (value: unknown): value is string =>
  typeof value === 'string' && UUID_V4.test(value);

const malformed = () => new CaptureHttpError('request_malformed');

/** One value, or undefined when absent. A header sent twice (array, or a comma joined string) is refused. */
function singleHeader(request: Request, name: string): string | undefined {
  const distinct = request.headersDistinct?.[name];
  if (distinct && distinct.length > 1) throw malformed();
  const raw = request.headers[name];
  if (Array.isArray(raw)) throw malformed();
  if (typeof raw === 'string' && raw.includes(',')) throw malformed();
  return typeof raw === 'string' ? raw : distinct?.[0];
}

export function parseRequestHeaders(request: Request, rules: HeaderRules): ParsedHeaders {
  const parsed: ParsedHeaders = {};
  const read = (key: keyof HeaderRules) => {
    const rule = rules[key];
    if (!rule) return undefined;
    const value = singleHeader(request, HEADER_NAMES[key]);
    if (value === undefined) {
      if (rule === 'required') throw malformed();
      return undefined;
    }
    return value;
  };
  const key = read('idempotencyKey');
  if (key !== undefined) {
    const result = parseIdempotencyKeyHeader(key);
    if (!result.ok) throw result.error;
    parsed.idempotencyKey = result.key;
  }
  const generation = read('generation');
  if (generation !== undefined) {
    const result = parseGenerationHeader(generation);
    if (!result.ok) throw result.error;
    parsed.generation = result.value;
  }
  const manifest = read('manifestVersion');
  if (manifest !== undefined) {
    const result = parseManifestVersionHeader(manifest);
    if (!result.ok) throw result.error;
    parsed.manifestVersion = result.value;
  }
  return parsed;
}

export function parseRouteParams(request: Request, names: readonly RouteParamName[]): ParsedParams {
  const parsed: ParsedParams = {};
  for (const name of names) {
    const value: unknown = request.params?.[name];
    if (!isLowercaseUuidV4(value)) throw malformed();
    parsed[name] = value;
  }
  return parsed;
}
