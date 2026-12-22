import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { TokenClaims } from '../../common/auth/token-verifier';
import type { StoredPair } from '../capture-api.tokens';
import type { ParsedHeaders, ParsedParams } from './parse-request';

/** What the pipeline hands to a handler. It exists only after authentication AND authorization succeeded. */
export interface CaptureRequestContext {
  correlationId: string;
  headers: ParsedHeaders;
  params: ParsedParams;
  claims: TokenClaims;
  /** The pair that was authorized, and where it came from. */
  pair: StoredPair;
  pairSource: 'stored' | 'requested';
  authorization: {
    authorizationVersion: string | number;
    evaluatedAt: string;
    validUntil: string;
    /** Monotonic-independent epoch ms when the answer arrived (for the age check after a lock is taken). */
    answeredAt: number;
    evaluatorCalls: number;
    /** B2.5: the same answer on the monotonic clock, and the way to ask again on the same session. */
    answeredAtMonotonic?: number;
    reauthorize?: () => Promise<CaptureRequestContext['authorization']>;
  };
}

export const CAPTURE_CONTEXT_KEY = 'captureContext';

export type CaptureRequest = Request & {
  correlationId?: string;
  [CAPTURE_CONTEXT_KEY]?: CaptureRequestContext;
};

/** Injects the pipeline context into a handler argument. */
export const CaptureContext = createParamDecorator(
  (_data: unknown, host: ExecutionContext): CaptureRequestContext | undefined =>
    host.switchToHttp().getRequest<CaptureRequest>()[CAPTURE_CONTEXT_KEY],
);
