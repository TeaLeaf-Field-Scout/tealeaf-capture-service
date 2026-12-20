import type { AuthorizationDecision } from '../authorization/application/map-authorization-decision';
import { CaptureHttpError } from '../common/errors/error-body';
import { mapFrameworkError } from '../common/errors/map-framework-error';
import { reconcileObject } from '../object-claims/application/reconcile-object';
import { SyntheticObjectStorage } from '../infrastructure/storage/synthetic-storage';
import type {
  InMemoryCaller,
  InMemoryOperation,
  InMemoryRequest,
} from './domain/decide-in-memory-precedence';
import {
  type InMemoryAnswer,
  InMemoryObjectKeyNotClaimableError,
  InMemorySubmissionStore,
} from './infrastructure/in-memory-submission-store';

const CLIENT = '7f3b2c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const IMAGE = 'c2a4e6f8-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const OTHER_IMAGE = 'a1b2c3d4-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const HASH = 'a'.repeat(64);
const PAIR = { estateId: 'EST-000002', divisionId: 'DIV-000007' };
const OTHER_PAIR = { estateId: 'EST-000003', divisionId: 'DIV-000007' };
const USER = 'USR-000001';
const START = Date.parse('2026-01-15T10:00:00Z');
const DAY = 86_400_000;

const image = {
  clientImageId: IMAGE,
  contentType: 'image/jpeg',
  sizeBytes: 100,
  sha256: HASH,
};

const ALLOW: AuthorizationDecision = {
  outcome: 'allow',
  authorizationVersion: 1,
  evaluatedAt: '2026-01-15T10:00:00Z',
  validUntil: '2026-01-15T10:01:00Z',
};

const create = (extra: object = {}): InMemoryOperation => ({
  type: 'create',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  ...extra,
});
const replace = (extra: object = {}): InMemoryOperation => ({
  type: 'replace',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  generation: 1,
  expectedSubmissionVersion: 1,
  ...extra,
});
const upload = (extra: object = {}): InMemoryOperation => ({
  type: 'upload',
  clientId: CLIENT,
  clientImageId: IMAGE,
  generation: 1,
  manifestVersion: 1,
  sizeBytes: 100,
  sha256: HASH,
  contentCheck: 'passed',
  objectKey: 'key-1',
  ...extra,
});
const finalize = (extra: object = {}): InMemoryOperation => ({
  type: 'finalize',
  clientId: CLIENT,
  generation: 1,
  manifestVersion: 1,
  submissionVersion: 1,
  ...extra,
});
const read = (): InMemoryOperation => ({ type: 'read', clientId: CLIENT });

const request = (
  operation: InMemoryOperation,
  extra: Partial<InMemoryRequest> = {},
): InMemoryRequest => ({
  caller: { userId: USER },
  authorization: { decision: ALLOW, ...PAIR },
  operation,
  ...extra,
});

function setup() {
  const clock = { time: START };
  const store = new InMemorySubmissionStore({ now: () => clock.time });
  const run = (
    operation: InMemoryOperation,
    extra?: Partial<InMemoryRequest>,
  ) => store.execute(request(operation, extra));
  const fence = () => store.model(USER, CLIENT).fence;
  const expire = () => {
    clock.time += 7 * DAY;
    return store.expire(USER, CLIENT);
  };
  return { clock, store, run, fence, expire };
}

type Context = ReturnType<typeof setup>;

const STATES = ['evidence_pending', 'quarantined', 'expired', 'finalized'];

function inState(state: string): Context {
  const context = setup();
  context.run(create());
  if (state === 'quarantined') context.run(upload({ contentCheck: 'failed' }));
  if (state === 'expired') context.expire();
  if (state === 'finalized') {
    context.run(upload());
    context.run(finalize());
  }
  expect(context.fence()?.state).toBe(state);
  return context;
}

/** "200", "201", an error code, "failed" or "undecided:reason". */
function outcome(answer: InMemoryAnswer): string {
  if (answer.kind === 'accepted') return String(answer.status);
  if (answer.kind === 'rejected') return answer.error.code;
  if (answer.kind === 'failed') return 'failed';
  return `undecided:${answer.reason}`;
}

