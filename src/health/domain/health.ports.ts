export type DependencyStatus = 'ok' | 'down' | 'disabled';

export interface DependencyHealthChecker {
  /** Resolves with the dependency status. Must never expose driver errors or connection details. */
  check(): Promise<DependencyStatus>;
}

export interface ReadinessReport {
  status: 'ok' | 'unavailable';
  dependencies: {
    database: DependencyStatus;
    storage: DependencyStatus;
  };
}

export const DATABASE_HEALTH_CHECKER = Symbol('DATABASE_HEALTH_CHECKER');
export const STORAGE_HEALTH_CHECKER = Symbol('STORAGE_HEALTH_CHECKER');
export const HEALTH_TIMEOUT_MS = Symbol('HEALTH_TIMEOUT_MS');
