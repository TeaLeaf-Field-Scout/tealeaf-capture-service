import { CaptureHttpError } from '../../../common/errors/error-body';
import type { EntryKey, EntryView, IdempotencyRepository } from './idempotency.repository';
import { IdempotencyService, leaseMsFor, storedAnswerStillCurrent } from './idempotency.service';

const FP = 'a'.repeat(64);
const input = { userId: 'u1', operation: 'create' as const, idempotencyKey: '8d2e4a60-1c3b-4d5f-a7b9-0e1f2a3b4c5d', clientId: '3f2504e0-4f89-4d3a-9a0c-0305e82c3301', fingerprint: FP };

/** A scripted repository: no database. */
function repo(entry: EntryView | null, over: Partial<IdempotencyRepository> = {}) {
  const calls: string[] = [];
  const port: IdempotencyRepository = {
    reserve: (e) => (calls.push(`reserve:${e.leaseMs}`), Promise.resolve(entry === null)),
    find: () => (calls.push('find'), Promise.resolve(entry)),
    takeover: (_k: EntryKey, seen) => (calls.push(`takeover:${seen}`), Promise.resolve(seen + 1)),
    lockOwnEntry: () => Promise.resolve(true),
    complete: () => Promise.resolve(true),
    ...over,
  };
  return { port, calls };
}
const view = (over: Partial<EntryView> = {}): EntryView => ({
  fingerprint: FP, state: 'reserved', ownerEpoch: 1, leaseLive: true, storedStatus: null, storedBody: null,
  resulting: { generation: null, submissionVersion: null, manifestVersion: null }, ...over,
});
const config = { leaseMs: { json: 30_000, upload: 120_000 } };
const code = (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e instanceof CaptureHttpError ? e.code : 'other'));

describe('IdempotencyService.begin (pipeline step 7)', () => {
  it('a new key proceeds at epoch 1 with the lease of the operation', async () => {
    const { port, calls } = repo(null);
    const result = await new IdempotencyService(port, config).begin(input);
    expect(result).toMatchObject({ kind: 'proceed', takenOver: false, ownership: { epoch: 1, fingerprint: FP } });
    expect(calls).toEqual(['reserve:30000']);
    const upload = repo(null);
    await new IdempotencyService(upload.port, config).begin({ ...input, operation: 'upload' });
    expect(upload.calls).toEqual(['reserve:120000']);
    expect(leaseMsFor('finalize', config)).toBe(30_000);
  });

  it('a different fingerprint is 422 idempotency_key_reused, whatever the state, and nothing else is called', async () => {
    for (const entry of [view(), view({ state: 'completed', storedStatus: 201, storedBody: { a: 1 } }), view({ leaseLive: false })]) {
      const { port, calls } = repo({ ...entry, fingerprint: 'b'.repeat(64) });
      expect(await code(new IdempotencyService(port, config).begin(input))).toBe('idempotency_key_reused');
      expect(calls).toEqual(['reserve:30000', 'find']);
    }
  });

  it('a completed entry with the same fingerprint is a replay candidate with its status, body and resulting versions', async () => {
    const entry = view({ state: 'completed', leaseLive: false, storedStatus: 201, storedBody: { clientId: 'c' }, resulting: { generation: 2, submissionVersion: 1, manifestVersion: 1 } });
    const result = await new IdempotencyService(repo(entry).port, config).begin(input);
    expect(result).toEqual({ kind: 'replay', answer: { status: 201, body: { clientId: 'c' }, resulting: { generation: 2, submissionVersion: 1, manifestVersion: 1 } } });
  });

  it('a reserved entry with a live lease is 409 request_in_progress', async () => {
    expect(await code(new IdempotencyService(repo(view()).port, config).begin(input))).toBe('request_in_progress');
  });

  it('a reserved entry with an expired lease is taken over with the epoch it saw', async () => {
    const { port, calls } = repo(view({ leaseLive: false, ownerEpoch: 4 }));
    const result = await new IdempotencyService(port, config).begin(input);
    expect(result).toMatchObject({ kind: 'proceed', takenOver: true, ownership: { epoch: 5 } });
    expect(calls).toEqual(['reserve:30000', 'find', 'takeover:4']);
  });

  it('a lost takeover race answers 409, or the stored answer when the winner already completed', async () => {
    const lost = repo(view({ leaseLive: false }), { takeover: () => Promise.resolve(null) });
    expect(await code(new IdempotencyService(lost.port, config).begin(input))).toBe('request_in_progress');
    const done = view({ state: 'completed', storedStatus: 201, storedBody: { ok: true } });
    let reads = 0;
    const completedMeanwhile = repo(view({ leaseLive: false }), {
      takeover: () => Promise.resolve(null),
      find: () => Promise.resolve(++reads === 1 ? view({ leaseLive: false }) : done),
    });
    expect(await new IdempotencyService(completedMeanwhile.port, config).begin(input)).toMatchObject({ kind: 'replay', answer: { status: 201 } });
  });

  it('afterLoss never returns an answer stored under another fingerprint', async () => {
    const other = view({ state: 'completed', storedStatus: 201, storedBody: { ok: true }, fingerprint: 'c'.repeat(64) });
    const service = new IdempotencyService(repo(other).port, config);
    await expect(service.afterLoss(input, FP)).rejects.toMatchObject({ code: 'request_in_progress' });
  });
});

describe('storedAnswerStillCurrent (stored-answer rule: tests 19, 20, 34, 51)', () => {
  const current = { generation: 2, submissionVersion: 3, manifestVersion: 2 };
  it('replays only while every counter the answer depended on is unchanged', () => {
    expect(storedAnswerStillCurrent({ generation: 2, submissionVersion: 3, manifestVersion: 2 }, current)).toBe(true);
    expect(storedAnswerStillCurrent({ generation: 1, submissionVersion: 3, manifestVersion: 2 }, current)).toBe(false); // a restart
    expect(storedAnswerStillCurrent({ generation: 2, submissionVersion: 2, manifestVersion: 2 }, current)).toBe(false); // a replacement
    expect(storedAnswerStillCurrent({ generation: 2, submissionVersion: 3, manifestVersion: 1 }, current)).toBe(false); // a manifest change
  });
  it('a null counter means the answer did not depend on it', () => {
    expect(storedAnswerStillCurrent({ generation: 2, submissionVersion: null, manifestVersion: null }, current)).toBe(true);
    expect(storedAnswerStillCurrent({ generation: null, submissionVersion: null, manifestVersion: null }, current)).toBe(true);
  });
});
