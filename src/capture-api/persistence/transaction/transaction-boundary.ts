import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Runtime assertion that no Identity or storage call is made while a database transaction (and therefore a row
 * lock) is open. A transaction runs inside an AsyncLocalStorage scope; the guarded ports below check it.
 */
const scopes = new AsyncLocalStorage<{ open: boolean }>();

export class TransactionBoundaryViolation extends Error {
  constructor(what: string) {
    super(`${what} attempted while a database transaction is open`);
    this.name = 'TransactionBoundaryViolation';
  }
}

export function isTransactionOpen(): boolean {
  return scopes.getStore()?.open === true;
}

export function assertNoTransactionOpen(what: string): void {
  if (isTransactionOpen()) throw new TransactionBoundaryViolation(what);
}

/** Runs `fn` as the body of a transaction. The scope closes when `fn` settles, even for stray continuations. */
export async function runInTransactionScope<T>(fn: () => Promise<T>): Promise<T> {
  const scope = { open: true };
  return scopes.run(scope, async () => {
    try {
      return await fn();
    } finally {
      scope.open = false;
    }
  });
}

/**
 * Wraps a port (for example the object-storage port of a later slice): every method call asserts that no
 * transaction is open. The wrapper reads the method at call time, so a replaced method is still guarded.
 */
export function guardPort<T extends object>(port: T, label: string): T {
  return new Proxy(port, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        assertNoTransactionOpen(`${label}.${String(property)}`);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
