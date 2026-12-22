import { DEFAULT_PIPELINE_CONFIG, type CaptureApiPipelineConfig } from '../capture-api.config';
import type { PipelineRuntime } from '../capture-api.tokens';

/** setTimeout based scheduler; the returned function cancels the timer. */
export const timeoutScheduler: PipelineRuntime['scheduler'] = {
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

/** Waits baseDelayMs * 2^(retry - 1); an abort clears the timer and rejects. */
export function exponentialDelay(baseDelayMs: number): PipelineRuntime['delay'] {
  return (retryNumber, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      const timer = setTimeout(resolve, baseDelayMs * 2 ** (retryNumber - 1));
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });
}

export function realRuntime(
  config: CaptureApiPipelineConfig = DEFAULT_PIPELINE_CONFIG,
): PipelineRuntime {
  return {
    clock: () => Date.now(),
    monotonicClock: () => performance.now(),
    scheduler: timeoutScheduler,
    delay: exponentialDelay(config.retryBaseDelayMs),
    config,
  };
}
