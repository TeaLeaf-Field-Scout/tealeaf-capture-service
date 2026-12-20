import type {
  AuthorizationEvaluator,
  EvaluatorRequest,
} from '../domain/evaluator.types';

/** Either the next queued answers, or a function called once per request. */
export type SyntheticScript =
  readonly unknown[] | ((request: EvaluatorRequest, call: number) => unknown);

/**
 * FOR TESTS ONLY. In-memory, never register it in a module. A scripted Error is thrown;
 * any other value is returned as the raw answer.
 */
export class SyntheticAuthorizationEvaluator implements AuthorizationEvaluator {
  private calls = 0;
  private readonly queue: unknown[];

  constructor(private readonly script: SyntheticScript) {
    this.queue = typeof script === 'function' ? [] : [...script];
  }

  get callCount(): number {
    return this.calls;
  }

  async evaluate(request: EvaluatorRequest): Promise<unknown> {
    this.calls += 1;
    let answer: unknown;
    if (typeof this.script === 'function') {
      answer = this.script(request, this.calls);
    } else {
      if (this.queue.length === 0) {
        throw new Error('SyntheticAuthorizationEvaluator: no answer scripted');
      }
      answer = this.queue.shift();
    }
    if (answer instanceof Error) throw answer;
    return answer;
  }
}
