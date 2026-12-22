/**
 * The single lock order of every Capture state change (B1 design, state design draft 4):
 * 0 idempotency entry, 1 fence, 2 pending row, 3 images (client_image_id order), 4 claims (object_key order),
 * 5 new rows. Taking a step lower than one already held is a programming error and throws.
 */
export const LOCK_STEP = {
  idempotency: 0,
  fence: 1,
  pending: 2,
  images: 3,
  claims: 4,
  newRows: 5,
} as const;

export type LockStep = (typeof LOCK_STEP)[keyof typeof LOCK_STEP];

const NAMES = ['idempotency', 'fence', 'pending', 'images', 'claims', 'newRows'];
export const stepName = (step: LockStep): string => NAMES[step];

/** A lock was requested out of order (or rows of one step were locked out of key order). Never a request error. */
export class LockOrderViolation extends Error {
  constructor(message: string) {
    super(`lock order violation: ${message}`);
    this.name = 'LockOrderViolation';
  }
}

export class LockOrderGuard {
  private readonly held = new Set<LockStep>();
  private highest = -1;
  private readonly lastKey = new Map<LockStep, string>();

  /** Registers the acquisition of `step` (a no-op for a step already held). */
  acquire(step: LockStep): void {
    if (this.held.has(step)) return;
    if (step < this.highest) {
      throw new LockOrderViolation(
        `${stepName(step)} (${step}) requested after ${stepName(this.highest as LockStep)} (${this.highest})`,
      );
    }
    this.held.add(step);
    this.highest = step;
  }

  isHeld(step: LockStep): boolean {
    return this.held.has(step);
  }

  /** Rows of one step must be locked in ascending key order (images by client_image_id, claims by object_key). */
  checkKeyOrder(step: LockStep, keys: readonly string[]): void {
    let previous = this.lastKey.get(step);
    for (const key of keys) {
      if (previous !== undefined && key < previous) {
        throw new LockOrderViolation(`${stepName(step)} row ${key} locked after ${previous}`);
      }
      previous = key;
    }
    if (previous !== undefined) this.lastKey.set(step, previous);
  }
}
