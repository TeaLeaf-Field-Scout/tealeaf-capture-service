import { Logger } from '@nestjs/common';
import type { DependencyHealthChecker, DependencyStatus } from '../../health/domain/health.ports';
import { isValidSentinelKey } from './s3/storage-key';
import { StorageError, type ObjectStoragePort } from './storage.port';

/** PROVISIONAL: the timeout of one readiness probe. */
export const SENTINEL_PROBE_TIMEOUT_MS = 2_000;
/** PROVISIONAL (10 to 15 s): how long a probe result is reused. */
export const SENTINEL_CACHE_TTL_MS = 10_000;

/** The only capability the checker needs: a read-only HEAD (metadata, no content, nothing created or changed). */
export type SentinelProbe = Pick<ObjectStoragePort, 'getObjectMetadata'>;

/** Fixed vocabulary for the log: never a provider message, key or value. */
type ProbeFailureReason = 'sentinel_missing' | 'access_denied' | 'unavailable' | 'timeout' | 'error';

export interface SentinelCheckerOptions {
  /** `null` means storage is disabled: reported explicitly as "disabled". */
  readonly probe: SentinelProbe | null;
  /** The pre-provisioned sentinel object (STORAGE_HEALTH_KEY). Required, and must be a valid sentinel key, when `probe` is set. */
  readonly sentinelKey?: string;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
  readonly logger?: { warn(message: string): void };
}

/**
 * Sentinel-based storage readiness (B3 slice 7). ISOLATED: it implements the existing `DependencyHealthChecker`
 * contract but is NOT registered anywhere; the deployed application keeps its "disabled" storage check.
 *
 * - READ-ONLY: one HEAD of the pre-provisioned sentinel object. It creates, modifies and deletes nothing.
 * - A successful HEAD proves limited connectivity and read access ONLY, not upload or delete permission.
 * - A probe is bounded by a timeout (PROVISIONAL 2 s) and its result is reused for a short TTL (PROVISIONAL 10 s).
 *   Concurrent checks share one probe, so a slow storage cannot pile up requests.
 * - Public output is only `ok`, `down` or `disabled`. The failure reason goes to the log as a fixed value, once per
 *   change of state.
 * - The sentinel key is distinguishable from evidence keys (under "system/", never 64 hex) and must be protected from
 *   orphan reconciliation, cleanup and every lifecycle rule.
 * - Liveness does not use this class at all.
 */
export class SentinelStorageHealthChecker implements DependencyHealthChecker {
  private readonly probe: SentinelProbe | null;
  private readonly sentinelKey: string;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly logger: { warn(message: string): void };
  private cached: { readonly status: DependencyStatus; readonly at: number } | undefined;
  private inFlight: Promise<DependencyStatus> | undefined;
  private lastReported: DependencyStatus | undefined;

  constructor(options: SentinelCheckerOptions) {
    this.probe = options.probe;
    this.timeoutMs = options.timeoutMs ?? SENTINEL_PROBE_TIMEOUT_MS;
    this.ttlMs = options.cacheTtlMs ?? SENTINEL_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? new Logger('StorageReadiness');
    if (options.probe !== null && !isValidSentinelKey(options.sentinelKey)) {
      // Never echo the value.
      throw new Error('The storage readiness sentinel key is missing or invalid (it must be a valid key under "system/")');
    }
    this.sentinelKey = options.sentinelKey ?? '';
  }

  check(): Promise<DependencyStatus> {
    if (this.probe === null) return Promise.resolve('disabled');
    const cached = this.cached;
    if (cached !== undefined && this.now() - cached.at < this.ttlMs) return Promise.resolve(cached.status);
    this.inFlight ??= this.probeOnce(this.probe).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async probeOnce(probe: SentinelProbe): Promise<DependencyStatus> {
    let timer: NodeJS.Timeout | undefined;
    let failure: ProbeFailureReason | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs);
    });
    try {
      const outcome = await Promise.race([
        probe.getObjectMetadata(this.sentinelKey).then(
          () => 'ok' as const,
          (error: unknown) => reasonOf(error),
        ),
        timeout,
      ]);
      if (outcome !== 'ok') failure = outcome;
    } catch (error) {
      failure = reasonOf(error); // a synchronous throw of the probe
    } finally {
      clearTimeout(timer);
    }
    const status: DependencyStatus = failure === undefined ? 'ok' : 'down';
    // The result is stamped when the probe ENDS. A late answer of an abandoned probe never reaches this point again:
    // the race above already returned and `inFlight` was cleared.
    this.cached = { status, at: this.now() };
    // One log line per change of state (never per probe), with a fixed reason only.
    const previous = this.lastReported;
    this.lastReported = status;
    if (failure !== undefined && previous !== 'down') this.logger.warn(`Storage readiness: down reason=${failure}`);
    else if (failure === undefined && previous === 'down') this.logger.warn('Storage readiness: recovered');
    return status;
  }
}

function reasonOf(error: unknown): ProbeFailureReason {
  if (!(error instanceof StorageError)) return 'error';
  if (error.code === 'not_found') return 'sentinel_missing';
  if (error.code === 'access_denied') return 'access_denied';
  if (error.code === 'unavailable') return error.reason === 'timeout' ? 'timeout' : 'unavailable';
  return 'error';
}
