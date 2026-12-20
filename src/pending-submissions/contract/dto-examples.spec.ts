/**
 * The synthetic examples 1 to 16 of the P0 DTOs (draft 6), driven against the in-memory
 * design model. Fixtures are retyped by hand. Nothing here is an HTTP, database or
 * storage test: an example marked PARTIAL has parts the model does not have.
 *
 * `it.failing` marks a FINDING: merged behavior differs from the example. It starts to
 * fail once the behavior matches, and should then become a plain `it`.
 */
import type { ArgumentsHost } from '@nestjs/common';
import {
  decide,
  mapEvaluatorError,
} from '../../authorization/application/map-authorization-decision';
import type { AuthorizationDecision } from '../../authorization/application/map-authorization-decision';
import {
  type EvaluatorRequest,
  EvaluatorTransportError,
} from '../../authorization/domain/evaluator.types';
import { CaptureExceptionFilter } from '../../common/errors/capture-exception.filter';
import {
  buildErrorBody,
  CaptureHttpError,
  getErrorStatus,
} from '../../common/errors/error-body';
import {
  parseGenerationHeader,
  parseIdempotencyKeyHeader,
  parseManifestVersionHeader,
} from '../../common/http/header-parsing';
import { obsrId } from '../../common/ids/obsr-id';
import type {
  InMemoryOperation,
  InMemoryRequest,
} from '../domain/decide-in-memory-precedence';
import {
  type InMemoryAnswer,
  InMemorySubmissionStore,
} from '../infrastructure/in-memory-submission-store';

const CLIENT = '7f3b2c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const IMAGE = 'c2a4e6f8-1b3d-4f5a-9c7e-2d4f6a8b0c1e';
const HASH = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const PAIR = { estateId: 'EST-000002', divisionId: 'DIV-000007' };
const USER = 'USR-000045';
const CORRELATION = '2d4f6a8b-0c1e-4a3b-9d5f-7e9a1c3e5b70';
const CREATED_AT = Date.parse('2026-12-20T11:11:06Z');
const DAY = 86_400_000;

const KEY = {
  create: '3b1f0c52-9d7a-4c1e-b6a2-5e8f1d0a7c34',
  upload: '8d2e4a60-1c3b-4d5f-a7b9-0e1f2a3b4c5d',
  finalize: '5a7c9e01-2b4d-4f6a-8c0e-1d3f5a7b9c2e',
  restart: '6e8a0c2e-4b6d-4f80-a1c3-5e7a9c1e3b5d',
  delayed: '0a2c4e6a-8b1d-4f3a-9c5e-7b9d1f3a5c7e',
  other: (n: number) =>
    `0c1d2e3f-4a5b-4c6d-8e9f-${String(n).padStart(12, '0')}`,
};

const image = {
  clientImageId: IMAGE,
  contentType: 'image/jpeg',
  sizeBytes: 1843200,
  sha256: HASH,
};

const metadata = {
  capturedAt: '2026-12-20T16:41:05+05:30',
  location: {
    lat: 6.9271,
    lng: 79.8612,
    accuracyMeters: 8.5,
    source: 'device',
  },
  catalogVersion: '2026-12-01',
  suspectedDiseaseId: 'DIS-000004',
  symptomIds: ['SYM-000011', 'SYM-000013'],
  severity: 'moderate',
  details: {
    leafSurface: 'upper',
    spreadPattern: 'scattered',
    lesionColour: 'brown',
  },
  notes: 'Spots near the lower branches.',
};
const newNotes = {
  ...metadata,
  notes: 'Spots near the lower branches and on two older leaves.',
};

const ALLOW: AuthorizationDecision = {
  outcome: 'allow',
  authorizationVersion: 1,
  evaluatedAt: '2026-12-20T11:11:06Z',
  validUntil: '2026-12-20T11:12:06Z',
};

