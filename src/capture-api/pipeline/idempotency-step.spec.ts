import { CaptureHttpError } from '../../common/errors/error-body';
import type { IdempotencyService } from '../persistence';
import { beginIdempotency, fingerprintOfRequest } from './idempotency-step';
import type { CaptureRequestContext } from './request-context';

const CLIENT = '3f2504e0-4f89-4d3a-9a0c-0305e82c3301';
const KEY = '8d2e4a60-1c3b-4d5f-a7b9-0e1f2a3b4c5d';
const ctx = (over: Partial<CaptureRequestContext['headers']> = {}): CaptureRequestContext =>
  ({ headers: { idempotencyKey: KEY, generation: 1, ...over }, params: { clientId: CLIENT }, claims: { sub: 'user-1' } }) as unknown as CaptureRequestContext;

describe('pipeline step 7 helper', () => {
  it('passes the user, operation, key, client and the fingerprint of the parsed request to the service', async () => {
    const begin = jest.fn(() => Promise.resolve({ kind: 'replay' } as never));
    await beginIdempotency({ begin } as unknown as IdempotencyService, ctx(), 'replace', { body: { a: 1 } });
    expect(begin).toHaveBeenCalledWith({
      userId: 'user-1', operation: 'replace', idempotencyKey: KEY, clientId: CLIENT,
      fingerprint: fingerprintOfRequest('replace', ctx(), { body: { a: 1 } }),
    });
  });

  it('the key is not part of the fingerprint; the versions and the body are', () => {
    const a = fingerprintOfRequest('replace', ctx(), { body: { a: 1 } });
    expect(fingerprintOfRequest('replace', ctx({ idempotencyKey: '11111111-1111-4111-8111-111111111111' }), { body: { a: 1 } })).toBe(a);
    expect(fingerprintOfRequest('replace', ctx({ generation: 2 }), { body: { a: 1 } })).not.toBe(a);
    expect(fingerprintOfRequest('replace', ctx(), { body: { a: 2 } })).not.toBe(a);
  });

  it.each(['idem-key-0123456789abcdef', KEY.toUpperCase(), '8d2e4a60-1c3b-1d5f-a7b9-0e1f2a3b4c5d'])(
    'a key that is not a lowercase UUID v4 (%s) is 400 request_malformed, before the service is touched',
    (key) => {
      const begin = jest.fn();
      expect(() => beginIdempotency({ begin } as unknown as IdempotencyService, ctx({ idempotencyKey: key }), 'create', { body: {} })).toThrow(CaptureHttpError);
      expect(begin).not.toHaveBeenCalled();
    },
  );
});
