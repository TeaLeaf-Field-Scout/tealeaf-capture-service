import type { AuthorizationEvaluator } from '../authorization/domain/evaluator.types';
import type { TokenVerifier } from '../common/auth/token-verifier';
import type { CaptureApiPipelineConfig } from './capture-api.config';

/** The ports the pipeline needs. None has a default: production wiring must supply real ones (B6/B7). */
export const CAPTURE_TOKEN_VERIFIER = Symbol('CAPTURE_TOKEN_VERIFIER');
export const CAPTURE_AUTHORIZATION_EVALUATOR = Symbol('CAPTURE_AUTHORIZATION_EVALUATOR');
export const CAPTURE_STORED_PAIR_RESOLVER = Symbol('CAPTURE_STORED_PAIR_RESOLVER');
export const CAPTURE_PIPELINE_RUNTIME = Symbol('CAPTURE_PIPELINE_RUNTIME');

export type { AuthorizationEvaluator, TokenVerifier };

export interface StoredPair {
  estateId: string;
  divisionId: string;
}

/**
 * The port through which a later slice supplies the stored pair (fence or pending row). Scoped to the caller's
 * user, so "unknown" and "another user's" are indistinguishable. B2.1 provides no repository.
 */
export interface StoredPairResolver {
  resolve(query: { userId: string; clientId: string }): Promise<StoredPair | null>;
}

/** Clocks and timers, replaceable in tests. */
export interface PipelineRuntime {
  /** Epoch milliseconds (age of an answer). */
  clock: () => number;
  /** Monotonic milliseconds (every duration). */
  monotonicClock: () => number;
  scheduler: { schedule(callback: () => void, delayMs: number): () => void };
  delay: (retryNumber: number, signal?: AbortSignal) => Promise<void>;
  config: CaptureApiPipelineConfig;
}