const create = (): InMemoryOperation => ({
  type: 'create',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  metadata,
});
const replace = (
  extra: { generation?: number; expectedSubmissionVersion?: number } = {},
): InMemoryOperation => ({
  type: 'replace',
  clientId: CLIENT,
  ...PAIR,
  images: [image],
  metadata: newNotes,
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
  sizeBytes: image.sizeBytes,
  sha256: HASH,
  contentCheck: 'passed',
  objectKey: 'synthetic-attempt-1',
  declared: {
    contentType: image.contentType,
    sizeBytes: image.sizeBytes,
    sha256: HASH,
  },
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
  metadata,
  expectedExpiredGeneration: 1,
  ...extra,
});

function setup() {
  const clock = { time: CREATED_AT };
  const store = new InMemorySubmissionStore({ now: () => clock.time });
  const send = (
    operation: InMemoryOperation,
    idempotencyKey: string,
    extra?: Partial<InMemoryRequest>,
  ) =>
    store.submit({
      caller: { userId: USER },
      authorization: { decision: ALLOW, ...PAIR },
      operation,
      idempotencyKey,
      ...extra,
    });
  const read = () => send({ type: 'read', clientId: CLIENT }, KEY.other(0));
  const fence = () => store.model(USER, CLIENT).fence;
  const sweep = () => {
    clock.time += 7 * DAY;
    return store.expire(USER, CLIENT);
  };
  /** Generation 1 expires and is restarted as generation 2. */
  const restarted = () => {
    send(create(), KEY.create);
    sweep();
    send(restart(), KEY.restart);
  };
  return { clock, store, send, read, fence, sweep, restarted };
}

function receiptOf(answer: InMemoryAnswer) {
  if (answer.kind !== 'accepted') {
    throw new Error(
      answer.kind === 'rejected' ? answer.error.code : answer.kind,
    );
  }
  return answer.receipt;
}

/** The status and the client body a handler would build from a refusal. */
function refusal(answer: InMemoryAnswer) {
  if (answer.kind !== 'rejected') throw new Error(answer.kind);
  const { code, details } = answer.error;
  return {
    status: getErrorStatus(code),
    body: buildErrorBody(code, CORRELATION, details),
  };
}

/** The receipt of example 1. */
const firstReceipt = {
  clientId: CLIENT,
  state: 'evidence_pending',
  generation: 1,
  submissionVersion: 1,
  manifestVersion: 1,
  ...PAIR,
  images: [{ clientImageId: IMAGE, status: 'declared', imageId: null }],
  restartAllowed: false,
  observationId: null,
  revisionId: null,
};

