/**
 * Settings of the B2.2 repositories. Every value is PROVISIONAL and lives here only.
 */
export interface CaptureStoreConfig {
  /**
   * The `resource_type` value of the fence key (user, resource type, clientId). PROVISIONAL: no document fixes
   * the literal, and the schema does not constrain it (an open item of B1).
   */
  resourceType: string;
  /** Seven days without accepted activity (proposal, state design). PROVISIONAL. */
  pendingExpiryMs: number;
  /** Lock wait cap (state design: five seconds). PROVISIONAL. */
  lockTimeoutMs: number;
  /** Idempotency keys are kept 14 days (Capture owner). The application sets retain_until. PROVISIONAL. */
  idempotencyRetentionMs: number;
  /** Reservation leases: 30 s for JSON writes, 120 s for uploads (accepted for isolated design and testing). */
  leaseMs: { json: number; upload: number };
}

export const DEFAULT_STORE_CONFIG: Readonly<CaptureStoreConfig> = Object.freeze({
  resourceType: 'observation',
  pendingExpiryMs: 7 * 24 * 60 * 60 * 1000,
  lockTimeoutMs: 5000,
  idempotencyRetentionMs: 14 * 24 * 60 * 60 * 1000,
  leaseMs: Object.freeze({ json: 30_000, upload: 120_000 }),
});
