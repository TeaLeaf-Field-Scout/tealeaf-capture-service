import { LOCK_STEP, LockOrderGuard, LockOrderViolation } from './lock-order';

describe('LockOrderGuard (0 idempotency, 1 fence, 2 pending, 3 images, 4 claims, 5 new rows)', () => {
  it('accepts every step in ascending order, skipping steps that do not exist', () => {
    const guard = new LockOrderGuard();
    for (const step of [LOCK_STEP.idempotency, LOCK_STEP.fence, LOCK_STEP.pending, LOCK_STEP.images, LOCK_STEP.claims, LOCK_STEP.newRows]) {
      expect(() => guard.acquire(step)).not.toThrow();
    }
    const skipping = new LockOrderGuard();
    skipping.acquire(LOCK_STEP.fence);
    expect(() => skipping.acquire(LOCK_STEP.claims)).not.toThrow();
  });

  it.each([
    [LOCK_STEP.pending, LOCK_STEP.fence],
    [LOCK_STEP.images, LOCK_STEP.pending],
    [LOCK_STEP.claims, LOCK_STEP.images],
    [LOCK_STEP.newRows, LOCK_STEP.claims],
    [LOCK_STEP.fence, LOCK_STEP.idempotency],
    [LOCK_STEP.claims, LOCK_STEP.fence],
  ])('throws when step %i is held and a lower step %i is requested', (held, lower) => {
    const guard = new LockOrderGuard();
    guard.acquire(held);
    expect(() => guard.acquire(lower)).toThrow(LockOrderViolation);
  });

  it('allows touching a step that is already held again (writes to locked rows)', () => {
    const guard = new LockOrderGuard();
    guard.acquire(LOCK_STEP.fence);
    guard.acquire(LOCK_STEP.pending);
    guard.acquire(LOCK_STEP.claims);
    expect(() => guard.acquire(LOCK_STEP.pending)).not.toThrow();
    expect(guard.isHeld(LOCK_STEP.images)).toBe(false);
  });

  it('refuses rows of one step locked out of ascending key order', () => {
    const guard = new LockOrderGuard();
    guard.checkKeyOrder(LOCK_STEP.images, ['a', 'b', 'c']);
    expect(() => guard.checkKeyOrder(LOCK_STEP.images, ['b'])).toThrow(LockOrderViolation);
    expect(() => guard.checkKeyOrder(LOCK_STEP.claims, ['z', 'a'])).toThrow(LockOrderViolation);
    expect(() => guard.checkKeyOrder(LOCK_STEP.claims, ['a', 'a', 'b'])).not.toThrow();
  });
});