describe('P0 DTO examples (in-memory design model)', () => {
  it('example 1: initial create answers 201 with the first receipt', () => {
    const { send } = setup();
    const header = parseIdempotencyKeyHeader(KEY.create);
    expect(header).toStrictEqual({ ok: true, key: KEY.create });

    const answer = send(create(), KEY.create);
    expect(answer).toMatchObject({ kind: 'accepted', status: 201 });
    const { expiresAt, ...receipt } = receiptOf(answer);
    expect(receipt).toStrictEqual(firstReceipt);
    expect(Date.parse(expiresAt)).toBe(Date.parse('2026-12-27T11:11:06Z'));
  });

  it('example 2: replacing the notes answers 200 with submissionVersion 2', () => {
    const { send } = setup();
    send(create(), KEY.create);
    const answer = send(replace(), KEY.other(1));
    expect(answer).toMatchObject({ kind: 'accepted', status: 200 });
    expect(receiptOf(answer)).toMatchObject({
      ...firstReceipt,
      submissionVersion: 2,
    });
  });

  it('example 3: uploading the photo answers 200 validated (PARTIAL: no framing, bytes or ImageUploadResponse)', () => {
    const { send } = setup();
    send(create(), KEY.create);
    const generation = parseGenerationHeader('1');
    const manifestVersion = parseManifestVersionHeader('1');
    if (!generation.ok || !manifestVersion.ok) throw new Error('headers');

    const answer = send(
      upload({
        generation: generation.value,
        manifestVersion: manifestVersion.value,
      }),
      KEY.upload,
    );
    expect(answer).toMatchObject({ kind: 'accepted', status: 200 });
    expect(receiptOf(answer)).toMatchObject({
      generation: 1,
      manifestVersion: 1,
      images: [{ clientImageId: IMAGE, status: 'validated' }],
    });
  });

  it('example 4: finalize answers 201, then 200 with the same ids (PARTIAL: model ids, no submittedAt or revisionNumber)', () => {
    const { send } = setup();
    send(create(), KEY.create);
    send(replace(), KEY.other(1));
    send(upload(), KEY.upload);
    const operation = finalize({ submissionVersion: 2 });

    const first = send(operation, KEY.finalize);
    expect(first).toMatchObject({ kind: 'accepted', status: 201 });
    const receipt = receiptOf(first);
    expect(receipt).toMatchObject({
      state: 'finalized',
      observationId: expect.stringMatching(/^OBS-\d{6}$/),
      images: [
        {
          clientImageId: IMAGE,
          imageId: expect.stringMatching(/^IMG-\d{6}$/),
        },
      ],
    });
    expect(receipt.revisionId).toBe(obsrId(receipt.observationId!, 1));

    const again = send(operation, KEY.finalize);
    expect(again).toMatchObject({ kind: 'accepted', status: 200 });
    expect(receiptOf(again)).toStrictEqual(receipt);
  });

  it('example 5: a delayed upload of the old generation answers 409, and the finalized receipt reconciles', () => {
    const { send, read, restarted } = setup();
    restarted();
    expect(refusal(send(upload(), KEY.upload))).toStrictEqual({
      status: 409,
      body: {
        code: 'submission_generation_stale',
        correlationId: CORRELATION,
        details: { clientId: CLIENT, currentGeneration: 2 },
      },
    });

    send(replace({ generation: 2 }), KEY.other(1));
    send(upload({ generation: 2 }), KEY.other(2));
    send(finalize({ generation: 2, submissionVersion: 2 }), KEY.finalize);
    const answer = read();
    expect(answer).toMatchObject({ kind: 'accepted', status: 200 });
    expect(receiptOf(answer)).toMatchObject({
      clientId: CLIENT,
      state: 'finalized',
      generation: 2,
      submissionVersion: 2,
      manifestVersion: 1,
      ...PAIR,
      images: [{ clientImageId: IMAGE, status: 'validated' }],
      restartAllowed: false,
      observationId: expect.stringMatching(/^OBS-\d{6}$/),
      revisionId: expect.stringMatching(/^OBSR-\d{6}-1$/),
    });
  });

  it('example 6: the expired receipt allows a restart, and a write answers 410', () => {
    const { send, read, sweep } = setup();
    send(create(), KEY.create);
    send(replace(), KEY.other(1));
    sweep();

    expect(receiptOf(read())).toMatchObject({
      state: 'expired',
      generation: 1,
      submissionVersion: 2,
      manifestVersion: 1,
      ...PAIR,
      images: [{ clientImageId: IMAGE, status: 'deleted', imageId: null }],
      restartAllowed: true,
      observationId: null,
      revisionId: null,
    });
    for (const [operation, key] of [
      [upload(), KEY.upload],
      [finalize({ submissionVersion: 2 }), KEY.finalize],
    ] as const) {
      expect(refusal(send(operation, key))).toStrictEqual({
        status: 410,
        body: {
          code: 'submission_expired',
          correlationId: CORRELATION,
          details: { restartAllowed: true },
        },
      });
    }
  });

  it('example 7: restart answers 201 with generation 2 and the versions reset', () => {
    const { send, sweep } = setup();
    send(create(), KEY.create);
    sweep();
    const answer = send(restart(), KEY.restart);
    expect(answer).toMatchObject({ kind: 'accepted', status: 201 });
    expect(receiptOf(answer)).toMatchObject({
      ...firstReceipt,
      generation: 2,
    });
  });

  it('example 8: a stale replacement answers 409 with the current submission version', () => {
    const { send } = setup();
    send(create(), KEY.create);
    send(replace(), KEY.other(1));
    send(replace({ expectedSubmissionVersion: 2 }), KEY.other(2));
    expect(refusal(send(replace(), KEY.other(3)))).toStrictEqual({
      status: 409,
      body: {
        code: 'submission_version_conflict',
        correlationId: CORRELATION,
        details: { currentSubmissionVersion: 3 },
      },
    });
  });
});