const receiptOf = (answer: InMemoryAnswer) => {
  if (answer.kind !== 'accepted') throw new Error(outcome(answer));
  return answer.receipt;
};

/** Holds each caller until released, to interleave callers deterministically. */
function gate() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { released, release };
}

describe('lifecycle', () => {
  it('creates, uploads and finalizes', () => {
    const { run, store } = setup();
    expect(receiptOf(run(create()))).toStrictEqual({
      clientId: CLIENT,
      state: 'evidence_pending',
      generation: 1,
      submissionVersion: 1,
      manifestVersion: 1,
      ...PAIR,
      images: [{ clientImageId: IMAGE, status: 'declared', imageId: null }],
      expiresAt: new Date(START + 7 * DAY).toISOString(),
      restartAllowed: false,
      observationId: null,
      revisionId: null,
    });
    expect(outcome(run(upload()))).toBe('200');
    const answer = run(finalize());
    expect(outcome(answer)).toBe('201');
    expect(receiptOf(answer)).toMatchObject({
      state: 'finalized',
      observationId: 'OBS-000001',
      revisionId: 'OBSR-000001-1',
      images: [{ status: 'validated', imageId: 'IMG-000001' }],
    });
    expect(store.claims.get('key-1')).toMatchObject({ finalized: true });
  });

  it('extends the expiry on accepted activity only', () => {
    const { run, clock, fence } = setup();
    run(create());
    clock.time += DAY;
    run(upload({ sha256: 'b'.repeat(64) }));
    run(read());
    expect(fence()?.expiresAt).toBe(START + 7 * DAY);
    run(replace());
    expect(fence()?.expiresAt).toBe(START + 8 * DAY);
    clock.time += DAY;
    run(upload());
    expect(fence()?.expiresAt).toBe(START + 9 * DAY);
  });

  it('expires only after the configured time without activity', () => {
    const { run, clock, store } = setup();
    run(create());
    clock.time += 7 * DAY - 1;
    expect(store.expire(USER, CLIENT)).toBe(false);
    clock.time += 1;
    expect(store.expire(USER, CLIENT)).toBe(true);
    expect(store.expire(USER, CLIENT)).toBe(false);
    expect(receiptOf(run(read()))).toMatchObject({
      state: 'expired',
      restartAllowed: true,
      images: [{ status: 'deleted' }],
    });
  });

  it('keeps unchanged photos and counts only real manifest changes', () => {
    const { run, fence, store } = setup();
    run(create());
    run(upload());
    expect(receiptOf(run(replace()))).toMatchObject({
      submissionVersion: 2,
      manifestVersion: 1,
      images: [{ status: 'validated' }],
    });
    const changed = replace({
      expectedSubmissionVersion: 2,
      images: [{ ...image, clientImageId: OTHER_IMAGE }],
    });
    expect(receiptOf(run(changed))).toMatchObject({
      submissionVersion: 3,
      manifestVersion: 2,
      images: [{ clientImageId: OTHER_IMAGE, status: 'declared' }],
    });
    expect(store.claims.get('key-1')?.kind).toBe('deletion');
    expect(fence()?.generation).toBe(1);
  });

  it('marks a superseded upload for deletion', () => {
    const { run, store } = setup();
    run(create());
    run(upload());
    run(upload({ objectKey: 'key-2' }));
    expect(store.claims.get('key-1')?.kind).toBe('deletion');
    expect(store.claims.get('key-2')?.kind).toBe('evidence');
  });

  it('fails internally on an unclaimable key and succeeds with a fresh one', () => {
    const { run, store, fence } = setup();
    run(create());
    run(upload());
    run(upload({ objectKey: 'key-2' }));
    const before = fence();
    // key-1 is marked for deletion, key-2 is already claimed.
    for (const objectKey of ['key-1', 'key-2']) {
      const answer = run(upload({ objectKey }));
      expect(answer).toMatchObject({ kind: 'failed' });
      const { error } = answer as { error: unknown };
      expect(error).toBeInstanceOf(InMemoryObjectKeyNotClaimableError);
      expect(mapFrameworkError(error)).toStrictEqual({
        code: 'internal_error',
        status: 500,
      });
    }
    expect(fence()).toBe(before);
    expect(store.model(USER, CLIENT).pending?.images[0].objectKey).toBe(
      'key-2',
    );
    expect(outcome(run(upload({ objectKey: 'key-3' })))).toBe('200');
  });
});

