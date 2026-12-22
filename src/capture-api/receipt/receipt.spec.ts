import { CaptureApiModule } from '../capture-api.module';
import type { CaptureDb } from '../persistence/db.port';
import { ReceiptController } from './receipt.controller';
import { PgReceiptReader, RECEIPT_READER } from './receipt.reader';

const KEY = { userId: 'u', resourceType: 'observation', clientId: 'c' };
const EST = '5b1c3f0a-2d4e-4b6a-8c7d-9e0f1a2b3c4d';
const DIV = '6c2d4e1b-3e5f-4c7b-9d8e-0f1a2b3c4d5e';
const base = {
  f_generation: 2, last_state: 'evidence_pending', estate_id: EST, division_id: DIV, last_submission_version: 3,
  last_manifest_version: 2, expired_at: null, obs_business_id: null, p_generation: 2, p_state: 'evidence_pending',
  p_submission_version: 4, p_manifest_version: 2, p_expires_at: new Date('2026-12-27T11:11:06Z'), lapsed: false,
  images: [{ id: 'i1', status: 'validated' }],
};
const reader = (row: Record<string, unknown> | null) => {
  const queries: string[] = [];
  const db = { query: async (text: string) => { queries.push(text); return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }; }, connect: () => { throw new Error('no transaction'); } } as unknown as CaptureDb;
  return { reader: new PgReceiptReader(db, { resourceType: 'observation' }), queries };
};

describe('receipt reader', () => {
  it('is a single read-only statement that selects no sensitive column', async () => {
    const { reader: r, queries } = reader(base);
    await r.read(KEY);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|FOR\s+UPDATE/i);
    expect(queries[0]).not.toMatch(/latitude|longitude|notes|details|object_key|sha256|snapshot|stored_body/i);
  });
  it('no fence row is null (the route answers 404)', async () => {
    expect(await reader(null).reader.read(KEY)).toBeNull();
  });
  it('uses the pending counters while the pending row exists, the fence counters after', async () => {
    const live = await reader(base).reader.read(KEY);
    expect(live).toMatchObject({ state: 'evidence_pending', submissionVersion: 4, manifestVersion: 2, restartAllowed: false, expiresAt: '2026-12-27T11:11:06.000Z' });
    const gone = await reader({ ...base, p_generation: null, p_state: null, p_expires_at: null, images: [] }).reader.read(KEY);
    expect(gone).toMatchObject({ submissionVersion: 3, manifestVersion: 2, images: [], expiresAt: null });
  });
  it('a lapsed pending row is expired, restartable, its photos deleted', async () => {
    const r = await reader({ ...base, lapsed: true }).reader.read(KEY);
    expect(r).toMatchObject({ state: 'expired', restartAllowed: true, observationId: null });
    expect(r?.images).toEqual([{ clientImageId: 'i1', status: 'deleted', imageId: null }]);
  });
  it('an expired fence without a pending row answers with the expiry time itself', async () => {
    const at = new Date('2026-12-26T00:00:00Z');
    const r = await reader({ ...base, last_state: 'expired', p_generation: null, p_expires_at: null, expired_at: at, images: [] }).reader.read(KEY);
    expect(r).toMatchObject({ state: 'expired', restartAllowed: true, expiresAt: at.toISOString(), images: [] });
  });
  it('finalized: OBS, OBSR and IMG business ids, photos validated', async () => {
    const r = await reader({ ...base, last_state: 'finalized', obs_business_id: '123', images: [{ id: 'i1', bid: '311' }] }).reader.read(KEY);
    expect(r).toMatchObject({ state: 'finalized', observationId: 'OBS-000123', revisionId: 'OBSR-000123-1', restartAllowed: false });
    expect(r?.images).toEqual([{ clientImageId: 'i1', status: 'validated', imageId: 'IMG-000311' }]);
  });
  it('a finalized fence without its observation fails instead of guessing', async () => {
    await expect(reader({ ...base, last_state: 'finalized' }).reader.read(KEY)).rejects.toThrow();
  });
});

describe('route 5 composition', () => {
  const ports = (withDb: boolean) =>
    ({
      verifier: { verify: () => undefined }, evaluator: { evaluate: () => undefined }, storedPairs: { find: () => undefined },
      ...(withDb ? { persistence: { db: { connect: () => undefined, query: () => undefined } } } : {}),
    }) as never;
  it('exists with a database (no storage needed) and not without one', () => {
    const withDb = CaptureApiModule.forRoot(ports(true));
    expect(withDb.controllers).toContain(ReceiptController);
    expect((withDb.providers ?? []).map((p) => (typeof p === 'object' && 'provide' in p ? p.provide : p))).toContain(RECEIPT_READER);
    expect(CaptureApiModule.forRoot(ports(false)).controllers ?? []).not.toContain(ReceiptController);
  });
});
