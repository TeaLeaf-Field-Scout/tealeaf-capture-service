/**
 * Fail-closed deadline at the pipeline boundary. The merged A8 orchestrator is NOT changed: it bounds an evaluator
 * call through the scheduler it is given, and this wrapper is the second, independent bound (its own timer and the
 * monotonic clock), so an operation that never settles, or a scheduler that never fires, cannot hold a request.
 *
 * Cleanup of an abandoned operation: the timer is cleared whichever side wins; on a timeout the signal handed to
 * the operation is aborted (a cooperative evaluator or delay stops and releases its timers); the abandoned promise
 * keeps a no-op rejection handler, so a late failure is never an unhandled rejection; and a late result is ignored.
 */
export type Bounded<T> =
  | { timedOut: false; value: T }
  | { timedOut: true };

export async function withDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  runtime: {
    monotonicClock: () => number;
    scheduler: { schedule(callback: () => void, delayMs: number): () => void };
  },
): Promise<Bounded<T>> {
  const controller = new AbortController();
  const started = runtime.monotonicClock();
  let cancel: (() => void) | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    cancel = runtime.scheduler.schedule(() => resolve({ timedOut: true }), deadlineMs);
  });
  let pending: Promise<T>;
  try {
    pending = operation(controller.signal);
  } catch (error) {
    cancel?.();
    throw error;
  }
  pending.catch(() => undefined); // an abandoned call may still fail later
  try {
    const winner = await Promise.race([
      pending.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
    if (winner.timedOut) {
      controller.abort();
      return winner;
    }
    // Settled, but not within the deadline (the timer may not have run yet): too late, whatever it says.
    const elapsed = runtime.monotonicClock() - started;
    if (!(elapsed < deadlineMs)) {
      controller.abort();
      return { timedOut: true };
    }
    return winner;
  } finally {
    cancel?.();
  }
}
