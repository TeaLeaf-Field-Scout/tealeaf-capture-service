import { randomObjectKey } from '../../infrastructure/storage/object-key';
import { SyntheticObjectStorage } from '../../infrastructure/storage/synthetic-storage';
import { InMemoryClaimStore } from '../infrastructure/in-memory-claim-store';
import { reconcileObject, sweepDeletionClaims } from './reconcile-object';

const KEY = 'synthetic-key-1';
const owner = { submissionId: 'sub-000001', imageId: 'IMG-000001' };
const otherOwner = { submissionId: 'sub-000002', imageId: 'IMG-000002' };

const write = (storage: SyntheticObjectStorage, key = KEY) =>
  storage.putObject({
    key,
    body: Buffer.from('synthetic'),
    contentType: 'image/jpeg',
  });

function setup() {
  const claims = new InMemoryClaimStore();
  const storage = new SyntheticObjectStorage();
  const reconcile = () => reconcileObject(claims, storage, KEY);
  return { claims, storage, reconcile };
}

/** A claimed, written and attached object. */
async function uploaded() {
  const context = setup();
  context.claims.claimForEvidence(KEY, owner);
  await write(context.storage);
  context.claims.attachEvidence(KEY);
  return context;
}

describe('claims', () => {
  it('holds exactly one claim per key and leaves it unchanged', () => {
    const { claims } = setup();
    expect(claims.claimForEvidence(KEY, owner)).toBe('claimed');
    const first = claims.get(KEY);
    expect(claims.claimForEvidence(KEY, otherOwner)).toBe('already_claimed');
    expect(claims.get(KEY)).toBe(first);
    expect(first).toStrictEqual({
      key: KEY,
      kind: 'evidence',
      finalized: false,
      reappeared: 0,
      confirmedAbsent: false,
      ...owner,
    });
  });

  it('cannot be edited through a returned claim', () => {
    const { claims } = setup();
    claims.claimForEvidence(KEY, owner);
    expect(Object.isFrozen(claims.get(KEY))).toBe(true);
  });

  it('turns unfinalized evidence into a deletion claim, idempotently', () => {
    const { claims } = setup();
    claims.claimForEvidence(KEY, owner);
    claims.attachEvidence(KEY);
    expect(claims.invalidateEvidence(KEY)).toBe('invalidated');
    const deletion = claims.get(KEY);
    expect(deletion).toMatchObject({ kind: 'deletion', ...owner });
    expect(claims.isAttached(KEY)).toBe(false);
    expect(claims.invalidateEvidence(KEY)).toBe('already_deletion');
    expect(claims.get(KEY)).toBe(deletion);
  });

  it('never invalidates finalized evidence', () => {
    const { claims } = setup();
    claims.claimForEvidence(KEY, owner);
    claims.attachEvidence(KEY);
    expect(claims.finalizeEvidence(KEY)).toBe('finalized');
    const finalized = claims.get(KEY);
    expect(claims.invalidateEvidence(KEY)).toBe('refused_finalized');
    expect(claims.finalizeEvidence(KEY)).toBe('already_finalized');
    expect(claims.get(KEY)).toBe(finalized);
    expect(claims.isAttached(KEY)).toBe(true);
  });

  it('never reverts, finalizes, attaches or reclaims a deletion claim', () => {
    const { claims } = setup();
    claims.claimForEvidence(KEY, owner);
    claims.invalidateEvidence(KEY);
    const deletion = claims.get(KEY);
    expect(claims.finalizeEvidence(KEY)).toBe('deletion_claimed');
    expect(claims.attachEvidence(KEY)).toBe('deletion_claimed');
    expect(claims.claimForEvidence(KEY, owner)).toBe('deletion_claimed');
    expect(claims.claimForEvidence(KEY, otherOwner)).toBe('deletion_claimed');
    expect(claims.get(KEY)).toBe(deletion);
    expect(claims.isAttached(KEY)).toBe(false);
  });

  it('refuses every transition on a missing claim', () => {
    const { claims } = setup();
    expect(claims.attachEvidence(KEY)).toBe('no_claim');
    expect(claims.finalizeEvidence(KEY)).toBe('no_claim');
    expect(claims.invalidateEvidence(KEY)).toBe('no_claim');
    expect(claims.get(KEY)).toBeUndefined();
    expect(claims.isAttached(KEY)).toBe(false);
  });
});

