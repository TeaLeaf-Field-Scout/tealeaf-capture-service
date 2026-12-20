/**
 * DESIGN MODEL FOR ISOLATED TESTS ONLY. Nothing is persisted or registered.
 *
 * In-memory idempotency entries. Each method is synchronous, which stands in for the
 * compare-and-set a database would need.
 */
import { IDEMPOTENCY_RETENTION_DAYS } from '../../common/ids/idempotency';
import type {
  InMemoryKeyLookup,
  InMemoryOperationIdentity,
  InMemoryVersions,
} from '../domain/in-memory-idempotency';

/** PROVISIONAL, configurable. */
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_UPLOAD_LEASE_MS = 120_000;
export const DEFAULT_IDEMPOTENCY_RETENTION_MS =
  IDEMPOTENCY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface InMemoryIdempotencyConfig {
  /** Epoch ms. */
  readonly now: () => number;
  readonly leaseMs?: number;
  readonly uploadLeaseMs?: number;
  readonly retentionMs?: number;
}

export interface InMemoryStoredAnswer<Body> {
  readonly body: Body;
  readonly resulting: InMemoryVersions;
  readonly succeeded: boolean;
}

export interface InMemoryIdempotencyEntry<Body> {
  readonly key: string;
  readonly fingerprint: string;
  readonly state: 'reserved' | 'completed';
  /** Null once the owner gave the reservation up. */
  readonly ownerEpoch: number | null;
  readonly leaseUntil: number;
  /** When the entry was last written; retention counts from here. */
  readonly writtenAt: number;
  /** Only on a completed entry. */
  readonly answer?: InMemoryStoredAnswer<Body>;
}

export class InMemoryIdempotencyStore<Body> {
  private readonly entries = new Map<string, InMemoryIdempotencyEntry<Body>>();
  /** One counter for all keys, so that an epoch can never come back. */
  private epoch = 0;

  constructor(private readonly config: InMemoryIdempotencyConfig) {}

  /** An entry past its retention counts as absent. */
  get(scope: string): InMemoryIdempotencyEntry<Body> | undefined {
    const entry = this.entries.get(scope);
    const retention =
      this.config.retentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS;
    return entry && this.config.now() < entry.writtenAt + retention
      ? entry
      : undefined;
  }

  lookup(scope: string, fingerprint: string): InMemoryKeyLookup {
    const entry = this.get(scope);
    if (!entry) return { kind: 'none' };
    // Order of rule 4: a live reservation is named before the fingerprint.
    if (entry.state === 'reserved' && this.config.now() < entry.leaseUntil) {
      return { kind: 'live_reservation' };
    }
    if (entry.fingerprint !== fingerprint) {
      return { kind: 'fingerprint_differs' };
    }
    if (!entry.answer) return { kind: 'none' };
    const { resulting, succeeded } = entry.answer;
    return { kind: 'stored_answer', resulting, succeeded };
  }

  /** A new reservation, or the takeover of an abandoned one. Returns the owner epoch. */
  reserve(
    scope: string,
    key: string,
    { name, fingerprint }: InMemoryOperationIdentity,
  ): number {
    const now = this.config.now();
    const lease =
      name === 'put_image'
        ? (this.config.uploadLeaseMs ?? DEFAULT_UPLOAD_LEASE_MS)
        : (this.config.leaseMs ?? DEFAULT_LEASE_MS);
    this.epoch += 1;
    this.put(scope, {
      key,
      fingerprint,
      state: 'reserved',
      ownerEpoch: this.epoch,
      leaseUntil: now + lease,
      writtenAt: now,
    });
    return this.epoch;
  }

  /** The epoch check. An expired lease that nobody took over is still owned. */
  owns(scope: string, ownerEpoch: number): boolean {
    const entry = this.get(scope);
    return entry?.state === 'reserved' && entry.ownerEpoch === ownerEpoch;
  }

  complete(
    scope: string,
    ownerEpoch: number,
    answer: InMemoryStoredAnswer<Body>,
  ): void {
    if (!this.owns(scope, ownerEpoch)) return;
    this.put(scope, {
      ...this.entries.get(scope)!,
      state: 'completed',
      writtenAt: this.config.now(),
      answer: Object.freeze(answer),
    });
  }

  /**
   * Gives the reservation up without storing anything: the same request may run again at
   * once, and another request under this key is still refused.
   */
  release(scope: string, ownerEpoch: number): void {
    if (!this.owns(scope, ownerEpoch)) return;
    this.put(scope, {
      ...this.entries.get(scope)!,
      ownerEpoch: null,
      leaseUntil: this.config.now(),
    });
  }

  /** Removes every entry. Returns how many. */
  clear(): number {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  private put(scope: string, entry: InMemoryIdempotencyEntry<Body>): void {
    this.entries.set(scope, Object.freeze(entry));
  }
}
