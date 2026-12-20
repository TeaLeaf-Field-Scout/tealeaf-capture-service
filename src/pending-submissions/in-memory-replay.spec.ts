import type { AuthorizationDecision } from '../authorization/application/map-authorization-decision';
import { CaptureHttpError } from '../common/errors/error-body';
import type {
  InMemoryOperation,
  InMemoryRequest,
} from './domain/decide-in-memory-precedence';
import {
  type InMemoryAnswer,
  type InMemoryReservation,
  type InMemorySubmissionConfig,
  InMemorySubmissionStore,
} from './infrastructure/in-memory-submission-store';

const CLIENT = '7f3b2c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const IMAGE = 'c2a4e6f8-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const OTHER_IMAGE = 'a1b2c3d4-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const PAIR = { estateId: 'EST-000002', divisionId: 'DIV-000007' };
const OTHER_PAIR = { estateId: 'EST-000003', divisionId: 'DIV-000007' };
const USER = 'USR-000001';
const START = Date.parse('2026-01-15T10:00:00Z');
const DAY = 86_400_000;

/** Synthetic Idempotency-Keys. */
const key = (n: number) =>
  `3b1f0c52-9d7a-4c1e-b6a2-${String(n).padStart(12, '0')}`;

const image = {
  clientImageId: IMAGE,
  contentType: 'image/jpeg',
  sizeBytes: 100,
  sha256: HASH,
};
const replacement = {
  ...image,
  clientImageId: OTHER_IMAGE,
  sha256: OTHER_HASH,
};