describe('rule 1: token', () => {
  it('answers the token error before anything else', () => {
    const { run } = inState('finalized');
    const answer = run(
      { type: 'read', clientId: 'not-a-uuid' },
      {
        caller: {
          tokenError: new CaptureHttpError('auth.token_expired'),
        },
      },
    );
    expect(outcome(answer)).toBe('auth.token_expired');
  });

  it('rejects a caller without a user', () => {
    const { run } = setup();
    expect(outcome(run(create(), { caller: {} as InMemoryCaller }))).toBe(
      'auth.token_missing',
    );
  });
});

describe('rule 2: minimal validity', () => {
  it.each<[string, InMemoryOperation]>([
    ['clientId', { type: 'read', clientId: 'abc' }],
    ['uppercase clientId', { type: 'read', clientId: CLIENT.toUpperCase() }],
    [
      'version 7 clientId',
      create({ clientId: '018f3b1e-7c3a-7a00-8000-000000000000' }),
    ],
    ['clientImageId', upload({ clientImageId: 'abc' })],
    ['estate id on create', create({ estateId: 'a b' })],
    ['division id on create', create({ divisionId: '' })],
  ])('rejects a bad %s before authorization', (_label, operation) => {
    const { run } = setup();
    const answer = run(operation, {
      authorization: {
        decision: new CaptureHttpError('auth.forbidden'),
        ...PAIR,
      },
    });
    expect(outcome(answer)).toBe('request_malformed');
  });
});

describe('rule 2: authorization before disclosure (tests 9, 13, 16, 17, 27)', () => {
  const deny = (code: 'auth.forbidden' | 'auth.forbidden_scope') =>
    ({ outcome: 'deny', error: new CaptureHttpError(code) }) as const;
  const decisions: [string, InMemoryRequest['authorization']['decision']][] = [
    ['auth.forbidden', deny('auth.forbidden')],
    ['auth.forbidden_scope', deny('auth.forbidden_scope')],
    [
      'auth.unavailable',
      {
        outcome: 'unavailable',
        error: new CaptureHttpError('auth.unavailable'),
      },
    ],
    ['auth.unavailable', { outcome: 'stale', reason: 'max_age' }],
    ['auth.session_invalid', new CaptureHttpError('auth.session_invalid')],
    ['auth.device_revoked', new CaptureHttpError('auth.device_revoked')],
  ];
  const operations = [
    create(),
    replace(),
    upload({ objectKey: 'key-9' }),
    finalize(),
    read(),
  ];

  it.each(decisions)(
    'answers only %s whatever exists, and changes nothing',
    (code, decision) => {
      const contexts = [setup(), ...STATES.map(inState)];
      for (const { run, fence } of contexts) {
        const before = fence();
        for (const operation of operations) {
          const answer = run(operation, {
            authorization: { decision, ...PAIR },
          });
          expect(outcome(answer)).toBe(code);
          expect(answer).not.toHaveProperty('receipt');
          expect((answer as { error: CaptureHttpError }).error.details).toBe(
            undefined,
          );
        }
        expect(fence()).toBe(before);
      }
    },
  );

  it('treats an ALLOW for another pair than the stored one as unavailable', () => {
    const { run } = inState('finalized');
    for (const operation of operations) {
      const answer = run(operation, {
        authorization: { decision: ALLOW, ...OTHER_PAIR },
      });
      expect(outcome(answer)).toBe('auth.unavailable');
    }
  });

  it('requires the requested pair for a new clientId', () => {
    const { run, fence } = setup();
    const answer = run(create(), {
      authorization: { decision: ALLOW, ...OTHER_PAIR },
    });
    expect(outcome(answer)).toBe('auth.unavailable');
    expect(fence()).toBeUndefined();
  });

  it("masks another user's record as not found", () => {
    const { run } = inState('evidence_pending');
    const answer = run(read(), { caller: { userId: 'USR-000002' } });
    expect(outcome(answer)).toBe('not_found');
  });
});

