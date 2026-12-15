import {
  type KeyObject,
  createHmac,
  createSign,
  generateKeyPairSync,
} from 'node:crypto';
import { InMemoryKeyProvider } from './key-provider';
import { Rs256TokenVerifier } from './rs256-token-verifier';
import { TokenVerificationError, type TokenErrorCode } from './token-verifier';

// Test keys only: generated in memory, never written anywhere.
const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey, publicKey } = pair();
const other = pair();

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const KID = 'test-key-1';

const b64 = (value: unknown) =>
  Buffer.from(
    typeof value === 'string' ? value : JSON.stringify(value),
  ).toString('base64url');

const goodClaims = () => ({
  iss: 'tealeaf-identity',
  aud: 'tealeaf-api',
  exp: NOW + 600,
  iat: NOW - 10,
  sub: 'user-1',
  role: 'field-officer',
  sid: 'session-1',
  did: 'device-1',
  jti: 'jti-1',
});

function sign(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT', kid: KID },
  key: KeyObject = privateKey,
): string {
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256').update(input).sign(key);
  return `${input}.${signature.toString('base64url')}`;
}

const verifier = (clockSkewSeconds?: number) =>
  new Rs256TokenVerifier({
    keyProvider: new InMemoryKeyProvider({ [KID]: publicKey }),
    now: () => NOW_MS,
    clockSkewSeconds,
  });

async function codeOf(token: unknown, v = verifier()): Promise<string> {
  try {
    await v.verify(token);
  } catch (error) {
    expect(error).toBeInstanceOf(TokenVerificationError);
    const e = error as TokenVerificationError;
    // The token must never appear in what is thrown.
    if (typeof token === 'string' && token.length > 0) {
      expect(e.message).not.toContain(token);
      for (const part of token.split('.')) {
        if (part.length > 4) expect(e.message).not.toContain(part);
      }
      expect(JSON.stringify(e)).not.toContain(token);
    }
    return e.code;
  }
  throw new Error('expected verification to fail');
}