describe('reconciliation', () => {
  it('never deletes an object without a claim', async () => {
    const { storage, reconcile } = setup();
    await write(storage);
    expect((await reconcile()).outcome).toBe('skipped_no_claim');
    expect(storage.has(KEY)).toBe(true);
  });

  it('never deletes evidence that was not invalidated, even unattached', async () => {
    const { claims, storage, reconcile } = setup();
    claims.claimForEvidence(KEY, owner);
    await write(storage);
    expect((await reconcile()).outcome).toBe('skipped_evidence');
    claims.finalizeEvidence(KEY);
    expect((await reconcile()).outcome).toBe('skipped_evidence');
    await expect(sweepDeletionClaims(claims, storage)).resolves.toEqual([]);
    expect(storage.calls.deleteObject).toBe(0);
    expect(storage.has(KEY)).toBe(true);
  });

  it('deletes the object of a deletion claim', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    expect((await reconcile()).outcome).toBe('deleted');
    expect(storage.has(KEY)).toBe(false);
    expect((await reconcile()).outcome).toBe('already_absent');
    expect(claims.get(KEY)).toMatchObject({
      reappeared: 0,
      confirmedAbsent: true,
    });
  });

  it('deletes a late write again, counts it and keeps it unattachable', async () => {
    const { claims, storage, reconcile } = setup();
    claims.claimForEvidence(KEY, owner);
    const delayed = storage.hold('putObject');
    const pending = write(storage);
    await delayed.reached;

    claims.invalidateEvidence(KEY);
    expect((await reconcile()).outcome).toBe('already_absent');
    delayed.release();
    await pending;
    expect(storage.has(KEY)).toBe(true);
    expect(claims.attachEvidence(KEY)).toBe('deletion_claimed');

    expect((await reconcile()).outcome).toBe('deleted');
    expect(storage.has(KEY)).toBe(false);
    expect(claims.get(KEY)).toMatchObject({ kind: 'deletion', reappeared: 1 });

    await write(storage);
    await sweepDeletionClaims(claims, storage);
    expect(storage.has(KEY)).toBe(false);
    expect(claims.get(KEY)?.reappeared).toBe(2);
    expect(claims.claimForEvidence(KEY, otherOwner)).toBe('deletion_claimed');
  });

  it('reports a failed delete, records nothing and retries', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    storage.failNextDeletes();
    await expect(reconcile()).resolves.toEqual({
      key: KEY,
      outcome: 'failed',
      error: 'unknown',
    });
    expect(storage.has(KEY)).toBe(true);
    expect(claims.get(KEY)?.confirmedAbsent).toBe(false);
    expect((await reconcile()).outcome).toBe('deleted');
    expect(claims.get(KEY)?.reappeared).toBe(0);
  });

  it('counts a reappearance once however many deletes it takes', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    await reconcile();
    await write(storage);
    storage.failNextDeletes(2);
    await reconcile();
    await reconcile();
    expect((await reconcile()).outcome).toBe('deleted');
    expect(claims.get(KEY)?.reappeared).toBe(1);
  });

  it('does not treat an unavailable store as a deletion', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    storage.setUnavailable(true);
    await expect(reconcile()).resolves.toMatchObject({
      outcome: 'failed',
      error: 'unavailable',
    });
    expect(claims.get(KEY)?.confirmedAbsent).toBe(false);
    storage.setUnavailable(false);
    expect(storage.has(KEY)).toBe(true);
    expect((await reconcile()).outcome).toBe('deleted');
  });

  it('reports each key in a sweep and carries on after a failure', async () => {
    const { claims, storage } = setup();
    for (const key of ['a', 'b']) {
      claims.claimForEvidence(key, owner);
      await write(storage, key);
      claims.invalidateEvidence(key);
    }
    storage.failNextDeletes();
    const results = await sweepDeletionClaims(claims, storage);
    expect(results.map((r) => [r.key, r.outcome])).toEqual([
      ['a', 'failed'],
      ['b', 'deleted'],
    ]);
  });
});