describe('rule 3: request shape', () => {
  it.each<[string, InMemoryOperation]>([
    [
      'a create with only a submission version',
      create({ expectedSubmissionVersion: 1 }),
    ],
    [
      'a replace without a version',
      replace({ expectedSubmissionVersion: undefined }),
    ],
    ['a zero generation', upload({ generation: 0 })],
    ['a fractional manifest version', finalize({ manifestVersion: 1.5 })],
    ['a bad hash', create({ images: [{ ...image, sha256: 'abc' }] })],
    [
      'a bad image id in the body',
      create({ images: [{ ...image, clientImageId: 'x' }] }),
    ],
    ['a sparse image list', create({ images: [undefined] })],
  ])('rejects %s ahead of the record rules', (_label, operation) => {
    const { run } = inState('finalized');
    expect(outcome(run(operation))).toBe('request_malformed');
  });

  it.each(['payload_too_large', 'unsupported_media_type'] as const)(
    'passes on %s from the HTTP layer',
    (code) => {
      const { run } = inState('expired');
      const shapeError = new CaptureHttpError(code);
      expect(outcome(run(upload({ shapeError })))).toBe(code);
    },
  );
});

describe('rule 5: record', () => {
  it.each([replace(), upload(), finalize(), read()])(
    'answers not_found for $type without a fence',
    (operation) => {
      const { run, fence } = setup();
      expect(outcome(run(operation))).toBe('not_found');
      expect(fence()).toBeUndefined();
    },
  );
});

describe('rule 6: finalized is permanent (test 10)', () => {
  it.each([create(), replace(), upload()])(
    'rejects $type and changes nothing',
    (operation) => {
      const { run, fence, store } = inState('finalized');
      const before = fence();
      store.cleanUpIdempotencyEntries();
      expect(outcome(run(operation))).toBe('submission_already_finalized');
      expect(fence()).toBe(before);
    },
  );

  it('returns the same ids to a repeated finalize, even with old versions', () => {
    const { run } = inState('finalized');
    const answer = run(finalize({ generation: 9, submissionVersion: 9 }));
    expect(outcome(answer)).toBe('200');
    expect(receiptOf(answer)).toMatchObject({
      observationId: 'OBS-000001',
      images: [{ imageId: 'IMG-000001' }],
    });
  });

  it('never expires or deletes a finalized submission', () => {
    const { expire, store, fence } = inState('finalized');
    expect(expire()).toBe(false);
    expect(store.deleteTombstone(USER, CLIENT)).toBe(false);
    expect(fence()?.state).toBe('finalized');
    expect(store.claims.invalidateEvidence('key-1')).toBe('refused_finalized');
  });
});

describe('rule 7: expired', () => {
  it.each([replace(), upload(), finalize()])(
    'answers 410 to $type, ahead of stale versions',
    (operation) => {
      const { run } = inState('expired');
      for (const variant of [operation, { ...operation, generation: 5 }]) {
        const answer = run(variant as InMemoryOperation);
        expect(answer).toMatchObject({
          error: {
            code: 'submission_expired',
            details: { restartAllowed: true },
          },
        });
      }
    },
  );

  it('answers a fresh PUT without generation with 409, never a restart', () => {
    const { run, fence } = inState('expired');
    expect(run(create())).toMatchObject({
      error: {
        code: 'submission_generation_stale',
        details: { clientId: CLIENT, restartAllowed: true },
      },
    });
    expect(fence()).toMatchObject({ state: 'expired', generation: 1 });
  });
});

describe('test 49: PUT without generation on an existing record', () => {
  const pairs = [
    ['the same pair', PAIR],
    ['another pair', OTHER_PAIR],
  ] as const;

  it.each(STATES.flatMap((state) => pairs.map((p) => [state, ...p] as const)))(
    'answers 409 in state %s with %s and overwrites nothing',
    (state, _label, pair) => {
      const { run, store } = inState(state);
      const before = store.model(USER, CLIENT);
      const operation = create({
        ...pair,
        images: [{ ...image, sizeBytes: 5 }],
      });
      // Authorized for the stored pair, as rule 2 asks when the record exists.
      const answer = run(operation);
      expect(outcome(answer)).toBe(
        state === 'finalized'
          ? 'submission_already_finalized'
          : 'submission_generation_stale',
      );
      expect(store.model(USER, CLIENT)).toStrictEqual(before);
    },
  );
});

