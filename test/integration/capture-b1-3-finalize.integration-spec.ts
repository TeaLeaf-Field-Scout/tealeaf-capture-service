import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  OTHER_ESTATE_ID,
  TEST_DB,
  applyMigrations,
  expectCode,
  expectRule,
  fenceOf,
  newOwner,
  openPool,
  requireEnv,
  seedObservation,
  seedImageWithClaim,
  seedSubmission,
  whereParams,
  type Owner,
} from './support/capture-db';
import { finalizeSubmission } from './support/finalize-sql';
import { isRowLocked, keyParams, newEntryKey, reserve, sleep, takeover, type EntryKey } from './support/idempotency-sql';

jest.setTimeout(40_000);

const suite = process.env.RUN_INTEGRATION_TESTS === 'true' ? describe : describe.skip;

/**
 * Team Leader condition 5 (cross-table transitions): the finalize transaction as raw SQL, in the lock order of
 * section 6, against real PostgreSQL as capture_runtime. The helper lives in support/finalize-sql.ts.
 * The lock order of the REAL B2 operations is not proven here: that waits for B2.
 */
suite('Capture B1.3 finalize transaction (capture_test_db)', () => {
  let runtime: Pool;
  let migrator: Pool;

  beforeAll(async () => {
    migrator = await openPool(requireEnv('TEST_MIGRATOR_DATABASE_URL'), TEST_DB, 'capture_migrator');
    await applyMigrations(migrator);
    runtime = await openPool(requireEnv('TEST_DATABASE_URL'), TEST_DB, 'capture_runtime');
  });
  afterAll(async () => {
    if (runtime) {
      await runtime.query(`DELETE FROM pending_submissions WHERE resource_type = 'synthetic_resource' AND state <> 'finalized'`);
      await runtime.end();
    }
    await migrator?.end();
  });

  /** A submission ready to finalize: fence + pending + `photos` validated images with evidence claims + a reserved entry. */
  const ready = async (photos = 2, leaseSeconds = 30) => {
    const owner = newOwner();
    await seedSubmission(runtime, owner);
    const keys: string[] = [];
    for (let i = 0; i < photos; i += 1) {
      const imageId = randomUUID();
      keys.push(await seedImageWithClaim(runtime, owner, imageId));
      await runtime.query(
        `UPDATE pending_images SET status = 'validated', validated_at = now(), updated_at = now()
          WHERE client_image_id = $1 AND user_id = $2`,
        [imageId, owner.userId],
      );
    }
    const key = newEntryKey(owner.userId, 'finalize');
    expect(await reserve(runtime, key, { clientId: owner.clientId, leaseSeconds })).toBe(true);
    return { owner, key, keys };
  };

  const count = async (table: string, owner: Owner) =>
    (
      await runtime.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        whereParams(owner),
      )
    ).rows[0].n as number;
  const entryState = async (key: EntryKey) =>
    (
      await runtime.query(
        'SELECT state, owner_epoch FROM idempotency_entries WHERE user_id = $1 AND operation = $2 AND idempotency_key = $3',
        keyParams(key),
      )
    ).rows[0];
  const claimsFinalized = async (keys: string[]) =>
    (await runtime.query('SELECT finalized FROM object_key_claims WHERE object_key = ANY($1)', [keys])).rows.map(
      (r) => r.finalized as boolean,
    );

  /** Everything the finalize writes is absent and the submission is untouched. */
  const expectUntouched = async (owner: Owner, key: EntryKey, keys: string[], epoch = 1) => {
    expect(await count('observations', owner)).toBe(0);
    expect(await count('observation_images', owner)).toBe(0);
    const fence = await fenceOf(runtime, owner);
    expect(fence.last_state).toBe('evidence_pending');
    expect(fence.observation_id).toBeNull();
    expect(await claimsFinalized(keys)).toEqual(keys.map(() => false));
    expect(await entryState(key)).toMatchObject({ state: 'reserved', owner_epoch: epoch });
  };

  it('succeeds: observation, revision 1, images, fence, claims and the idempotency entry change together', async () => {
    const { owner, key, keys } = await ready(3);
    const steps: string[] = [];
    const result = await finalizeSubmission(runtime, key, 1, owner, {
      onStep: async (step) => {
        steps.push(step);
      },
    });
    expect(result.outcome).toBe('committed');
    // the lock order of section 6, as executed by the helper
    expect(steps).toEqual(['lock0', 'fence', 'pending', 'images', 'claims', 'writes']);
    const fence = await fenceOf(runtime, owner);
    expect(fence).toMatchObject({ last_state: 'finalized', observation_id: result.observationId });
    expect(await claimsFinalized(keys)).toEqual([true, true, true]);
    const { rows: obs } = await runtime.query('SELECT * FROM observations WHERE id = $1', [result.observationId]);
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({ revision_number: 1, state: 'evidence_complete', estate_id: fence.estate_id });
    expect(typeof obs[0].business_id).toBe('string'); // bigint: the sequence value, kept as a number in the database
    const { rows: revs } = await runtime.query('SELECT * FROM observation_revisions WHERE observation_id = $1', [result.observationId]);
    expect(revs).toHaveLength(1);
    expect(revs[0].id).toBe(obs[0].current_revision_id);
    expect(revs[0].revision_number).toBe(1);
    expect(await count('observation_images', owner)).toBe(3);
    expect(await entryState(key)).toMatchObject({ state: 'completed', owner_epoch: 1 });
  });

  it('business ids come from the sequences: increasing, gaps allowed, never reused after a rollback', async () => {
    const a = await ready(1);
    const b = await ready(1);
    const failing = await ready(1);
    const first = await finalizeSubmission(runtime, a.key, 1, a.owner);
    // a rolled-back finalize consumes sequence values that are never handed out again
    await expectCode(
      finalizeSubmission(runtime, failing.key, 1, failing.owner, { observationOverrides: { estate_id: OTHER_ESTATE_ID } }),
      '23503',
    );
    const second = await finalizeSubmission(runtime, b.key, 1, b.owner);
    const ids = (await runtime.query('SELECT id, business_id::bigint AS n FROM observations WHERE id = ANY($1) ORDER BY id', [
      [first.observationId, second.observationId],
    ])).rows;
    const byId = new Map(ids.map((r) => [r.id as string, BigInt(r.n)]));
    const n1 = byId.get(first.observationId as string) as bigint;
    const n2 = byId.get(second.observationId as string) as bigint;
    expect(n2 > n1).toBe(true);
    expect(n2 - n1 >= 2n).toBe(true); // the rolled-back attempt in between left a gap
    // the failed submission still finalizes later, with a new, larger number
    const retried = await finalizeSubmission(runtime, failing.key, 1, failing.owner);
    expect(retried.outcome).toBe('committed');
    const n3 = BigInt(
      (await runtime.query('SELECT business_id::bigint AS n FROM observations WHERE id = $1', [retried.observationId])).rows[0].n,
    );
    expect(n3 > n2).toBe(true);
  });

  it('a claim row count that differs from the photo count aborts everything', async () => {
    const { owner, key, keys } = await ready(2);
    // one claim becomes a deletion claim (allowed while not finalized): the evidence-only UPDATE matches one row of two
    await runtime.query(`UPDATE object_key_claims SET kind = 'deletion', updated_at = now() WHERE object_key = $1`, [keys[0]]);
    const result = await finalizeSubmission(runtime, key, 1, owner);
    expect(result.outcome).toBe('count_mismatch');
    expect(await count('observations', owner)).toBe(0);
    expect(await count('observation_images', owner)).toBe(0);
    expect(await claimsFinalized(keys)).toEqual([false, false]);
    expect((await fenceOf(runtime, owner)).last_state).toBe('evidence_pending');
    expect(await entryState(key)).toMatchObject({ state: 'reserved' });
  });

  it('an image that is not validated is not finalized', async () => {
    const { owner, key, keys } = await ready(1);
    const extra = randomUUID();
    keys.push(await seedImageWithClaim(runtime, owner, extra)); // declared only
    expect((await finalizeSubmission(runtime, key, 1, owner)).outcome).toBe('incomplete');
    await expectUntouched(owner, key, keys);
  });

  it('an old-epoch owner cannot finalize; the new owner can', async () => {
    const { owner, key, keys } = await ready(2, 1);
    await sleep(1300); // the 1 second lease runs out
    const newEpoch = await takeover(runtime, key, 1, 30);
    expect(newEpoch).toBe(2);
    expect((await finalizeSubmission(runtime, key, 1, owner)).outcome).toBe('not_owner');
    await expectUntouched(owner, key, keys, 2);
    expect((await finalizeSubmission(runtime, key, 2, owner)).outcome).toBe('committed');
    expect(await entryState(key)).toMatchObject({ state: 'completed', owner_epoch: 2 });
  });

  it('a lease that runs out during the finalize loses everything at completion', async () => {
    const { owner, key, keys } = await ready(2, 1);
    const result = await finalizeSubmission(runtime, key, 1, owner, {
      // lock 0 was taken with a live lease; the lease runs out while the transaction is open
      onStep: async (step) => {
        if (step === 'writes') await sleep(1400);
      },
    });
    expect(result.outcome).toBe('lost_lease');
    await expectUntouched(owner, key, keys);
  });

  it('a second finalize of the same client_id is refused (state check, then the claim rule, then the unique constraints)', async () => {
    const { owner, key, keys } = await ready(2);
    const first = await finalizeSubmission(runtime, key, 1, owner);
    expect(first.outcome).toBe('committed');
    // with preconditions: refused at the fence
    const again = newEntryKey(owner.userId, 'finalize');
    await reserve(runtime, again, { clientId: owner.clientId });
    expect((await finalizeSubmission(runtime, again, 1, owner)).outcome).toBe('already_finalized');
    // without preconditions: the finalized claims refuse to change
    await expectRule(finalizeSubmission(runtime, again, 1, owner, { skipPreconditions: true }), 'claim_finalized_immutable');
    // the unique constraints alone (inserting the same business rows by hand)
    await expectCode(seedObservation(runtime, owner), '23505'); // UNIQUE (user_id, resource_type, client_id)
    const dupImage = await runtime.query('SELECT * FROM observation_images WHERE user_id = $1 LIMIT 1', [owner.userId]);
    const img = dupImage.rows[0];
    await expectCode(
      runtime.query(
        `INSERT INTO observation_images (observation_id, user_id, resource_type, client_id, client_image_id, generation, object_key, content_type, size_bytes, sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [img.observation_id, owner.userId, owner.resourceType, owner.clientId, img.client_image_id, img.generation, img.object_key, img.content_type, img.size_bytes, img.sha256],
      ),
      '23505',
    );
    expect(await claimsFinalized(keys)).toEqual([true, true]);
    expect(await count('observations', owner)).toBe(1);
    expect(await entryState(again)).toMatchObject({ state: 'reserved' }); // never completed
  });

  it('two concurrent finalizes of the same submission: exactly one wins (the fence lock decides)', async () => {
    const { owner, key } = await ready(2);
    const other = newEntryKey(owner.userId, 'finalize');
    await reserve(runtime, other, { clientId: owner.clientId });
    let second: Promise<unknown> | undefined;
    const first = finalizeSubmission(runtime, key, 1, owner, {
      onStep: async (step) => {
        if (step !== 'fence') return;
        // the first holds the fence lock; the second queues behind it
        second = finalizeSubmission(runtime, other, 1, owner, { lockTimeoutMs: 8000 });
        for (let i = 0; i < 50 && !(await isRowLocked(runtime, 'capture_generation_fence', 'user_id = $1 AND resource_type = $2 AND client_id = $3', whereParams(owner))); i += 1) {
          await sleep(50);
        }
        await sleep(300); // give the second time to reach (and block on) the fence row
      },
    });
    const results = [await first, await (second as Promise<unknown>)];
    const outcomes = results.map((r) => (r as { outcome: string }).outcome).sort();
    expect(outcomes).toEqual(['already_finalized', 'committed']);
    expect(await count('observations', owner)).toBe(1);
    expect(await count('observation_images', owner)).toBe(2);
    const done = [await entryState(key), await entryState(other)].map((e) => e.state).sort((x, y) => x.localeCompare(y));
    expect(done).toEqual(['completed', 'reserved']); // the loser completed nothing
  });

  it('two concurrent finalizes without the state check: the second still cannot write (claims and unique constraints)', async () => {
    const { owner, key } = await ready(2);
    const other = newEntryKey(owner.userId, 'finalize');
    await reserve(runtime, other, { clientId: owner.clientId });
    let second: Promise<unknown> | undefined;
    const first = finalizeSubmission(runtime, key, 1, owner, {
      skipPreconditions: true,
      onStep: async (step) => {
        if (step !== 'fence') return;
        second = finalizeSubmission(runtime, other, 1, owner, { skipPreconditions: true, lockTimeoutMs: 8000 }).catch((e: Error) => e);
        await sleep(500);
      },
    });
    const a = await first;
    const b = await (second as Promise<unknown>);
    expect((a as { outcome: string }).outcome).toBe('committed');
    expect(b).toBeInstanceOf(Error);
    expect((b as Error).message).toMatch(/capture_rule:claim_finalized_immutable/);
    expect(await count('observations', owner)).toBe(1);
  });

  it('an observation whose estate/division pair differs from the fence is refused and nothing is written', async () => {
    const { owner, key, keys } = await ready(1);
    await expectCode(
      finalizeSubmission(runtime, key, 1, owner, { observationOverrides: { estate_id: OTHER_ESTATE_ID } }),
      '23503',
    );
    await expectUntouched(owner, key, keys);
  });

  it('an observation of another submission cannot be attached to this fence row', async () => {
    const a = await ready(1);
    const b = await ready(1);
    const done = await finalizeSubmission(runtime, a.key, 1, a.owner);
    await expectCode(
      runtime.query(
        `UPDATE capture_generation_fence SET last_state = 'finalized', observation_id = $4
          WHERE user_id = $1 AND resource_type = $2 AND client_id = $3`,
        [...whereParams(b.owner), done.observationId],
      ),
      '23505',
    );
    expect((await fenceOf(runtime, b.owner)).last_state).toBe('evidence_pending');
  });
});
