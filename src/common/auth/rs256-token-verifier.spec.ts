import {
  type KeyObject,
  createHmac,
  createSign,
  generateKeyPairSync,
} from 'node:crypto';
import { buildErrorBody, CaptureHttpError } from '../errors/error-body';
import { extractBearerToken } from './bearer-token';
import { InMemoryKeyResolver } from '../../../test/support/capture-api/in-memory-key-resolver';
import { KeyResolutionError, type KeyResolver } from './key-provider';
import {
  Rs256TokenVerifier,
  type Rs256TokenVerifierConfig,
} from './rs256-token-verifier';
import {
  TokenVerificationError,
  type TokenFailureReason,
} from './token-verifier';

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

const config = (
  overrides: Partial<Rs256TokenVerifierConfig> = {},
): Rs256TokenVerifierConfig => ({
  issuer: 'tealeaf-identity',
  audience: 'tealeaf-api',
  keyResolver: new InMemoryKeyResolver({ [KID]: publicKey }),
  now: () => NOW_MS,
  ...overrides,
});

const verifier = (overrides?: Partial<Rs256TokenVerifierConfig>) =>
  new Rs256TokenVerifier(config(overrides));

async function failureOf(
  token: unknown,
  v = verifier(),
): Promise<TokenVerificationError> {
  try {
    await v.verify(token);
  } catch (error) {
    expect(error).toBeInstanceOf(CaptureHttpError);
    const e = error as TokenVerificationError;
    // Neither the token nor the reason may show up in anything serialized.
    const serialized =
      JSON.stringify(e) +
      JSON.stringify(buildErrorBody(e.code, 'corr-0001', e.details));
    expect(e.message).toBe(e.code);
    expect(serialized).not.toContain('reason');
    if (e.reason !== 'missing' && e.reason !== 'malformed') {
      // The public code is expected there and may share a word with the reason.
      expect(serialized.replaceAll(e.code, '')).not.toContain(e.reason);
    }
    if (typeof token === 'string') {
      for (const part of token.split('.')) {
        if (part.length > 4) expect(serialized).not.toContain(part);
      }
    }
    return e;
  }
  throw new Error('expected verification to fail');
}

/** "code/reason" */
async function outcome(token: unknown, v = verifier()): Promise<string> {
  const { code, reason } = await failureOf(token, v);
  return `${code}/${reason}`;
}