describe('rules 8 to 10: versions', () => {
  it.each([replace(), upload(), finalize()])(
    'rule 8: $type with a stale generation (test 5)',
    (operation) => {
      const { run } = inState('evidence_pending');
      const stale = { ...operation, generation: 2, manifestVersion: 9 };
      expect(outcome(run(stale as InMemoryOperation))).toBe(
        'submission_generation_stale',
      );
    },
  );

  it.each([
    upload({ manifestVersion: 2 }),
    finalize({ manifestVersion: 2, submissionVersion: 9 }),
  ])('rule 9: stale manifest version on $type (test 2)', (operation) => {
    const { run } = inState('evidence_pending');
    expect(outcome(run(operation))).toBe('manifest_changed');
  });

  it.each([
    replace({ expectedSubmissionVersion: 2, ...OTHER_PAIR }),
    finalize({ submissionVersion: 2 }),
  ])('rule 10: stale submission version on $type (test 12)', (operation) => {
    const { run, fence } = inState('evidence_pending');
    const before = fence();
    expect(outcome(run(operation))).toBe('submission_version_conflict');
    expect(fence()).toBe(before);
  });
});

describe('rule 11: quarantine', () => {
  it('quarantines on a failed content check only', () => {
    const { run, fence } = setup();
    run(create());
    expect(outcome(run(upload({ contentCheck: 'failed' })))).toBe(
      'submission_quarantined',
    );
    expect(fence()?.state).toBe('quarantined');
  });

  it.each([upload(), finalize()])('blocks $type', (operation) => {
    const { run, fence } = inState('quarantined');
    const before = fence();
    expect(outcome(run(operation))).toBe('submission_quarantined');
    expect(fence()).toBe(before);
  });

  it('leaves replacement recovery undecided', () => {
    const { run, fence } = inState('quarantined');
    const before = fence();
    expect(outcome(run(replace()))).toBe('undecided:replace_while_quarantined');
    expect(fence()).toBe(before);
  });
});

describe('rule 12: business rules', () => {
  it('keeps the estate and division immutable', () => {
    const { run } = inState('evidence_pending');
    expect(outcome(run(replace(OTHER_PAIR)))).toBe('capture_context_immutable');
  });

  it.each([[[]], [[image, { ...image, clientImageId: OTHER_IMAGE }]]])(
    'checks the photo count of %p',
    (images) => {
      const { run, fence } = setup();
      expect(outcome(run(create({ images })))).toBe('photo_count_out_of_range');
      expect(fence()).toBeUndefined();
    },
  );

  it.each([{ sha256: 'b'.repeat(64) }, { sizeBytes: 99 }])(
    'rejects an upload with %p and keeps the state',
    (change) => {
      const { run, fence } = inState('evidence_pending');
      const before = fence();
      expect(outcome(run(upload({ ...change, contentCheck: 'failed' })))).toBe(
        'image_hash_mismatch',
      );
      expect(fence()).toBe(before);
    },
  );

  it('refuses to finalize with a photo missing', () => {
    const { run } = inState('evidence_pending');
    expect(outcome(run(finalize()))).toBe('submission_incomplete');
  });

  it.each(['evidence_pending', 'quarantined'])(
    'answers not_found to an upload of an undeclared image in state %s',
    (state) => {
      const { run, fence } = inState(state);
      const before = fence();
      expect(outcome(run(upload({ clientImageId: OTHER_IMAGE })))).toBe(
        'not_found',
      );
      expect(fence()).toBe(before);
    },
  );

  it('answers validation_failed to duplicate image ids', () => {
    const store = new InMemorySubmissionStore({
      now: () => START,
      photoLimits: { minPerObservation: 1, maxPerObservation: 2 },
    });
    const answer = store.execute(request(create({ images: [image, image] })));
    expect(outcome(answer)).toBe('validation_failed');
    expect(store.model(USER, CLIENT).fence).toBeUndefined();
  });

  it('puts the safe details of the spec on its errors', () => {
    const { run } = inState('evidence_pending');
    const details = (operation: InMemoryOperation) =>
      (run(operation) as { error: CaptureHttpError }).error.details;
    expect(details(upload({ generation: 2 }))).toStrictEqual({
      clientId: CLIENT,
      currentGeneration: 1,
    });
    expect(details(finalize({ submissionVersion: 2 }))).toStrictEqual({
      currentSubmissionVersion: 1,
    });
    expect(details(upload({ sizeBytes: 1 }))).toStrictEqual({
      clientImageId: IMAGE,
    });
  });
});

