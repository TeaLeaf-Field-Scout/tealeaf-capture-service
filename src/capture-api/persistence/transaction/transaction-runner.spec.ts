import { Test } from '@nestjs/testing';
import type { AuthorizationEvaluator } from '../../../authorization/domain/evaluator.types';
import { CaptureHttpError } from '../../../common/errors/error-body';
import { CaptureApiModule } from '../../capture-api.module';
import { CAPTURE_AUTHORIZATION_EVALUATOR } from '../../capture-api.tokens';
import type { CaptureDb, CaptureDbClient } from '../db.port';
import {
  TransactionBoundaryViolation,
  assertNoTransactionOpen,
  guardPort,
  isTransactionOpen,
} from './transaction-boundary';
import { TransactionContext } from './transaction-context';
import { TransactionConflictError, TransactionRunner } from './transaction-runner';

/** A scripted database: records statements; a statement can be made to fail with a SQLSTATE. */
function fakeDb(failures: { match: RegExp; code: string }[] = []) {
  const statements: string[] = [];
  const released: unknown[] = [];
  const client: CaptureDbClient = {
    query: (text: string) => {
      statements.push(text);
      const failure = failures.find((f) => f.match.test(text));
      if (failure) return Promise.reject(Object.assign(new Error('db'), { code: failure.code }));
      return Promise.resolve({ rows: [{ t: '2026-12-22 10:00:00.123456+00' }], rowCount: 1 });
    },
    release: (destroy) => void released.push(destroy),
  };
  const db: CaptureDb = { connect: () => Promise.resolve(client), query: (text, values) => client.query(text, values) };
  return { db, statements, released };
}

describe('TransactionRunner', () => {
  it('runs READ COMMITTED with SET LOCAL lock_timeout, commits, and releases the connection', async () => {
    const { db, statements, released } = fakeDb();
    const result = await new TransactionRunner(db, { lockTimeoutMs: 5000 }).run(() => Promise.resolve(42));
    expect(result).toBe(42);
    expect(statements).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'SET LOCAL lock_timeout = 5000', 'COMMIT']);
    expect(released).toEqual([false]);
  });

  it('rolls back and rethrows the original error', async () => {
    const { db, statements } = fakeDb();
    const boom = new Error('boom');
    await expect(new TransactionRunner(db, { lockTimeoutMs: 5000 }).run(() => Promise.reject(boom))).rejects.toBe(boom);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
  });

  it.each([
    ['55P03', 'lock_timeout'],
    ['40P01', 'deadlock'],
  ])('maps SQLSTATE %s to one typed error answered 409 request_in_progress (%s)', async (code, reason) => {
    const { db } = fakeDb([{ match: /SELECT 1 FROM locked/, code }]);
    const error = await new TransactionRunner(db, { lockTimeoutMs: 5000 })
      .run((ctx) => ctx.lock(1, 'SELECT 1 FROM locked FOR UPDATE', []))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionConflictError);
    expect(error).toBeInstanceOf(CaptureHttpError);
    expect(error).toMatchObject({ code: 'request_in_progress', reason });
  });

  it('does not map other database errors', async () => {
    const { db } = fakeDb([{ match: /bad/, code: '23505' }]);
    const error = await new TransactionRunner(db, { lockTimeoutMs: 5000 }).run((ctx) => ctx.read('SELECT bad', [])).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(TransactionConflictError);
    expect(error).toMatchObject({ code: '23505' });
  });

  it('destroys a connection whose rollback failed (unknown state), never reusing it', async () => {
    const { db, released } = fakeDb([{ match: /ROLLBACK/, code: '08006' }]);
    await new TransactionRunner(db, { lockTimeoutMs: 5000 }).run(() => Promise.reject(new Error('x'))).catch(() => undefined);
    expect(released).toEqual([true]);
  });

  it('rejects a non-positive lock timeout before opening anything', async () => {
    const { db, statements } = fakeDb();
    await expect(new TransactionRunner(db, { lockTimeoutMs: 0 }).run(() => Promise.resolve(1))).rejects.toThrow(/lockTimeoutMs/);
    expect(statements).toEqual([]);
  });

  it('the context offers no way to reach Identity or storage: it holds only the database statements', () => {
    const { db } = fakeDb();
    const ctx = new TransactionContext({ query: (text, values) => db.query(text, values), release: () => undefined });
    const names = [...Object.getOwnPropertyNames(ctx), ...Object.getOwnPropertyNames(Object.getPrototypeOf(ctx))];
    expect(names.filter((n) => /evaluat|authoriz|storage|identity|bucket/i.test(n))).toEqual([]);
  });
});

describe('no authorization or storage call while a transaction is open', () => {
  const evaluate = jest.fn(() => Promise.resolve({ ok: true }));
  const evaluator: AuthorizationEvaluator = { evaluate };

  it('the evaluator provider of the module refuses a call inside a transaction and allows it outside', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        CaptureApiModule.forRoot({
          verifier: { verify: () => Promise.reject(new Error('unused')) },
          evaluator,
          storedPairs: { resolve: () => Promise.resolve(null) },
          persistence: { db: fakeDb().db },
        }),
      ],
    }).compile();
    const guarded = moduleRef.get<AuthorizationEvaluator>(CAPTURE_AUTHORIZATION_EVALUATOR, { strict: false });
    const { db } = fakeDb();
    const runner = new TransactionRunner(db, { lockTimeoutMs: 5000 });
    const request = { subject: 's' } as never;

    await expect(guarded.evaluate(request)).resolves.toEqual({ ok: true }); // outside: fine
    await expect(runner.run(() => guarded.evaluate(request))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
    expect(evaluate).toHaveBeenCalledTimes(1); // the call inside never reached Identity
    await moduleRef.close();
  });

  it('a call from a continuation that outlives the callback is still refused while open, and allowed after it ends', async () => {
    const { db } = fakeDb();
    const runner = new TransactionRunner(db, { lockTimeoutMs: 5000 });
    let after: Promise<void> | undefined;
    await runner.run(async () => {
      await new Promise((r) => setImmediate(r));
      expect(isTransactionOpen()).toBe(true);
      after = new Promise((resolve) => setTimeout(resolve, 5)).then(() => assertNoTransactionOpen('late call'));
    });
    await expect(after).resolves.toBeUndefined(); // the scope closed with the transaction
    expect(isTransactionOpen()).toBe(false);
  });

  it('guardPort protects every method of a storage-like port, at call time', async () => {
    const storage = { put: jest.fn(() => Promise.resolve('stored')), name: 'fake' };
    const guarded = guardPort(storage, 'storage');
    const { db } = fakeDb();
    const runner = new TransactionRunner(db, { lockTimeoutMs: 5000 });
    await expect(guarded.put()).resolves.toBe('stored');
    expect(guarded.name).toBe('fake');
    await expect(runner.run(() => Promise.resolve(guarded.put()))).rejects.toThrow(/storage\.put attempted while a database transaction is open/);
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('a nested transaction is refused', async () => {
    const { db } = fakeDb();
    const runner = new TransactionRunner(db, { lockTimeoutMs: 5000 });
    await expect(runner.run(() => runner.run(() => Promise.resolve(1)))).rejects.toBeInstanceOf(TransactionBoundaryViolation);
  });
});