const invalid = (reason: TokenFailureReason) => `auth.token_invalid/${reason}`;
const MALFORMED = 'auth.token_malformed/malformed';
const EXPIRED = 'auth.token_expired/expired';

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

  it('needs only iss, aud, exp and sub, and no device claim', async () => {
    const { iss, aud, exp, sub } = goodClaims();
    await expect(
      verifier().verify(sign({ iss, aud, exp, sub })),
    ).resolves.toStrictEqual({ iss, aud, exp, sub });
  });

  describe('configuration', () => {
    it('uses the configured issuer', async () => {
      const v = verifier({ issuer: 'synthetic-issuer' });
      const token = sign({ ...goodClaims(), iss: 'synthetic-issuer' });
      await expect(v.verify(token)).resolves.toMatchObject({
        iss: 'synthetic-issuer',
      });
      expect(await outcome(sign(goodClaims()), v)).toBe(invalid('issuer'));
    });

    it('accepts any one of several configured audiences', async () => {
      const v = verifier({ audience: ['first', 'second'] });
      for (const aud of ['second', ['other', 'first']]) {
        await expect(
          v.verify(sign({ ...goodClaims(), aud })),
        ).resolves.toBeDefined();
      }
      expect(await outcome(sign(goodClaims()), v)).toBe(invalid('audience'));
    });

    it.each<[string, Partial<Rs256TokenVerifierConfig>]>([
      ['negative tolerance', { clockToleranceSeconds: -1 }],
      ['NaN tolerance', { clockToleranceSeconds: NaN }],
      ['empty issuer', { issuer: '' }],
      ['empty audience', { audience: '' }],
      ['no audiences', { audience: [] }],
      ['HS256', { allowedAlgorithms: ['HS256'] as never }],
      ['extra algorithm', { allowedAlgorithms: ['RS256', 'none'] as never }],
    ])('rejects %s', (_label, overrides) => {
      expect(() => verifier(overrides)).toThrow();
    });

    it('accepts an explicit RS256 algorithm list', () => {
      expect(() => verifier({ allowedAlgorithms: ['RS256'] })).not.toThrow();
    });
  });

  describe('time', () => {
    it('rejects an expired token (beyond tolerance)', async () => {
      const token = sign({ ...goodClaims(), exp: NOW - 31 });
      expect(await outcome(token)).toBe(EXPIRED);
    });
    it.each([NOW - 30, NOW - 20])(
      'accepts exp %p, within tolerance',
      async (exp) => {
        const token = sign({ ...goodClaims(), exp });
        await expect(verifier().verify(token)).resolves.toBeDefined();
      },
    );
    it.each(['nbf', 'iat'])(
      'rejects %s in the future beyond tolerance',
      async (name) => {
        const token = sign({ ...goodClaims(), [name]: NOW + 31 });
        expect(await outcome(token)).toBe(invalid('not_yet_valid'));
      },
    );
    it.each(['nbf', 'iat'])('accepts %s within tolerance', async (name) => {
      const token = sign({ ...goodClaims(), [name]: NOW + 30 });
      await expect(verifier().verify(token)).resolves.toBeDefined();
    });
    it('uses a configurable tolerance', async () => {
      const token = sign({ ...goodClaims(), exp: NOW - 20 });
      expect(
        await outcome(token, verifier({ clockToleranceSeconds: 10 })),
      ).toBe(EXPIRED);
    });
    it('takes the time from the injected clock', async () => {
      const later = verifier({ now: () => NOW_MS + 3_600_000 });
      expect(await outcome(sign(goodClaims()), later)).toBe(EXPIRED);
    });
    it('never accepts a token with an invalid clock', async () => {
      const broken = verifier({ now: () => NaN });
      expect(await outcome(sign(goodClaims()), broken)).toBe(EXPIRED);
    });
  });

  describe('claims', () => {
    it('rejects a wrong issuer', async () => {
      expect(await outcome(sign({ ...goodClaims(), iss: 'evil' }))).toBe(
        invalid('issuer'),
      );
    });
    it.each(['other', ['a', 'b'], [], 5])(
      'rejects audience %p',
      async (aud) => {
        expect(await outcome(sign({ ...goodClaims(), aud }))).toBe(
          invalid('audience'),
        );
      },
    );
    it.each<[string, TokenFailureReason]>([
      ['iss', 'issuer'],
      ['aud', 'audience'],
      ['exp', 'claims'],
      ['sub', 'claims'],
    ])('rejects a missing %s', async (name, reason) => {
      const claims: Record<string, unknown> = goodClaims();
      delete claims[name];
      expect(await outcome(sign(claims))).toBe(invalid(reason));
    });
    it.each(['sub', 'role', 'sid', 'did', 'jti'])(
      'rejects an empty or non-string %s',
      async (name) => {
        for (const value of ['', 7, null]) {
          expect(await outcome(sign({ ...goodClaims(), [name]: value }))).toBe(
            invalid('claims'),
          );
        }
      },
    );
    it.each(['exp', 'nbf', 'iat'])('rejects a non-numeric %s', async (name) => {
      for (const value of ['9999999999', null]) {
        expect(await outcome(sign({ ...goodClaims(), [name]: value }))).toBe(
          invalid('claims'),
        );
      }
    });
  });

  describe('key resolution', () => {
    const resolving = (resolveKey: KeyResolver['resolveKey']) =>
      verifier({ keyResolver: { resolveKey } });

    it.each([new KeyResolutionError('Identity down'), new Error('boom')])(
      'is unavailable (503) when the resolver throws %p',
      async (error) => {
        const v = resolving(() => Promise.reject(error));
        const failure = await failureOf(sign(goodClaims()), v);
        expect(failure.code).toBe('auth.unavailable');
        expect(failure.reason).toBe('key_resolution');
        expect(JSON.stringify(failure)).not.toContain(error.message);
      },
    );

    it.each([
      ['a private key', privateKey],
      [
        'an EC key',
        generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey,
      ],
      [
        'a short RSA key',
        generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey,
      ],
    ])('refuses %s from the resolver', async (_label, key) => {
      const v = resolving(() => Promise.resolve(key));
      expect(await outcome(sign(goodClaims()), v)).toBe(
        invalid('unsupported_key'),
      );
    });

    it('is not consulted for a token that cannot be checked', async () => {
      const resolveKey = jest.fn();
      const v = resolving(resolveKey);
      await failureOf(sign(goodClaims(), { alg: 'none', kid: KID }), v);
      await failureOf('a.b.c', v);
      expect(resolveKey).not.toHaveBeenCalled();
    });
  });

  describe('crit header', () => {
    const withCrit = (crit: unknown) =>
      sign(goodClaims(), { alg: 'RS256', kid: KID, crit });

    it.each<[string, unknown]>([
      ['a string array', ['exp']],
      ['an array naming an unknown extension', ['synthetic-extension']],
      ['an empty array', []],
      ['a string', 'exp'],
      ['a number', 1],
      ['an object', {}],
      ['null', null],
      ['an array of non-strings', [1]],
    ])(
      'rejects crit that is %s, before any key lookup',
      async (_label, crit) => {
        const resolveKey = jest.fn();
        const v = verifier({ keyResolver: { resolveKey } });
        expect(await outcome(withCrit(crit), v)).toBe(
          invalid('unsupported_header'),
        );
        expect(resolveKey).not.toHaveBeenCalled();
      },
    );

    it('verifies a token without crit', async () => {
      const token = sign(goodClaims(), { alg: 'RS256', kid: KID });
      await expect(verifier().verify(token)).resolves.toMatchObject({
        sub: 'user-1',
      });
    });
  });

  describe('signature and algorithm', () => {
    it('rejects a tampered payload', async () => {
      const [h, , s] = sign(goodClaims()).split('.');
      const forged = b64({ ...goodClaims(), role: 'admin' });
      expect(await outcome(`${h}.${forged}.${s}`)).toBe(invalid('signature'));
    });
    it('rejects a tampered signature', async () => {
      const [h, p, s] = sign(goodClaims()).split('.');
      const flipped = (s.startsWith('A') ? 'B' : 'A') + s.slice(1);
      expect(await outcome(`${h}.${p}.${flipped}`)).toBe(invalid('signature'));
    });
    it('rejects a token signed by another key', async () => {
      const token = sign(goodClaims(), undefined, other.privateKey);
      expect(await outcome(token)).toBe(invalid('signature'));
    });
    it('rejects alg none (with and without a signature)', async () => {
      const input = `${b64({ alg: 'none', kid: KID })}.${b64(goodClaims())}`;
      for (const token of [`${input}.`, `${input}.abcdef`]) {
        expect(await outcome(token)).toBe(invalid('unsupported_algorithm'));
      }
    });
    it('rejects HS256 signed with the public key as secret (algorithm confusion)', async () => {
      const pem = publicKey.export({ type: 'spki', format: 'pem' });
      const input = `${b64({ alg: 'HS256', typ: 'JWT', kid: KID })}.${b64(goodClaims())}`;
      const mac = createHmac('sha256', pem).update(input).digest('base64url');
      expect(await outcome(`${input}.${mac}`)).toBe(
        invalid('unsupported_algorithm'),
      );
    });
    it.each(['RS384', 'RS512', 'PS256', 'ES256', 'rs256', undefined])(
      'rejects alg %p',
      async (alg) => {
        const token = sign(goodClaims(), { alg, kid: KID });
        expect(await outcome(token)).toBe(invalid('unsupported_algorithm'));
      },
    );
    it.each(['nope', undefined, '', 5])(
      'rejects kid %p as an unknown key',
      async (kid) => {
        const token = sign(goodClaims(), { alg: 'RS256', kid });
        expect(await outcome(token)).toBe(invalid('unknown_key'));
      },
    );
  });

  describe('missing and malformed', () => {
    it.each([undefined, null, '', 12, {}])(
      'missing token %p',
      async (token) => {
        expect(await outcome(token)).toBe('auth.token_missing/missing');
      },
    );
    const header = b64({ alg: 'RS256', kid: KID });
    it.each([
      ['one part', 'abc'],
      ['two parts', 'abc.def'],
      ['four parts', 'a.b.c.d'],
      ['empty header', `.${b64({})}.sig`],
      ['empty payload', `${header}..sig`],
      ['bad base64 header', `!!!.${b64(goodClaims())}.sig`],
      ['bad base64 payload', `${header}.@@@.sig`],
      ['bad base64 signature', `${header}.${b64(goodClaims())}.s+g=`],
      ['impossible base64 length', `${header}.${b64(goodClaims())}.abcde`],
      ['header is not JSON', `${b64('not json')}.${b64(goodClaims())}.sig`],
      ['payload is not JSON', `${header}.${b64('{oops')}.sig`],
      ['payload is not UTF-8', `${header}.gICA.sig`],
      ['payload is an array', `${header}.${b64([1])}.sig`],
      ['payload is null', `${header}.${b64('null')}.sig`],
      ['empty RS256 signature', `${header}.${b64(goodClaims())}.`],
      ['too long', 'a'.repeat(9000)],
    ])('malformed: %s', async (_name, token) => {
      expect(await outcome(token)).toBe(MALFORMED);
    });

    it('never throws anything but CaptureHttpError for garbage', async () => {
      const garbage: unknown[] = [
        [],
        ['a.b.c'],
        true,
        Symbol('x'),
        1n,
        () => 0,
        '.',
        '..',
        '...',
        '\u0000.\u0000.\u0000',
        '\u{1F600}.a.b',
        `${b64('{}')}.${b64('{}')}.AAAA`,
      ];
      for (const value of garbage) {
        await expect(verifier().verify(value)).rejects.toBeInstanceOf(
          CaptureHttpError,
        );
        await expect(
          verifier().verifyAuthorizationHeader(value),
        ).rejects.toBeInstanceOf(CaptureHttpError);
      }
    });
  });

  describe('Authorization header', () => {
    it.each(['Bearer', 'bearer', 'BEARER'])(
      'accepts the %s scheme',
      async (scheme) => {
        await expect(
          verifier().verifyAuthorizationHeader(
            `${scheme} ${sign(goodClaims())}`,
          ),
        ).resolves.toMatchObject({ sub: 'user-1' });
      },
    );
    it.each<[string, unknown]>([
      ['undefined', undefined],
      ['null', null],
      ['empty', ''],
      ['scheme only', 'Bearer'],
      ['scheme and space', 'Bearer '],
      ['Basic', 'Basic abc'],
      ['other scheme', 'Token abc'],
      ['no space', 'Bearerabc'],
      ['no scheme', 'abc.def.ghi'],
      ['array', ['Bearer abc']],
    ])('is missing for %s', (_label, value) => {
      expect(() => extractBearerToken(value)).toThrow(
        expect.objectContaining({ code: 'auth.token_missing' }),
      );
    });
    it('is malformed for a bearer value that is not a JWT', async () => {
      await expect(
        verifier().verifyAuthorizationHeader('Bearer a b'),
      ).rejects.toMatchObject({ code: 'auth.token_malformed' });
    });
  });
});

describe('InMemoryKeyResolver', () => {
  it('returns a key by kid and unknown_key otherwise', async () => {
    const resolver = new InMemoryKeyResolver({ a: publicKey });
    expect(await resolver.resolveKey('a')).not.toBe('unknown_key');
    expect(await resolver.resolveKey('b')).toBe('unknown_key');
  });
  it('keeps only the public part of a private key', async () => {
    const resolver = new InMemoryKeyResolver({ a: privateKey });
    expect(await resolver.resolveKey('a')).toHaveProperty('type', 'public');
  });
  it('rejects non-RSA and small RSA keys', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expect(() => new InMemoryKeyResolver({ a: ec.publicKey })).toThrow(
      TypeError,
    );
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 });
    expect(() => new InMemoryKeyResolver({ a: small.publicKey })).toThrow(
      TypeError,
    );
  });
});