describe('fence survives cleanup (test 18)', () => {
  it('is untouched by tombstone, idempotency and object cleanup', async () => {
    const { run, fence, expire, store } = setup();
    run(create());
    run(upload());
    expire();
    const before = fence();

    const storage = new SyntheticObjectStorage();
    await storage.putObject({
      key: 'key-1',
      body: Buffer.from('synthetic'),
      contentType: 'image/jpeg',
    });
    await expect(
      reconcileObject(store.claims, storage, 'key-1'),
    ).resolves.toMatchObject({ outcome: 'deleted' });
    expect(fence()).toBe(before);

    store.rememberIdempotencyKey('synthetic-idempotency-key');
    expect(store.cleanUpIdempotencyEntries()).toBe(1);
    expect(fence()).toBe(before);

    expect(store.deleteTombstone(USER, CLIENT)).toBe(true);
    expect(fence()).toBe(before);
    expect(store.model(USER, CLIENT).pending).toBeUndefined();

    expect(receiptOf(run(read()))).toMatchObject({
      state: 'expired',
      generation: 1,
      images: [],
      restartAllowed: true,
    });
    expect(outcome(run(create()))).toBe('submission_generation_stale');
    expect(outcome(run(upload({ objectKey: 'key-9' })))).toBe(
      'submission_expired',
    );
    expect(fence()).toBe(before);
  });

  it('deletes only an expired row as a tombstone', () => {
    const { store } = inState('evidence_pending');
    expect(store.deleteTombstone(USER, CLIENT)).toBe(false);
  });
});

describe('test 42 (and 26): two initial creates for one clientId at once', () => {
  // Idempotency keys are not an input to this model, so the "stored answer" that the same
  // key would get is not covered here: the loser is answered as a different key.
  it.each([
    ['first', 'the same pair', PAIR],
    ['second', 'the same pair', PAIR],
    ['first', 'different pairs', OTHER_PAIR],
    ['second', 'different pairs', OTHER_PAIR],
  ] as const)(
    'gives 201 to the %s caller and 409 to the other, with %s',
    async (winner, _label, secondPair) => {
      const { run, fence } = setup();
      const pairs = { first: PAIR, second: secondPair };
      const gates = { first: gate(), second: gate() };
      const call = async (name: 'first' | 'second') => {
        // Each was authorized for its own requested pair while no record existed.
        const authorization = { decision: ALLOW, ...pairs[name] };
        await gates[name].released;
        return run(create(pairs[name]), { authorization });
      };
      const calls = { first: call('first'), second: call('second') };
      const loser = winner === 'first' ? 'second' : 'first';

      gates[winner].release();
      expect(outcome(await calls[winner])).toBe('201');
      const before = fence();
      gates[loser].release();
      const answer = await calls[loser];

      expect(outcome(answer)).toBe('submission_generation_stale');
      if (secondPair === OTHER_PAIR) {
        expect(
          (answer as { error: CaptureHttpError }).error.details,
        ).toStrictEqual({ clientId: CLIENT });
      }
      expect(fence()).toBe(before);
      expect(fence()).toMatchObject({ ...pairs[winner], generation: 1 });
    },
  );
});