describe('Rs256TokenVerifier', () => {
  it('accepts a valid token and returns typed claims', async () => {
    await expect(verifier().verify(sign(goodClaims()))).resolves.toEqual(
      goodClaims(),
    );
  });

  it('accepts an audience array that contains tealeaf-api', async () => {
    const claims = { ...goodClaims(), aud: ['other', 'tealeaf-api'] };
    await expect(verifier().verify(sign(claims))).resolves.toMatchObject({
      aud: ['other', 'tealeaf-api'],
    });
  });

  it('does not turn the role into permissions or scope', async () => {
    const result = await verifier().verify(
      sign({ ...goodClaims(), role: 'anything', estate: 'E1' }),
    );
    expect(result.role).toBe('anything');
    expect(result).not.toHaveProperty('estate');
    expect(result).not.toHaveProperty('permissions');
  });

  describe('time', () => {
    it('rejects an expired token (beyond skew)', async () => {
      const token = sign({ ...goodClaims(), exp: NOW - 31 });
      expect(await codeOf(token)).toBe('auth.token_expired');
    });
    it('accepts a token that expired within the skew', async () => {
      const token = sign({ ...goodClaims(), exp: NOW - 20 });
      await expect(verifier().verify(token)).resolves.toBeDefined();
    });
    it('rejects iat in the future beyond skew (not yet valid)', async () => {
      const token = sign({ ...goodClaims(), iat: NOW + 31 });
      expect(await codeOf(token)).toBe('auth.token_invalid');
    });
    it('accepts iat in the future within skew', async () => {
      const token = sign({ ...goodClaims(), iat: NOW + 20 });
      await expect(verifier().verify(token)).resolves.toBeDefined();
    });
    it('uses a configurable skew', async () => {
      const token = sign({ ...goodClaims(), exp: NOW - 20 });
      expect(await codeOf(token, verifier(10))).toBe('auth.token_expired');
    });
    it('rejects an invalid skew setting', () => {
      expect(() => verifier(-1)).toThrow(RangeError);
      expect(() => verifier(Number.NaN)).toThrow(RangeError);
    });
  });

  describe('claims', () => {
    it('rejects a wrong issuer', async () => {
      expect(await codeOf(sign({ ...goodClaims(), iss: 'evil' }))).toBe(
        'auth.token_invalid',
      );
    });
    it.each(['other', ['a', 'b'], [], 5])(
      'rejects audience %p',
      async (aud) => {
        expect(await codeOf(sign({ ...goodClaims(), aud }))).toBe(
          'auth.token_invalid',
        );
      },
    );
    it.each(['iss', 'aud', 'exp', 'iat', 'sub', 'role', 'sid', 'did', 'jti'])(
      'rejects a missing %s',
      async (name) => {
        const claims: Record<string, unknown> = goodClaims();
        delete claims[name];
        expect(await codeOf(sign(claims))).toBe('auth.token_invalid');
      },
    );
    it.each(['sub', 'role', 'sid', 'did', 'jti'])(
      'rejects an empty or non-string %s',
      async (name) => {
        expect(await codeOf(sign({ ...goodClaims(), [name]: '' }))).toBe(
          'auth.token_invalid',
        );
        expect(await codeOf(sign({ ...goodClaims(), [name]: 7 }))).toBe(
          'auth.token_invalid',
        );
      },
    );
    it('rejects non-numeric exp or iat', async () => {
      expect(await codeOf(sign({ ...goodClaims(), exp: '9999999999' }))).toBe(
        'auth.token_invalid',
      );
      expect(await codeOf(sign({ ...goodClaims(), iat: null }))).toBe(
        'auth.token_invalid',
      );
    });
  });

  describe('signature and algorithm', () => {
    it('rejects a tampered payload', async () => {
      const [h, , s] = sign(goodClaims()).split('.');
      const forged = b64({ ...goodClaims(), role: 'admin' });
      expect(await codeOf(`${h}.${forged}.${s}`)).toBe('auth.token_invalid');
    });
    it('rejects a tampered signature', async () => {
      const [h, p, s] = sign(goodClaims()).split('.');
      const flipped = (s.startsWith('A') ? 'B' : 'A') + s.slice(1);
      expect(await codeOf(`${h}.${p}.${flipped}`)).toBe('auth.token_invalid');
    });
    it('rejects a token signed by another key', async () => {
      const token = sign(goodClaims(), undefined, other.privateKey);
      expect(await codeOf(token)).toBe('auth.token_invalid');
    });
    it('rejects alg none (with and without a signature)', async () => {
      const header = b64({ alg: 'none', kid: KID });
      const payload = b64(goodClaims());
      expect(await codeOf(`${header}.${payload}.`)).toBe(
        'auth.unsupported_algorithm',
      );
      expect(await codeOf(`${header}.${payload}.abcdef`)).toBe(
        'auth.unsupported_algorithm',
      );
    });
    it('rejects HS256 signed with the public key as secret (algorithm confusion)', async () => {
      const pem = publicKey.export({ type: 'spki', format: 'pem' });
      const input = `${b64({ alg: 'HS256', typ: 'JWT', kid: KID })}.${b64(goodClaims())}`;
      const mac = createHmac('sha256', pem).update(input).digest('base64url');
      expect(await codeOf(`${input}.${mac}`)).toBe(
        'auth.unsupported_algorithm',
      );
    });
    it.each(['RS384', 'RS512', 'PS256', 'ES256', 'rs256', undefined])(
      'rejects alg %p',
      async (alg) => {
        const token = sign(goodClaims(), { alg, kid: KID });
        expect(await codeOf(token)).toBe('auth.unsupported_algorithm');
      },
    );
    it('rejects an unknown kid', async () => {
      const token = sign(goodClaims(), { alg: 'RS256', kid: 'nope' });
      expect(await codeOf(token)).toBe('auth.unknown_key');
    });
    it.each([undefined, '', 5])(
      'rejects a missing or bad kid %p',
      async (kid) => {
        const token = sign(goodClaims(), { alg: 'RS256', kid });
        expect(await codeOf(token)).toBe('auth.unknown_key');
      },
    );
  });

  describe('missing and malformed', () => {
    it.each([undefined, null, '', 12, {}])(
      'missing token %p',
      async (token) => {
        expect(await codeOf(token)).toBe('auth.token_missing');
      },
    );
    it.each([
      ['one part', 'abc'],
      ['two parts', 'abc.def'],
      ['four parts', 'a.b.c.d'],
      ['empty header', `.${b64({})}.sig`],
      ['bad base64 header', `!!!.${b64(goodClaims())}.sig`],
      ['bad base64 payload', `${b64({ alg: 'RS256', kid: KID })}.@@@.sig`],
      ['header is not JSON', `${b64('not json')}.${b64(goodClaims())}.sig`],
      [
        'payload is not JSON',
        `${b64({ alg: 'RS256', kid: KID })}.${b64('{oops')}.sig`,
      ],
      [
        'payload is an array',
        `${b64({ alg: 'RS256', kid: KID })}.${b64([1])}.sig`,
      ],
      ['too long', 'a'.repeat(9000)],
    ])('malformed: %s', async (_name, token) => {
      expect(await codeOf(token)).toBe('auth.token_malformed');
    });
    it('an RS256 token with an empty signature is malformed', async () => {
      const token = `${b64({ alg: 'RS256', kid: KID })}.${b64(goodClaims())}.`;
      expect(await codeOf(token)).toBe('auth.token_malformed');
    });
  });

  it('uses only the six stable error codes', () => {
    const codes: TokenErrorCode[] = [
      'auth.token_missing',
      'auth.token_malformed',
      'auth.token_invalid',
      'auth.token_expired',
      'auth.unsupported_algorithm',
      'auth.unknown_key',
    ];
    for (const code of codes) {
      expect(new TokenVerificationError(code).message).not.toMatch(/eyJ/);
    }
  });
});

describe('InMemoryKeyProvider', () => {
  it('returns a key by kid and undefined for an unknown kid', async () => {
    const provider = new InMemoryKeyProvider({ a: publicKey });
    expect(await provider.getPublicKey('a')).toBeDefined();
    expect(await provider.getPublicKey('b')).toBeUndefined();
  });
  it('keeps only the public part of a private key', async () => {
    const provider = new InMemoryKeyProvider({ a: privateKey });
    expect((await provider.getPublicKey('a'))?.type).toBe('public');
  });
  it('rejects non-RSA and small RSA keys', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expect(() => new InMemoryKeyProvider({ a: ec.publicKey })).toThrow(
      TypeError,
    );
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 });
    expect(() => new InMemoryKeyProvider({ a: small.publicKey })).toThrow(
      TypeError,
    );
  });
});
