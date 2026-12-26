import type { PendingSubmissionReceipt } from '../pending-submissions/pending-submission.receipt';
import type { SubmissionReceipt } from './receipt.reader';

/**
 * Type-level assertions (checked by ts-jest while compiling this file). Route 5 (the receipt in every state) can have
 * `expiresAt: null` (a finalized submission whose pending row is gone); route 1 (create/replace) always has a pending
 * row and keeps a non-null `expiresAt`. A public client treats `expiresAt` as nullable.
 */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertTrue = <T extends true>(): T | undefined => undefined;

assertTrue<Equal<SubmissionReceipt['expiresAt'], string | null>>();
assertTrue<Equal<PendingSubmissionReceipt['expiresAt'], string>>();
// The route-5 receipt must be able to hold a null expiry; the route-1 receipt must not.
assertTrue<null extends SubmissionReceipt['expiresAt'] ? true : false>();
assertTrue<null extends PendingSubmissionReceipt['expiresAt'] ? false : true>();

describe('receipt types', () => {
  it('route 5 receipt: expiresAt is nullable; route 1 receipt: not (checked at compile time above)', () => {
    const finalizedGone: Pick<SubmissionReceipt, 'expiresAt'> = { expiresAt: null };
    const live: Pick<PendingSubmissionReceipt, 'expiresAt'> = { expiresAt: '2026-12-27T11:11:06.000Z' };
    expect(finalizedGone.expiresAt).toBeNull();
    expect(typeof live.expiresAt).toBe('string');
  });
});