describe('P0 DTO example 9: authorization denied and Identity unavailable', () => {
  const question: EvaluatorRequest = {
    subject: USER,
    permission: 'capture.observation.submit',
    ...PAIR,
    correlationId: CORRELATION,
  };
  const denyScope = () =>
    decide(
      question,
      {
        subject: question.subject,
        permission: question.permission,
        correlationId: question.correlationId,
        decision: 'DENY',
        denyReason: 'scope',
        scopes: [],
        authorizationVersion: 2,
        evaluatedAt: '2026-12-20T11:11:06Z',
        sessionExpiresAt: '2026-12-20T12:11:06Z',
        validUntil: '2026-12-20T11:12:06Z',
      },
      () => CREATED_AT,
    );

  function deniedReplay() {
    const context = setup();
    context.send(create(), KEY.create);
    const before = context.fence();
    const answer = context.send(create(), KEY.create, {
      authorization: { decision: denyScope(), ...PAIR },
    });
    return { ...context, before, answer };
  }

  it('example 9: a removed scope answers 403 to the replay and changes nothing', () => {
    const { answer, before, fence } = deniedReplay();
    expect(refusal(answer)).toMatchObject({
      status: 403,
      body: { code: 'auth.forbidden_scope' },
    });
    expect(answer).not.toHaveProperty('receipt');
    expect(fence()).toBe(before);
    expect(fence()?.observationId).toBeNull();
  });

  // FINDING A7-1: merged authorization errors carry no estate or division details.
  it.failing('example 9: the 403 body names the estate and division', () => {
    const { answer } = deniedReplay();
    expect(refusal(answer).body.details).toStrictEqual(PAIR);
  });

  function unavailable() {
    const context = setup();
    const answer = context.send(create(), KEY.create, {
      authorization: {
        decision: mapEvaluatorError(new EvaluatorTransportError()),
        ...PAIR,
      },
    });
    return { ...context, answer };
  }

  it('example 9: an unavailable evaluator answers 503 with Retry-After 5', () => {
    const { answer, fence } = unavailable();
    expect(refusal(answer)).toMatchObject({
      status: 503,
      body: { code: 'auth.unavailable' },
    });
    expect(fence()).toBeUndefined();

    // The header is set by the filter, which is not registered in the app.
    const headers: Record<string, unknown> = {};
    const response = {
      setHeader: (name: string, value: unknown) => (headers[name] = value),
      status: () => ({ json: () => undefined }),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ correlationId: CORRELATION }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    new CaptureExceptionFilter().catch(
      new CaptureHttpError('auth.unavailable'),
      host,
    );
    expect(headers).toStrictEqual({ 'Retry-After': 5 });
  });

  // FINDING A7-2: the example and the DTO conventions always have a details object.
  it.failing('example 9: the 503 body has an empty details object', () => {
    const { answer } = unavailable();
    expect(refusal(answer).body).toStrictEqual({
      code: 'auth.unavailable',
      correlationId: CORRELATION,
      details: {},
    });
  });
});

