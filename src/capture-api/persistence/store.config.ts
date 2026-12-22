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
}

export const DEFAULT_STORE_CONFIG: Readonly<CaptureStoreConfig> = Object.freeze({
  resourceType: 'observation',
  pendingExpiryMs: 7 * 24 * 60 * 60 * 1000,
  lockTimeoutMs: 5000,
});
