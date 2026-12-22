import type { Request } from 'express';
import { CaptureHttpError } from '../../common/errors/error-body';
import { isLowercaseUuidV4, parseRequestHeaders, parseRouteParams } from './parse-request';

const req = (headers: Record<string, string | string[]>, params: Record<string, string> = {}, distinct?: Record<string, string[]>) =>
  ({ headers, headersDistinct: distinct, params }) as unknown as Request;

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof CaptureHttpError ? [e.code, e.details] : 'other';
  }
  return 'no error';
};

describe('parseRequestHeaders', () => {
  const KEY = 'idem-key-0123456789';

  it('parses all three headers', () => {
    const r = req({ 'idempotency-key': KEY, 'x-generation': '3', 'x-manifest-version': '12' });
    expect(parseRequestHeaders(r, { idempotencyKey: 'required', generation: 'required', manifestVersion: 'required' }))
      .toEqual({ idempotencyKey: KEY, generation: 3, manifestVersion: 12 });
  });

  it('ignores headers the route does not declare', () => {
    expect(parseRequestHeaders(req({ 'x-generation': 'garbage' }), {})).toEqual({});
  });

  it('optional may be absent; required may not', () => {
    expect(parseRequestHeaders(req({}), { generation: 'optional' })).toEqual({});
    expect(code(() => parseRequestHeaders(req({}), { generation: 'required' }))).toEqual(['request_malformed', undefined]);
  });

  it.each([
    ['array value', { 'idempotency-key': [KEY, KEY] }, undefined],
    ['comma joined value', { 'idempotency-key': `${KEY}, ${KEY}` }, undefined],
    ['headersDistinct with two lines', { 'idempotency-key': KEY }, { 'idempotency-key': [KEY, KEY] }],
  ])('refuses a repeated header: %s', (_l, headers, distinct) => {
    expect(code(() => parseRequestHeaders(req(headers as never, {}, distinct), { idempotencyKey: 'required' })))
      .toEqual(['request_malformed', undefined]);
  });

  it.each(['01', '+1', '-1', '1.5', '0', '', ' 1', '1e2'])('refuses generation %j', (v) => {
    expect(code(() => parseRequestHeaders(req({ 'x-generation': v }), { generation: 'required' }))[0]).toBe('request_malformed');
  });
});

describe('parseRouteParams', () => {
  const V4 = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';

  it('accepts lowercase v4', () => {
    expect(parseRouteParams(req({}, { clientId: V4 }), ['clientId'])).toEqual({ clientId: V4 });
  });

  it.each([
    V4.toUpperCase(),
    '6ba7b810-9dad-11d1-80b4-00c04fd430c8', // v1
    '0190a5b0-7c3e-7a1b-8c3d-1a2b3c4d5e6f', // v7
    '3f2504e0-4f89-4d3a-7a0c-0305e82c3301', // bad variant
    'x',
    '',
  ])('refuses %j without detail', (v) => {
    expect(isLowercaseUuidV4(v)).toBe(false);
    expect(code(() => parseRouteParams(req({}, { clientId: v }), ['clientId']))).toEqual(['request_malformed', undefined]);
  });

  it('refuses a missing parameter', () => {
    expect(code(() => parseRouteParams(req({}, {}), ['clientImageId']))[0]).toBe('request_malformed');
  });
});