describe('interleaved callers', () => {
  it('reconciliation vs attach: attach cannot win once invalidated', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    const deleting = storage.hold('deleteObject');
    const sweep = reconcile();
    await deleting.reached;

    expect(claims.attachEvidence(KEY)).toBe('deletion_claimed');
    expect(claims.claimForEvidence(KEY, otherOwner)).toBe('deletion_claimed');
    deleting.release();

    expect((await sweep).outcome).toBe('deleted');
    expect(claims.get(KEY)).toMatchObject({ kind: 'deletion', ...owner });
    expect(claims.isAttached(KEY)).toBe(false);
  });

  it.each(['finalize first', 'cleanup first'])(
    'cleanup vs finalize, %s: finalized evidence is never deleted',
    async (order) => {
      const { claims, storage, reconcile } = await uploaded();
      const cleanup = async () => {
        claims.invalidateEvidence(KEY);
        await reconcile();
      };
      const finalize = async () => claims.finalizeEvidence(KEY);
      await Promise.all(
        order === 'finalize first'
          ? [finalize(), cleanup()]
          : [cleanup(), finalize()],
      );

      const finalized = order === 'finalize first';
      expect(claims.get(KEY)).toMatchObject({
        kind: finalized ? 'evidence' : 'deletion',
        finalized,
      });
      expect(storage.has(KEY)).toBe(finalized);
      expect(claims.isAttached(KEY)).toBe(finalized);
    },
  );

  it('cleanup that started before finalize leaves the object alone', async () => {
    const { claims, storage, reconcile } = await uploaded();
    const early = reconcile();
    expect(claims.finalizeEvidence(KEY)).toBe('finalized');
    expect((await early).outcome).toBe('skipped_evidence');
    expect(storage.has(KEY)).toBe(true);
  });

  it('two sweeps count one reappearance once', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    await reconcile();
    await write(storage);

    const first = storage.hold('getObjectMetadata');
    const second = storage.hold('getObjectMetadata');
    const sweeps = [reconcile(), reconcile()];
    await Promise.all([first.reached, second.reached]);
    first.release();
    second.release();
    await Promise.all(sweeps);

    expect(claims.get(KEY)?.reappeared).toBe(1);
    expect(storage.has(KEY)).toBe(false);
  });

  it('a stale "not found" does not hide a newer observation', async () => {
    const { claims, storage, reconcile } = await uploaded();
    claims.invalidateEvidence(KEY);
    const seen = claims.get(KEY)!;
    await reconcile();
    await write(storage);
    storage.failNextDeletes();
    await reconcile();
    const current = claims.get(KEY);
    claims.recordNotFound(seen);
    expect(claims.get(KEY)).toBe(current);
  });
});

describe('SyntheticObjectStorage', () => {
  it('counts calls and returns what was written', async () => {
    const storage = new SyntheticObjectStorage();
    await write(storage);
    const { stream, metadata } = await storage.getObject(KEY);
    expect(Buffer.concat(await stream.toArray()).toString()).toBe('synthetic');
    expect(metadata).toMatchObject({ contentLength: 9 });
    await expect(
      storage.createReadUrl({ key: KEY, expiresInSeconds: 60 }),
    ).resolves.toContain('synthetic://');
    await storage.deleteObject(KEY);
    await storage.deleteObject(KEY);
    await expect(storage.getObjectMetadata(KEY)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(storage.calls).toEqual({
      putObject: 1,
      getObject: 1,
      getObjectMetadata: 1,
      deleteObject: 2,
      createReadUrl: 1,
    });
  });

  it('fails every operation while unavailable', async () => {
    const storage = new SyntheticObjectStorage();
    storage.setUnavailable(true);
    const unavailable = { code: 'unavailable' };
    await expect(write(storage)).rejects.toMatchObject(unavailable);
    await expect(storage.deleteObject(KEY)).rejects.toMatchObject(unavailable);
    await expect(storage.getObject(KEY)).rejects.toMatchObject(unavailable);
    expect(storage.has(KEY)).toBe(false);
  });

  it('applies a held write only after release', async () => {
    const storage = new SyntheticObjectStorage();
    const held = storage.hold('putObject');
    const pending = write(storage);
    await held.reached;
    expect(storage.has(KEY)).toBe(false);
    held.release();
    await pending;
    expect(storage.has(KEY)).toBe(true);
  });
});

describe('randomObjectKey', () => {
  it('takes no input and returns a new opaque key each time', () => {
    expect(randomObjectKey).toHaveLength(0);
    const keys = new Set(Array.from({ length: 100 }, randomObjectKey));
    expect(keys.size).toBe(100);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f-]{36}$/);
  });
});