describe('P0 DTO examples 10 to 16 (in-memory design model)', () => {
  it('example 10: a hash mismatch answers 422 and the same key uploads again', () => {
    const { send, fence, store } = setup();
    send(create(), KEY.create);
    const before = fence();
    const wrong = send(upload({ sha256: 'b'.repeat(64) }), KEY.upload);
    expect(refusal(wrong)).toStrictEqual({
      status: 422,
      body: {
        code: 'image_hash_mismatch',
        correlationId: CORRELATION,
        details: { clientImageId: IMAGE },
      },
    });
    expect(fence()).toBe(before);
    expect(fence()?.state).toBe('evidence_pending');
    expect(store.model(USER, CLIENT).quarantined).toStrictEqual([]);
    expect(send(upload(), KEY.upload)).toMatchObject({ status: 200 });
  });

  it('example 11: the finalized record has the ids of the history item (PARTIAL: no history route, paging or evidence_complete)', () => {
    const { send, fence } = setup();
    send(create(), KEY.create);
    send(upload(), KEY.upload);
    send(finalize(), KEY.finalize);
    const { observationId, estateId, divisionId } = fence()!;
    expect({ estateId, divisionId }).toStrictEqual(PAIR);
    expect(obsrId(observationId!, 1)).toBe(
      `${observationId!.replace('OBS', 'OBSR')}-1`,
    );
  });

  it('example 12: a delayed restart answers 409 however often it is sent', () => {
    const { send, fence, restarted } = setup();
    restarted();
    const before = fence();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(refusal(send(restart(), KEY.delayed))).toStrictEqual({
        status: 409,
        body: {
          code: 'submission_generation_stale',
          correlationId: CORRELATION,
          details: { clientId: CLIENT, currentGeneration: 2 },
        },
      });
    }
    expect(fence()).toBe(before);
  });

  it('example 13: a PUT without generation on an expired record answers 409', () => {
    const { send, sweep, fence, restarted } = setup();
    restarted();
    sweep();
    const before = fence();
    // Precedence rule 7 also names state and restartAllowed; the example omits them.
    expect(refusal(send(create(), KEY.other(1)))).toMatchObject({
      status: 409,
      body: {
        code: 'submission_generation_stale',
        details: { clientId: CLIENT, currentGeneration: 2 },
      },
    });
    expect(fence()).toBe(before);
  });

  it('example 13: the receipt is still answered after the tombstone is deleted', () => {
    const { read, sweep, store, restarted, clock } = setup();
    clock.time = Date.parse('2026-12-22T09:30:00Z');
    restarted();
    sweep();
    expect(store.deleteTombstone(USER, CLIENT)).toBe(true);
    const answer = read();
    expect(answer).toMatchObject({ kind: 'accepted', status: 200 });
    expect(receiptOf(answer)).toStrictEqual({
      ...firstReceipt,
      state: 'expired',
      generation: 2,
      images: [],
      expiresAt: '2027-01-05T09:30:00.000Z',
      restartAllowed: true,
    });
  });

  it('example 14: the create key replayed after finalization answers 409', () => {
    const { send } = setup();
    send(create(), KEY.create);
    send(upload(), KEY.upload);
    send(finalize(), KEY.finalize);
    const answer = send(create(), KEY.create);
    expect(refusal(answer)).toStrictEqual({
      status: 409,
      body: {
        code: 'submission_already_finalized',
        correlationId: CORRELATION,
        details: { clientId: CLIENT },
      },
    });
    expect(answer).not.toHaveProperty('receipt');
  });

  it('example 15: a lost restart answer is replayed with 201 and generation 2', () => {
    const { send, sweep, fence, clock } = setup();
    send(create(), KEY.create);
    sweep();
    clock.time = Date.parse('2026-12-29T09:30:00Z');
    const first = send(restart(), KEY.restart);
    const again = send(restart(), KEY.restart);
    expect(again).toMatchObject({ kind: 'accepted', status: 201 });
    expect(receiptOf(again)).toStrictEqual(receiptOf(first));
    expect(receiptOf(again)).toStrictEqual({
      ...firstReceipt,
      generation: 2,
      expiresAt: '2027-01-05T09:30:00.000Z',
    });
    expect(fence()?.generation).toBe(2);
  });

  it('example 16: a competing restart with another key answers 409', () => {
    const { send, fence, restarted } = setup();
    restarted();
    const before = fence();
    // The example names only clientId; the model also sends currentGeneration.
    expect(refusal(send(restart(), KEY.delayed))).toMatchObject({
      status: 409,
      body: {
        code: 'submission_generation_stale',
        details: { clientId: CLIENT },
      },
    });
    expect(fence()).toBe(before);
  });
});
