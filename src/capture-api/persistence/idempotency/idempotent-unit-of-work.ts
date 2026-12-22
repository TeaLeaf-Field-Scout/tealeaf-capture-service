import { TransactionRunner } from '../transaction/transaction-runner';
import type { TransactionContext } from '../transaction/transaction-context';
import type { IdempotencyRepository, StoredAnswerInput } from './idempotency.repository';
import type { IdempotencyService, Ownership, StoredAnswerView } from './idempotency.service';

/** Thrown inside the transaction when lock 0 or the completion shows the caller no longer owns the entry. */
export class OwnershipLostError extends Error {
  constructor(readonly stage: 'lock' | 'completion') {
    super(`idempotency ownership lost at ${stage}`);
    this.name = 'OwnershipLostError';
  }
}

/** What the business work returns: its value and, when it succeeded, the answer to store under the key. */
export interface AtomicWork<T> {
  value: T;
  /** Absent: nothing is stored (a business failure; the transaction commits only what the work wrote, usually nothing). */
  answer?: StoredAnswerInput;
}

export type AtomicResult<T> =
  | { kind: 'completed'; value: T; answer: StoredAnswerInput }
  | { kind: 'unanswered'; value: T }
  | { kind: 'replay'; answer: StoredAnswerView };

/**
 * The one function handlers of B2.5 to B2.8 call: the business mutation and the stored answer in ONE transaction.
 *
 * 1. BEGIN, then lock 0 (the caller's own entry, step 0 of the single lock order: before the fence).
 * 2. The work runs (fence, pending, images, claims, new rows, in order).
 * 3. Completion: reserved to completed for this epoch with the lease re-checked using a NEW clock_timestamp().
 * Zero rows at 1 or 3 rolls the whole transaction back (no business change) and the caller is answered with the
 * stored answer if the entry completed with the same fingerprint, otherwise 409 request_in_progress.
 * No Identity or storage call is possible inside (the B2.2 guard stays).
 */
export class IdempotentUnitOfWork {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly repo: IdempotencyRepository,
    private readonly service: IdempotencyService,
  ) {}

  /**
   * `beforeCommit` (optional, B2.5) runs inside the transaction after the completion and immediately before COMMIT,
   * with every lock still held: the place for the authorization age check. Not run when the work stored no answer
   * (nothing protected is committed then). Throwing there rolls everything back.
   */
  async run<T>(
    ownership: Ownership,
    work: (ctx: TransactionContext) => Promise<AtomicWork<T>>,
    options: { beforeCommit?: () => void | Promise<void> } = {},
  ): Promise<AtomicResult<T>> {
    try {
      return await this.runner.run(async (ctx) => {
        if (!(await this.repo.lockOwnEntry(ctx, ownership, ownership.epoch))) throw new OwnershipLostError('lock');
        const result = await work(ctx);
        if (!result.answer) return { kind: 'unanswered' as const, value: result.value }; // nothing protected is committed
        if (!(await this.repo.complete(ctx, ownership, ownership.epoch, result.answer))) throw new OwnershipLostError('completion');
        await options.beforeCommit?.();
        return { kind: 'completed' as const, value: result.value, answer: result.answer };
      });
    } catch (error) {
      if (error instanceof OwnershipLostError) return this.service.afterLoss(ownership, ownership.fingerprint);
      throw error;
    }
  }
}
