import * as rules from '../domain/object-claim';

/**
 * In-memory model of the claim table; nothing is persisted. Every method is synchronous,
 * so each one reads, decides and writes in a single step that no other caller can split.
 * Claims are frozen and replaced on change, which lets identity serve as a row version.
 */
export class InMemoryClaimStore {
  private readonly claims = new Map<string, rules.ObjectClaim>();
  /** Keys that evidence currently points at. */
  private readonly attached = new Set<string>();

  get(key: string): rules.ObjectClaim | undefined {
    return this.claims.get(key);
  }

  isAttached(key: string): boolean {
    return this.attached.has(key);
  }

  deletionKeys(): string[] {
    return [...this.claims.values()]
      .filter((claim) => claim.kind === 'deletion')
      .map((claim) => claim.key);
  }

  claimForEvidence(key: string, owner: rules.ClaimOwner): rules.ClaimResult {
    return this.apply(rules.claimForEvidence(this.get(key), key, owner));
  }

  attachEvidence(key: string): rules.AttachResult {
    const result = this.apply(rules.attachEvidence(this.get(key)));
    if (result === 'attached') this.attached.add(key);
    return result;
  }

  finalizeEvidence(key: string): rules.FinalizeResult {
    return this.apply(rules.finalizeEvidence(this.get(key)));
  }

  /** Dropping the pointer and flipping the claim happen in the same step. */
  invalidateEvidence(key: string): rules.InvalidateResult {
    const result = this.apply(rules.invalidateEvidence(this.get(key)));
    if (result === 'invalidated') this.attached.delete(key);
    return result;
  }

  /** After a successful delete. Ignored unless the key has a deletion claim. */
  recordDeleted(key: string): void {
    const claim = this.get(key);
    if (claim?.kind === 'deletion' && !claim.confirmedAbsent) {
      this.put({ ...claim, confirmedAbsent: true });
    }
  }

  /** After a "not found". Ignored if the claim changed since `seen` was read. */
  recordNotFound(seen: rules.ObjectClaim): void {
    if (this.get(seen.key) === seen) this.recordDeleted(seen.key);
  }

  /**
   * After finding the object. Counts once per reappearance: ignored if the claim changed
   * since `seen` was read, or the object was never confirmed gone.
   */
  recordFound(seen: rules.ObjectClaim): void {
    if (this.get(seen.key) === seen && seen.confirmedAbsent) {
      this.put({
        ...seen,
        reappeared: seen.reappeared + 1,
        confirmedAbsent: false,
      });
    }
  }

  private apply<Result>(transition: rules.Transition<Result>): Result {
    if (transition.next) this.put(transition.next);
    return transition.result;
  }

  private put(claim: rules.ObjectClaim): void {
    this.claims.set(claim.key, Object.freeze(claim));
  }
}