const ALLOW: AuthorizationDecision = {
  outcome: 'allow',
  authorizationVersion: 1,
  evaluatedAt: '2026-01-15T10:00:00Z',
  validUntil: '2026-01-15T10:01:00Z',
};
const REVOKED: AuthorizationDecision = {
  outcome: 'deny',
  error: new CaptureHttpError('auth.forbidden'),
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
  declared: { contentType: 'image/jpeg', sizeBytes: 100, sha256: HASH },
  ...extra,
});
const uploadReplacement = (extra: object = {}): InMemoryOperation =>
  upload({
    clientImageId: OTHER_IMAGE,
    manifestVersion: 2,
    sha256: OTHER_HASH,
    declared: { contentType: 'image/jpeg', sizeBytes: 100, sha256: OTHER_HASH },
    objectKey: 'key-2',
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
const restart = (extra: object = {}): InMemoryOperation => ({
  type: 'restart',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  expectedExpiredGeneration: 1,
  ...extra,
});

const request = (
  operation: InMemoryOperation,
  n: number,
  extra: Partial<InMemoryRequest> = {},
): InMemoryRequest => ({
  caller: { userId: USER },
  authorization: { decision: ALLOW, ...PAIR },
  operation,
  idempotencyKey: key(n),
  ...extra,
});

function setup(config: Partial<InMemorySubmissionConfig> = {}) {
  const clock = { time: START };
  const store = new InMemorySubmissionStore({
    now: () => clock.time,
    ...config,
  });
  const send = (
    operation: InMemoryOperation,
    n: number,
    extra?: Partial<InMemoryRequest>,
  ) => store.submit(request(operation, n, extra));
  const begin = (operation: InMemoryOperation, n: number) =>
    store.begin(request(operation, n));
  const fence = () => store.model(USER, CLIENT).fence;
  const lapse = () => (clock.time += 7 * DAY);
  const sweep = () => {
    lapse();
    return store.expire(USER, CLIENT);
  };
  return { clock, store, send, begin, fence, lapse, sweep };
}

/** "200", "201", an error code, "failed" or "reserved". */
function outcome(answer: InMemoryAnswer | InMemoryReservation): string {
  if (answer.kind === 'accepted') return String(answer.status);
  if (answer.kind === 'rejected') return answer.error.code;
  return answer.kind;
}

const reservation = (
  answer: InMemoryAnswer | InMemoryReservation,
): InMemoryReservation => {
  if (answer.kind !== 'reserved') throw new Error(outcome(answer));
  return answer;
};
const receiptOf = (answer: InMemoryAnswer) => {
  if (answer.kind !== 'accepted') throw new Error(outcome(answer));
  return answer.receipt;
};
const errorOf = (answer: InMemoryAnswer) => {
  if (answer.kind !== 'rejected') throw new Error(outcome(answer));
  return answer.error;
};

/** Same helper as in the A6a spec: holds a caller until released. */
function gate() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { released, release };
}

/** Starts both callers, then commits them in the given order. */
async function race(
  first: () => InMemoryAnswer | InMemoryReservation,
  second: () => InMemoryAnswer | InMemoryReservation,
  winner: 'first' | 'second',
) {
  const gates = { first: gate(), second: gate() };
  const starts = { first, second };
  const call = async (name: 'first' | 'second') => {
    const started = starts[name]();
    await gates[name].released;
    return started.kind === 'reserved' ? started.complete() : started;
  };
  const calls = { first: call('first'), second: call('second') };
  const loser = winner === 'first' ? 'second' : 'first';
  gates[winner].release();
  const won = await calls[winner];
  gates[loser].release();
  return { won, lost: await calls[loser] };
}

const ORDERS = ['first', 'second'] as const;

function quarantined(config?: Partial<InMemorySubmissionConfig>) {
  const context = setup(config);
  context.send(create(), 1);
  context.send(upload({ contentCheck: 'failed' }), 2);
  expect(context.fence()?.state).toBe('quarantined');
  return context;
}

function finalized() {
  const context = setup();
  context.send(create(), 1);
  context.send(upload(), 2);
  context.send(finalize(), 3);
  expect(context.fence()?.state).toBe('finalized');
  return context;
}

describe('test 1: a repeated create with the same key', () => {
  it('returns the first answer and changes nothing', () => {
    const { send, fence, clock } = setup();
    const first = send(create(), 1);
    const before = fence();
    clock.time += DAY;
    const again = send(create(), 1);
    expect(outcome(again)).toBe('201');
    expect(receiptOf(again)).toBe(receiptOf(first));
    expect(fence()).toBe(before);
  });

  it('is decided before the initial-create-only rule, which takes new keys', () => {
    const { send } = setup();
    send(create(), 1);
    expect(outcome(send(create(), 2))).toBe('submission_generation_stale');
    expect(outcome(send(create(), 1))).toBe('201');
  });
});

describe('rule 4: the key and its fingerprint', () => {
  it.each<[string, InMemoryOperation]>([
    ['other images', create({ images: [{ ...image, sizeBytes: 5 }] })],
    ['other metadata', create({ metadata: { notes: 'changed' } })],
    ['a replace', replace()],
  ])('answers idempotency_key_reused to %s', (_label, operation) => {
    const { send, fence } = setup();
    send(create(), 1);
    const before = fence();
    expect(outcome(send(operation, 1))).toBe('idempotency_key_reused');
    expect(fence()).toBe(before);
  });

  it('scopes a key to the operation and the user', () => {
    const { send } = setup();
    send(create(), 1);
    expect(outcome(send(upload(), 1))).toBe('200');
    const other = send(create(), 1, { caller: { userId: 'USR-000002' } });
    expect(outcome(other)).toBe('201');
  });

  it.each([
    undefined,
    '',
    'too-short',
    'a'.repeat(129),
    'not a valid key at all',
  ])('rejects the key %p', (idempotencyKey) => {
    const { send, fence } = setup();
    const answer = send(create(), 1, { idempotencyKey });
    expect(outcome(answer)).toBe('request_malformed');
    expect(fence()).toBeUndefined();
  });

  it('accepts a key that is not a UUID, and compares it exactly', () => {
    const { send } = setup();
    const idempotencyKey = 'Mobile.key_0001-A';
    send(create(), 1, { idempotencyKey });
    expect(outcome(send(create(), 1, { idempotencyKey }))).toBe('201');
    const otherCase = { idempotencyKey: idempotencyKey.toLowerCase() };
    expect(outcome(send(create(), 1, otherCase))).toBe(
      'submission_generation_stale',
    );
  });

  it.each([
    ['X-Generation', { generation: 2 }],
    ['X-Manifest-Version', { manifestVersion: 2 }],
  ])('answers idempotency_key_reused to another %s', (_label, header) => {
    const { send, fence } = setup();
    send(create(), 1);
    send(upload(), 2);
    const before = fence();
    expect(outcome(send(upload(header), 2))).toBe('idempotency_key_reused');
    expect(fence()).toBe(before);
    expect(outcome(send(upload(), 2))).toBe('200');
  });

  it('rejects a keyed upload without its declared headers', () => {
    const { send } = setup();
    send(create(), 1);
    expect(outcome(send(upload({ declared: undefined }), 2))).toBe(
      'request_malformed',
    );
  });

  it('keeps no failure, but still binds the key to its request', () => {
    const { send, store } = setup();
    send(create(), 1);
    // Wrong bytes: the same key may upload again.
    expect(outcome(send(upload({ sizeBytes: 99 }), 2))).toBe(
      'image_hash_mismatch',
    );
    const changed = upload({
      declared: { contentType: 'image/png', sizeBytes: 100, sha256: HASH },
    });
    expect(outcome(send(changed, 2))).toBe('idempotency_key_reused');
    expect(outcome(send(upload(), 2))).toBe('200');
    expect(store.claims.get('key-1')?.kind).toBe('evidence');
  });

  it('forgets a key after the retention time', () => {
    const { send, clock } = setup({ expiryMs: 100 * DAY });
    send(create(), 1);
    clock.time += 14 * DAY - 1;
    expect(outcome(send(create(), 1))).toBe('201');
    clock.time += 1;
    expect(outcome(send(create(), 1))).toBe('submission_generation_stale');
  });

  it('takes a configured retention', () => {
    const { send, clock } = setup({ retentionMs: DAY });
    send(create(), 1);
    clock.time += DAY;
    expect(outcome(send(create(), 1))).toBe('submission_generation_stale');
  });
});

describe('reservations and leases', () => {
  it.each([
    ['a JSON write', create(), 30_000],
    ['an upload', upload(), 120_000],
  ])('holds %s for its lease', (_label, operation, lease) => {
    const { send, begin, clock } = setup();
    if (operation.type === 'upload') send(create(), 1);
    const held = reservation(begin(operation, 2));
    clock.time += lease - 1;
    expect(outcome(begin(operation, 2))).toBe('request_in_progress');
    clock.time += 1;
    const taken = reservation(begin(operation, 2));
    expect(taken.ownerEpoch).toBeGreaterThan(held.ownerEpoch);
  });

  it('takes configured leases', () => {
    const { begin, clock } = setup({ leaseMs: 10 });
    reservation(begin(create(), 1));
    clock.time += 10;
    expect(outcome(begin(create(), 1))).toBe('reserved');
  });

  it('lets an owner commit after its lease if nobody took over', () => {
    const { begin, clock } = setup();
    const held = reservation(begin(create(), 1));
    clock.time += 60_000;
    expect(outcome(held.complete())).toBe('201');
  });

  it('works once', () => {
    const { begin, fence } = setup();
    const held = reservation(begin(create(), 1));
    held.complete();
    const before = fence();
    expect(outcome(held.complete())).toBe('request_in_progress');
    expect(fence()).toBe(before);
  });

  it('test 40: after a takeover the old owner cannot store or attach', () => {
    const { send, begin, clock, store, fence } = setup();
    send(create(), 1);
    const old = reservation(begin(upload({ objectKey: 'attempt-1' }), 2));
    clock.time += 120_000;
    const taken = reservation(begin(upload({ objectKey: 'attempt-2' }), 2));
    const before = fence();

    expect(outcome(old.complete())).toBe('request_in_progress');
    expect(store.claims.get('attempt-1')).toBeUndefined();
    expect(fence()).toBe(before);
    expect(outcome(begin(upload(), 2))).toBe('request_in_progress');

    expect(outcome(taken.complete())).toBe('200');
    expect(outcome(old.complete())).toBe('request_in_progress');
    expect(store.claims.get('attempt-1')).toBeUndefined();
    expect(store.model(USER, CLIENT).pending?.images[0].objectKey).toBe(
      'attempt-2',
    );
  });

  it('rechecks the record when the reserved work commits', () => {
    const { send, begin, store } = setup();
    send(create(), 1);
    const held = reservation(begin(upload(), 2));
    send(replace({ images: [replacement] }), 3);
    expect(outcome(held.complete())).toBe('manifest_changed');
    expect(store.claims.get('key-1')).toBeUndefined();
  });
});

describe('test 8: a denial', () => {
  it.each<[string, InMemoryOperation]>([
    ['create', create()],
    ['replace', replace()],
    ['a failing upload', upload({ contentCheck: 'failed' })],
    ['finalize', finalize()],
    ['restart', restart()],
  ])('of %s leaves the submission untouched', (_label, operation) => {
    const { send, fence, store } = setup();
    send(create(), 1);
    const before = fence();
    const denied = { authorization: { decision: REVOKED, ...PAIR } };
    expect(outcome(send(operation, 9, denied))).toBe('auth.forbidden');
    expect(fence()).toBe(before);
    expect(fence()?.state).toBe('evidence_pending');
    expect(store.model(USER, CLIENT).quarantined).toStrictEqual([]);
    // Nothing was reserved: the key is still free.
    expect(outcome(send(operation, 9))).not.toBe('request_in_progress');
  });
});

describe('tests 20 and 28: replay after authorization was removed', () => {
  const denied = { authorization: { decision: REVOKED, ...PAIR } };

  it.each<[string, InMemoryOperation, number]>([
    ['create', create(), 1],
    ['upload', upload(), 2],
    ['finalize', finalize(), 3],
  ])('denies the %s key and returns no stored answer', (_label, op, n) => {
    const { send } = finalized();
    const answer = send(op, n, denied);
    expect(outcome(answer)).toBe('auth.forbidden');
    expect(answer).not.toHaveProperty('receipt');
    expect(errorOf(answer).details).toBeUndefined();
  });
});

describe('test 19 and 53: replay of an expired create', () => {
  it.each(['lapsed', 'swept'])('answers 410 when the record is %s', (how) => {
    const { send, lapse, sweep } = setup();
    send(create(), 1);
    if (how === 'lapsed') lapse();
    else sweep();
    const answer = send(create(), 1);
    expect(errorOf(answer)).toMatchObject({
      code: 'submission_expired',
      details: { restartAllowed: true },
    });
  });

  it('answers a fresh PUT with 409 and creates nothing', () => {
    const { send, sweep, fence } = setup();
    send(create(), 1);
    sweep();
    const before = fence();
    expect(errorOf(send(create(), 2))).toMatchObject({
      code: 'submission_generation_stale',
      details: { restartAllowed: true },
    });
    expect(fence()).toBe(before);
    expect(fence()?.generation).toBe(1);
  });

  it.each<[string, InMemoryOperation, number]>([
    ['replace', replace(), 2],
    ['upload', upload({ manifestVersion: 1 }), 3],
  ])('answers 410 to the replay of a stored %s', (_label, operation, n) => {
    const { send, sweep } = setup();
    send(create(), 1);
    send(replace(), 2);
    send(upload(), 3);
    sweep();
    expect(outcome(send(operation, n))).toBe('submission_expired');
  });
});

describe('test 34: a create or replace key replayed after a change', () => {
  const replayed = replace({ metadata: { notes: 'first replacement' } });
  const changes: [string, (c: ReturnType<typeof setup>) => void, string][] = [
    [
      'a later replacement',
      ({ send }) => void send(replace({ expectedSubmissionVersion: 2 }), 5),
      'submission_version_conflict',
    ],
    [
      'a manifest change',
      ({ send }) =>
        void send(
          replace({ expectedSubmissionVersion: 2, images: [replacement] }),
          5,
        ),
      'manifest_changed',
    ],
    [
      'a restart',
      ({ send, sweep }) => {
        sweep();
        send(restart(), 5);
      },
      'submission_generation_stale',
    ],
    [
      'finalization',
      ({ send }) => {
        send(upload(), 5);
        send(finalize({ submissionVersion: 2 }), 6);
      },
      'submission_already_finalized',
    ],
  ];

  it.each(changes)(
    'after %s answers the matching 409',
    (_label, change, code) => {
      const context = setup();
      context.send(create(), 1);
      context.send(replayed, 2);
      change(context);
      const before = context.fence();
      for (const [operation, n] of [
        [create(), 1],
        [replayed, 2],
      ] as const) {
        const answer = context.send(operation, n);
        // The create answer is already obsolete by its submission version.
        expect(answer).not.toHaveProperty('receipt');
        if (n === 2) expect(outcome(answer)).toBe(code);
      }
      expect(context.fence()).toBe(before);
    },
  );

  it.each(changes.slice(1))(
    'gives the create key the matching 409 after %s',
    (label, _change, code) => {
      const context = setup();
      context.send(create(), 1);
      if (label === 'a manifest change') {
        context.send(replace({ images: [replacement] }), 5);
      } else if (label === 'a restart') {
        context.sweep();
        context.send(restart(), 5);
      } else {
        context.send(upload(), 5);
        context.send(finalize(), 6);
      }
      expect(outcome(context.send(create(), 1))).toBe(code);
    },
  );
});

describe('test 35: a lost finalize answer', () => {
  it('replays the same ids with 200 and refuses the create key', () => {
    const { send } = setup();
    send(create(), 1);
    send(upload(), 2);
    const first = send(finalize(), 3);
    const again = send(finalize(), 3);
    expect([outcome(first), outcome(again)]).toStrictEqual(['201', '200']);
    expect(receiptOf(again)).toBe(receiptOf(first));
    expect(outcome(send(create(), 1))).toBe('submission_already_finalized');
    expect(outcome(send(upload(), 2))).toBe('submission_already_finalized');
  });
});

describe('test 42: two initial creates for one clientId at once', () => {
  it.each(ORDERS)('different keys, %s commits first', async (winner) => {
    const { begin, fence } = setup();
    const { won, lost } = await race(
      () => begin(create(), 1),
      () => begin(create(), 2),
      winner,
    );
    expect(outcome(won)).toBe('201');
    expect(outcome(lost)).toBe('submission_generation_stale');
    expect(fence()?.generation).toBe(1);
  });

  it('the same key: in progress while it runs, then the stored answer', () => {
    const { begin, send } = setup();
    const held = reservation(begin(create(), 1));
    expect(outcome(begin(create(), 1))).toBe('request_in_progress');
    const first = held.complete();
    expect(receiptOf(send(create(), 1))).toBe(receiptOf(first));
  });
});

describe('restart', () => {
  it('creates the next generation with its versions reset', () => {
    const { send, sweep, fence, store, clock } = setup();
    send(create(), 1);
    send(replace({ images: [replacement] }), 2);
    send(uploadReplacement(), 3);
    sweep();
    expect(receiptOf(send(restart(), 4))).toMatchObject({
      state: 'evidence_pending',
      generation: 2,
      submissionVersion: 1,
      manifestVersion: 1,
      images: [{ clientImageId: IMAGE, status: 'declared', imageId: null }],
      expiresAt: new Date(clock.time + 7 * DAY).toISOString(),
      restartAllowed: false,
    });
    expect(store.claims.get('key-2')?.kind).toBe('deletion');
    expect(fence()?.generation).toBe(2);
  });

  it('releases the old objects of a record that was never swept', () => {
    const { send, lapse, store } = setup();
    send(create(), 1);
    send(upload(), 2);
    lapse();
    expect(outcome(send(restart(), 3))).toBe('201');
    expect(store.claims.get('key-1')?.kind).toBe('deletion');
  });

  it.each<[string, InMemoryOperation, string]>([
    [
      'an obsolete generation',
      restart({ expectedExpiredGeneration: 2 }),
      'submission_generation_stale',
    ],
    ['another pair', restart(OTHER_PAIR), 'capture_context_immutable'],
    ['no photo', restart({ images: [] }), 'photo_count_out_of_range'],
    ['a generation field', restart({ generation: 1 }), 'request_malformed'],
    [
      'no expected generation',
      restart({ expectedExpiredGeneration: undefined }),
      'request_malformed',
    ],
  ])('refuses %s and changes nothing', (_label, operation, code) => {
    const { send, sweep, fence } = setup();
    send(create(), 1);
    sweep();
    const before = fence();
    expect(outcome(send(operation, 2))).toBe(code);
    expect(fence()).toBe(before);
  });

  it('refuses a live submission and an unknown clientId', () => {
    const { send } = setup();
    expect(outcome(send(restart(), 1))).toBe('not_found');
    send(create(), 2);
    expect(outcome(send(restart(), 3))).toBe('submission_generation_stale');
  });

  it('needs the stored pair evaluated', () => {
    const { send, sweep } = setup();
    send(create(), 1);
    sweep();
    const answer = send(restart(OTHER_PAIR), 2, {
      authorization: { decision: ALLOW, ...OTHER_PAIR },
    });
    expect(outcome(answer)).toBe('auth.unavailable');
  });

  it('test 45: works from the request alone after tombstone deletion', () => {
    const { send, sweep, store, fence } = setup();
    send(create(), 1);
    sweep();
    expect(store.deleteTombstone(USER, CLIENT)).toBe(true);
    expect(outcome(send(restart(OTHER_PAIR), 2))).toBe(
      'capture_context_immutable',
    );
    expect(fence()?.generation).toBe(1);
    expect(receiptOf(send(restart(), 3))).toMatchObject({
      generation: 2,
      ...PAIR,
      images: [{ status: 'declared' }],
    });
  });

  it('test 48: a finalized submission is never restarted', () => {
    const { send, fence, clock } = finalized();
    clock.time += 30 * DAY;
    const before = fence();
    expect(outcome(send(restart(), 4))).toBe('submission_already_finalized');
    expect(fence()).toBe(before);
  });

  it('test 51: replays the stored 201 after a lost answer, then goes stale', () => {
    const { send, sweep, fence } = setup();
    send(create(), 1);
    sweep();
    const first = send(restart(), 2);
    const again = send(restart(), 2);
    expect([outcome(first), outcome(again)]).toStrictEqual(['201', '201']);
    expect(receiptOf(again)).toBe(receiptOf(first));
    expect(fence()?.generation).toBe(2);

    send(replace({ generation: 2 }), 3);
    expect(outcome(send(restart(), 2))).toBe('submission_version_conflict');
    sweep();
    expect(outcome(send(restart(), 2))).toBe('submission_generation_stale');
    expect(fence()?.generation).toBe(2);
  });

  it('answers request_in_progress to the same key while it runs', () => {
    const { send, sweep, begin, fence } = setup();
    send(create(), 1);
    sweep();
    const held = reservation(begin(restart(), 2));
    expect(outcome(begin(restart(), 2))).toBe('request_in_progress');
    expect(outcome(held.complete())).toBe('201');
    expect(fence()?.generation).toBe(2);
  });

  it.each(ORDERS)(
    'test 52: two keys, one generation, %s commits first',
    async (winner) => {
      const { send, sweep, begin, fence } = setup();
      send(create(), 1);
      sweep();
      const { won, lost } = await race(
        () => begin(restart(), 2),
        () => begin(restart(), 3),
        winner,
      );
      expect(outcome(won)).toBe('201');
      expect(errorOf(lost as InMemoryAnswer)).toMatchObject({
        code: 'submission_generation_stale',
        details: { clientId: CLIENT, currentGeneration: 2 },
      });
      expect(fence()?.generation).toBe(2);
    },
  );

  it.each(ORDERS)(
    'test 62: after tombstone deletion the fence serializes, %s first',
    async (winner) => {
      const { send, sweep, begin, store, fence } = setup();
      send(create(), 1);
      sweep();
      store.deleteTombstone(USER, CLIENT);
      const initial = reservation(begin(create(), 2));
      const { won, lost } = await race(
        () => begin(restart(), 3),
        () => begin(restart(), 4),
        winner,
      );
      expect([outcome(won), outcome(lost)]).toStrictEqual([
        '201',
        'submission_generation_stale',
      ]);
      expect(outcome(initial.complete())).toBe('submission_generation_stale');
      expect(fence()?.generation).toBe(2);
    },
  );

  it('test 62: an initial create ahead of the restart resets nothing', () => {
    const { send, sweep, store, fence } = setup();
    send(create(), 1);
    sweep();
    store.deleteTombstone(USER, CLIENT);
    expect(outcome(send(create(), 2))).toBe('submission_generation_stale');
    expect(fence()?.generation).toBe(1);
    expect(outcome(send(restart(), 3))).toBe('201');
    expect(fence()?.generation).toBe(2);
  });
});

describe('test 61: quarantine recovery', () => {
  it('a manifest with a different photo returns to evidence_pending', () => {
    const { send, clock, store } = quarantined();
    clock.time += DAY;
    expect(
      receiptOf(send(replace({ images: [replacement] }), 3)),
    ).toMatchObject({
      state: 'evidence_pending',
      generation: 1,
      submissionVersion: 2,
      manifestVersion: 2,
      images: [{ clientImageId: OTHER_IMAGE, status: 'declared' }],
      expiresAt: new Date(clock.time + 7 * DAY).toISOString(),
    });
    expect(store.model(USER, CLIENT).quarantined).toMatchObject([
      { clientImageId: IMAGE, sha256: HASH },
    ]);
    expect(outcome(send(uploadReplacement(), 4))).toBe('200');
    expect(
      outcome(send(finalize({ manifestVersion: 2, submissionVersion: 2 }), 5)),
    ).toBe('201');
  });

  it('new metadata alone stays quarantined without a longer expiry', () => {
    const { send, clock, fence } = quarantined();
    clock.time += DAY;
    const changed = replace({ metadata: { notes: 'new' } });
    expect(receiptOf(send(changed, 3))).toMatchObject({
      state: 'quarantined',
      submissionVersion: 2,
      manifestVersion: 1,
      images: [{ status: 'rejected' }],
    });
    expect(fence()?.expiresAt).toBe(START + 7 * DAY);
  });

  it.each([
    ['keeps the quarantined photo', [{ ...image, sizeBytes: 5 }]],
    ['declares the held hash again', [{ ...replacement, sha256: HASH }]],
    [
      'declares the held hash in capitals',
      [{ ...replacement, sha256: HASH.toUpperCase() }],
    ],
  ])('refuses a changed manifest that %s', (_label, images) => {
    const { send, fence } = quarantined();
    const before = fence();
    expect(outcome(send(replace({ images }), 3))).toBe(
      'submission_quarantined',
    );
    expect(fence()).toBe(before);
  });

  it.each<[string, InMemoryOperation, string]>([
    ['upload of the held photo', upload(), 'submission_quarantined'],
    [
      'upload of an undeclared replacement',
      uploadReplacement({ manifestVersion: 1 }),
      'not_found',
    ],
    ['finalize', finalize(), 'submission_quarantined'],
    ['restart before expiry', restart(), 'submission_generation_stale'],
  ])('refuses %s', (_label, operation, code) => {
    const { send, fence } = quarantined();
    const before = fence();
    expect(outcome(send(operation, 3))).toBe(code);
    expect(fence()).toBe(before);
  });

  it('answers the receipt read', () => {
    const { store } = quarantined();
    const answer = store.begin(
      request({ type: 'read', clientId: CLIENT }, 3),
    ) as InMemoryAnswer;
    expect(receiptOf(answer).state).toBe('quarantined');
  });

  it('replays the quarantine answer while nothing changed', () => {
    const { send, store } = quarantined();
    expect(outcome(send(upload({ contentCheck: 'failed' }), 2))).toBe(
      'submission_quarantined',
    );
    expect(store.model(USER, CLIENT).quarantined).toHaveLength(1);
    send(replace({ images: [replacement] }), 3);
    expect(outcome(send(upload(), 2))).toBe('manifest_changed');
  });

  it('never replays an earlier success for a photo now held', () => {
    const { send, store } = setup();
    send(create(), 1);
    send(upload(), 2);
    send(upload({ contentCheck: 'failed', objectKey: 'key-2' }), 3);
    expect(outcome(send(upload(), 2))).toBe('submission_quarantined');
    send(replace({ images: [replacement] }), 4);
    expect(store.claims.get('key-1')?.kind).toBe('deletion');
  });

  it('keeps refusing the hash after expiry, deletion and restart', () => {
    const { send, sweep, store, fence } = quarantined();
    sweep();
    store.deleteTombstone(USER, CLIENT);
    expect(outcome(send(restart(), 3))).toBe('submission_quarantined');
    expect(fence()?.generation).toBe(1);
    expect(outcome(send(restart({ images: [replacement] }), 4))).toBe('201');
    const again = replace({ generation: 2 });
    expect(outcome(send(again, 5))).toBe('submission_quarantined');
  });

  it('forgets the hash after the 90 day record', () => {
    const { send, clock } = quarantined();
    clock.time += 90 * DAY;
    expect(outcome(send(restart(), 3))).toBe('201');
  });

  it('takes a configured record retention', () => {
    const { send, sweep } = quarantined({ quarantineRecordMs: DAY });
    sweep();
    expect(outcome(send(restart(), 3))).toBe('201');
  });
});

describe('garbage input on the keyed path', () => {
  const garbage: unknown[] = [
    undefined,
    null,
    0,
    1n,
    'x',
    [],
    {},
    { type: 'restart', clientId: CLIENT },
    { ...create(), metadata: 1n },
    { ...restart(), images: [null] },
    { ...upload(), declared: 'x' },
    {
      get type(): string {
        throw new Error('hostile');
      },
    },
  ];

  it('is refused with a CaptureHttpError and never throws', () => {
    const { store, fence } = setup();
    for (const value of garbage) {
      for (const part of [
        'caller',
        'authorization',
        'operation',
        'idempotencyKey',
      ]) {
        const input = { ...request(create(), 1), [part]: value };
        const answer = store.submit(input as InMemoryRequest);
        expect(errorOf(answer)).toBeInstanceOf(CaptureHttpError);
      }
      expect(() => store.begin(value as InMemoryRequest)).not.toThrow();
    }
    expect(fence()).toBeUndefined();
  });
});
