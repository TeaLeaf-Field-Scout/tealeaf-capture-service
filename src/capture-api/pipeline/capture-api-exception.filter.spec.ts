import type { ArgumentsHost } from '@nestjs/common';
import { CaptureHttpError } from '../../common/errors/error-body';
import { CaptureApiExceptionFilter } from './capture-api-exception.filter';

function run(exception: unknown) {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  const response = {
    status(s: number) { sent.status = s; return response; },
    json(b: unknown) { sent.body = b; return response; },
    setHeader(k: string, v: string) { sent.headers[k] = v; return response; },
    header(k: string, v: string) { sent.headers[k] = v; return response; },
  };
  const request = { correlationId: 'corr-12345678', headers: {} };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
    getType: () => 'http',
  } as unknown as ArgumentsHost;
  new CaptureApiExceptionFilter().catch(exception, host);
  return sent;
}

describe('CaptureApiExceptionFilter', () => {
  it('strips details from an authorization error (a scope denial names no estate or division)', () => {
    const sent = run(new CaptureHttpError('auth.forbidden_scope', { estateId: 'EST-000001', divisionId: 'DIV-000001' }));
    expect(sent.status).toBe(403);
    expect(JSON.stringify(sent.body)).not.toMatch(/EST-|DIV-/);
    expect(sent.body).toMatchObject({ code: 'auth.forbidden_scope', correlationId: 'corr-12345678' });
  });

  it('answers an unknown error as 500 internal_error with nothing leaked', () => {
    const sent = run(new Error('select * from secret_table'));
    expect(sent.status).toBe(500);
    expect(sent.body).toEqual({ code: 'internal_error', correlationId: 'corr-12345678' });
  });

  it('sets Retry-After on auth.unavailable', () => {
    const sent = run(new CaptureHttpError('auth.unavailable'));
    expect(sent.status).toBe(503);
    expect(JSON.stringify(sent.headers).toLowerCase()).toContain('retry-after');
  });
});
