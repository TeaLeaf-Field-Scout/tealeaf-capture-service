/**
 * Acceptance test ids of the Capture API proposal (rev 7.3) that the other specs did not
 * cover, or covered only in part. "spec N" is the id in that document. In-memory design
 * model only: nothing here is a database, lock, HTTP or storage test.
 */
import type { AuthorizationDecision } from '../authorization/application/map-authorization-decision';
import { CaptureHttpError } from '../common/errors/error-body';
import type {
  InMemoryOperation,
  InMemoryRequest,
} from './domain/decide-in-memory-precedence';
import {
  type InMemoryAnswer,
  type InMemoryReservation,
  InMemorySubmissionStore,
} from './infrastructure/in-memory-submission-store';

const CLIENT = '7f3b2c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const IMAGE = 'c2a4e6f8-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const OTHER_IMAGE = 'a1b2c3d4-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const PAIR = { estateId: 'EST-000002', divisionId: 'DIV-000007' };
const USER = 'USR-000001';
const START = Date.parse('2026-01-15T10:00:00Z');
const DAY = 86_400_000;

const key = (n: number) =>
  `3b1f0c52-9d7a-4c1e-b6a2-${String(n).padStart(12, '0')}`;

const image = {
  clientImageId: IMAGE,
  contentType: 'image/jpeg',
  sizeBytes: 100,
  sha256: HASH,
};
const otherImage = {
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

const create = (): InMemoryOperation => ({
  type: 'create',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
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
const finalize = (): InMemoryOperation => ({
  type: 'finalize',
  clientId: CLIENT,
  generation: 1,
  manifestVersion: 1,
  submissionVersion: 1,
});
const restart = (): InMemoryOperation => ({
  type: 'restart',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  expectedExpiredGeneration: 1,
});

/** Mutable on purpose: the authorization can change while the work is reserved. */
const request = (
  operation: InMemoryOperation,
  n: number,
): InMemoryRequest & { authorization: InMemoryRequest['authorization'] } => ({
  caller: { userId: USER },
  authorization: { decision: ALLOW, ...PAIR },
  operation,
  idempotencyKey: key(n),
});

function setup() {
  const clock = { time: START };
  const store = new InMemorySubmissionStore({ now: () => clock.time });
  const send = (operation: InMemoryOperation, n: number) =>
    store.submit(request(operation, n));
  const begin = (operation: InMemoryOperation, n: number) =>
    store.begin(request(operation, n));
  const fence = () => store.model(USER, CLIENT).fence;
  const lapse = () => (clock.time += 7 * DAY);
  return { clock, store, send, begin, fence, lapse };
}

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

/** A submission with its photo validated, ready to finalize. */
function uploaded() {
  const context = setup();
  context.send(create(), 1);
  context.send(upload(), 2);
  return context;
}

it('spec 2: a photo declared with another hash is invalidated', () => {
  const { send, store } = uploaded();
  const changed = replace({ images: [{ ...image, sha256: OTHER_HASH }] });
  expect(receiptOf(send(changed, 3))).toMatchObject({
    manifestVersion: 2,
    images: [{ clientImageId: IMAGE, status: 'declared' }],
  });
  expect(store.claims.get('key-1')?.kind).toBe('deletion');
});

it('spec 5: finalize with a missing photo creates nothing', () => {
  const { send, fence } = setup();
  send(create(), 1);
  const before = fence();
  expect(outcome(send(finalize(), 2))).toBe('submission_incomplete');
  expect(fence()).toBe(before);
  send(upload(), 3);
  // The first id is still free.
  expect(receiptOf(send(finalize(), 4)).observationId).toBe('OBS-000001');
});

describe('spec 6: two finalize calls at once create one observation', () => {
  it.each(['first', 'second'])(
    'with different keys, %s commits first',
    (winner) => {
      const { begin } = uploaded();
      const calls = [
        reservation(begin(finalize(), 3)),
        reservation(begin(finalize(), 4)),
      ];
      if (winner === 'second') calls.reverse();
      const [won, lost] = calls.map((call) => call.complete());
      expect([outcome(won), outcome(lost)]).toStrictEqual(['201', '200']);
      expect(receiptOf(lost)).toStrictEqual(receiptOf(won));
      expect(receiptOf(won).observationId).toBe('OBS-000001');
    },
  );

  it('with the same key, one is in progress and then gets the stored ids', () => {
    const { begin, send } = uploaded();
    const held = reservation(begin(finalize(), 3));
    expect(outcome(begin(finalize(), 3))).toBe('request_in_progress');
    const first = held.complete();
    const again = send(finalize(), 3);
    expect(outcome(again)).toBe('200');
    expect(receiptOf(again)).toStrictEqual(receiptOf(first));
  });
});

describe('spec 13 and 30: finalize rechecks the record when it commits', () => {
  it.each<[string, (c: ReturnType<typeof setup>) => void, string]>([
    [
      'the metadata',
      ({ send }) => void send(replace({ metadata: { notes: 'new' } }), 9),
      'submission_version_conflict',
    ],
    [
      'the manifest',
      ({ send }) => void send(replace({ images: [otherImage] }), 9),
      'manifest_changed',
    ],
    [
      'the state, to quarantined',
      ({ send }) =>
        void send(upload({ contentCheck: 'failed', objectKey: 'key-2' }), 9),
      'submission_quarantined',
    ],
    [
      'the state, to expired',
      ({ lapse }) => void lapse(),
      'submission_expired',
    ],
    [
      'the generation',
      ({ send, lapse }) => {
        lapse();
        send(restart(), 9);
      },
      'submission_generation_stale',
    ],
  ])('aborts after a change of %s', (_label, change, code) => {
    const context = uploaded();
    const held = reservation(context.begin(finalize(), 3));
    change(context);
    expect(outcome(held.complete())).toBe(code);
    expect(context.fence()?.observationId).toBeNull();
  });
});

it('spec 16: a delayed upload after expiry and restart never becomes evidence', () => {
  const { send, begin, lapse, store } = setup();
  send(create(), 1);
  const delayed = reservation(begin(upload(), 2));
  lapse();
  send(restart(), 3);
  expect(outcome(delayed.complete())).toBe('submission_generation_stale');
  expect(store.claims.get('key-1')).toBeUndefined();
  expect(store.model(USER, CLIENT).pending?.images[0].status).toBe('declared');
});

it('spec 25: an ALLOW for another division is unavailable and changes nothing', () => {
  const { store, fence } = uploaded();
  const before = fence();
  const answer = store.submit({
    ...request(finalize(), 3),
    authorization: {
      decision: ALLOW,
      estateId: PAIR.estateId,
      divisionId: 'DIV-000008',
    },
  });
  expect(outcome(answer)).toBe('auth.unavailable');
  expect(fence()).toBe(before);
});

it('spec 33: a delayed restart is stale after N + 1, and again after N + 1 expired', () => {
  const { send, fence, lapse } = setup();
  send(create(), 1);
  lapse();
  send(restart(), 2);
  expect(outcome(send(restart(), 3))).toBe('submission_generation_stale');
  lapse();
  const before = fence();
  expect(outcome(send(restart(), 4))).toBe('submission_generation_stale');
  // A lapsed record is a fresh object on every read.
  expect(fence()).toStrictEqual(before);
  expect(fence()?.generation).toBe(2);
});

it('spec 35: after a lost finalize answer the receipt has the same ids', () => {
  const { send } = uploaded();
  const first = receiptOf(send(finalize(), 3));
  const read = send({ type: 'read', clientId: CLIENT }, 4);
  expect(receiptOf(read)).toStrictEqual(first);
});

it.each(['auth.session_invalid', 'auth.device_revoked'] as const)(
  'spec 37: after %s the replay is denied and nothing changes',
  (code) => {
    const { send, store, fence } = uploaded();
    send(finalize(), 3);
    const before = fence();
    const answer = store.submit({
      ...request(finalize(), 3),
      authorization: { decision: new CaptureHttpError(code), ...PAIR },
    });
    expect(outcome(answer)).toBe(code);
    expect(answer).not.toHaveProperty('receipt');
    expect(fence()).toBe(before);
  },
);

it('spec 56: authorization removed during an upload stops the attach', () => {
  const { send, store, fence } = setup();
  send(create(), 1);
  const slow = request(upload(), 2);
  const held = reservation(store.begin(slow));
  const before = fence();
  slow.authorization = {
    decision: {
      outcome: 'deny',
      error: new CaptureHttpError('auth.forbidden'),
    },
    ...PAIR,
  };
  expect(outcome(held.complete())).toBe('auth.forbidden');
  expect(store.claims.get('key-1')).toBeUndefined();
  expect(fence()).toBe(before);
});