describe('rule 2: pair semantics', () => {
  it('needs the stored pair evaluated to replace, then compares the requested one', () => {
    const { run } = inState('evidence_pending');
    const evaluatedRequested = run(replace(OTHER_PAIR), {
      authorization: { decision: ALLOW, ...OTHER_PAIR },
    });
    expect(outcome(evaluatedRequested)).toBe('auth.unavailable');
    expect(outcome(run(replace(OTHER_PAIR)))).toBe('capture_context_immutable');
  });

  it('needs the requested pair evaluated when there is no record', () => {
    const { run } = setup();
    const authorization = { decision: ALLOW, ...OTHER_PAIR };
    expect(outcome(run(replace(), { authorization }))).toBe('auth.unavailable');
    expect(outcome(run(replace()))).toBe('not_found');
  });

  it('gives a second create for a third pair no way in', () => {
    const { run } = inState('evidence_pending');
    const answer = run(create(OTHER_PAIR), {
      authorization: {
        decision: ALLOW,
        estateId: 'EST-000009',
        divisionId: 'DIV-000009',
      },
    });
    expect(outcome(answer)).toBe('auth.unavailable');
  });
});

describe('lazy expiry, before any sweep', () => {
  const lapsed = (state = 'evidence_pending', offset = 0) => {
    const context = inState(state);
    context.clock.time += 7 * DAY + offset;
    return context;
  };

  it.each(['evidence_pending', 'quarantined'])(
    'answers 410 to writes on a lapsed %s record',
    (state) => {
      const { run } = lapsed(state);
      for (const operation of [replace(), upload(), finalize()]) {
        expect(outcome(run(operation))).toBe('submission_expired');
      }
      expect(run(create())).toMatchObject({
        error: {
          code: 'submission_generation_stale',
          details: {
            state: 'expired',
            restartAllowed: true,
            currentGeneration: 1,
          },
        },
      });
    },
  );

  it('is still live one millisecond before expiresAt', () => {
    const { run, store } = lapsed('evidence_pending', -1);
    expect(store.expire(USER, CLIENT)).toBe(false);
    expect(outcome(run(upload()))).toBe('200');
  });

  it('shows the record as expired on reads, and stores it only on the sweep', () => {
    const context = setup();
    context.run(create());
    context.run(upload());
    context.clock.time += 7 * DAY;
    const { run, store } = context;

    expect(receiptOf(run(read()))).toMatchObject({
      state: 'expired',
      restartAllowed: true,
      images: [{ status: 'deleted' }],
    });
    expect(store.model(USER, CLIENT).fence?.state).toBe('expired');
    expect(store.claims.get('key-1')?.kind).toBe('evidence');
    expect(store.deleteTombstone(USER, CLIENT)).toBe(false);

    expect(store.expire(USER, CLIENT)).toBe(true);
    expect(store.claims.get('key-1')?.kind).toBe('deletion');
    expect(store.deleteTombstone(USER, CLIENT)).toBe(true);
    expect(outcome(run(upload()))).toBe('submission_expired');
  });

  it('never treats finalized evidence as lapsed', () => {
    const { run } = lapsed('finalized');
    expect(receiptOf(run(read())).state).toBe('finalized');
    expect(outcome(run(finalize()))).toBe('200');
  });
});

describe('garbage input', () => {
  const garbage: unknown[] = [
    undefined,
    null,
    0,
    'x',
    true,
    [],
    {},
    { type: 'nope', clientId: CLIENT },
    {
      get clientId(): string {
        throw new Error('hostile');
      },
    },
    { ...create(), images: [null] },
    { ...create(), images: 'x' },
  ];

  it('is answered with a CaptureHttpError and never throws', () => {
    const { store, fence } = setup();
    for (const value of garbage) {
      for (const part of ['caller', 'authorization', 'operation']) {
        const input = { ...request(create()), [part]: value };
        let answer: InMemoryAnswer | undefined;
        try {
          answer = store.execute(input as InMemoryRequest);
        } catch (error) {
          expect(error).toBeInstanceOf(CaptureHttpError);
          continue;
        }
        expect(answer).toMatchObject({ kind: 'rejected' });
        expect((answer as { error: unknown }).error).toBeInstanceOf(
          CaptureHttpError,
        );
      }
    }
    expect(fence()).toBeUndefined();
  });

  it('rejects a wholly unusable request or ids of the wrong type', () => {
    const { store } = setup();
    const inputs: unknown[] = [
      null,
      undefined,
      {},
      { ...request(create()), caller: { userId: 1n } },
      { ...request(create()), operation: { ...create(), clientId: 1n } },
    ];
    for (const input of inputs) {
      expect(store.execute(input as InMemoryRequest)).toMatchObject({
        kind: 'rejected',
      });
    }
  });
});
