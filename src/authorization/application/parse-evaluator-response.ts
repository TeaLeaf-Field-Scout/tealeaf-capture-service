import type {
  EvaluatorResponse,
  EvaluatorScope,
} from '../domain/evaluator.types';

export type ParsedEvaluatorResponse =
  | { ok: true; response: EvaluatorResponse }
  | { ok: false; reason: 'malformed' };

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return false;
  const [year, month, day] = [match[1], match[2], match[3]].map(Number);
  // Date.parse rolls 30 February over to March, so check the calendar date itself.
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseScopes(value: unknown): EvaluatorScope[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scopes: EvaluatorScope[] = [];
  for (const item of value as unknown[]) {
    if (!isObject(item)) return undefined;
    const { estateId, divisionId } = item;
    if (!isText(estateId) || !isText(divisionId)) return undefined;
    scopes.push({ estateId, divisionId });
  }
  return scopes;
}

function parseFields(raw: unknown): EvaluatorResponse | undefined {
  if (!isObject(raw)) return undefined;
  const {
    subject,
    permission,
    decision,
    denyReason,
    authorizationVersion,
    evaluatedAt,
    correlationId,
    sessionExpiresAt,
    validUntil,
  } = raw;
  const scopes = parseScopes(raw.scopes);

  if (
    !scopes ||
    !isText(subject) ||
    !isText(permission) ||
    !isText(correlationId) ||
    (decision !== 'ALLOW' && decision !== 'DENY') ||
    !(
      isText(authorizationVersion) || Number.isSafeInteger(authorizationVersion)
    ) ||
    !isTimestamp(evaluatedAt) ||
    !isTimestamp(sessionExpiresAt) ||
    !isTimestamp(validUntil)
  ) {
    return undefined;
  }
  if (
    denyReason !== undefined &&
    denyReason !== 'role' &&
    denyReason !== 'scope'
  ) {
    return undefined;
  }
  // An ALLOW that also gives a reason to deny contradicts itself.
  if (decision === 'ALLOW' && denyReason !== undefined) return undefined;

  return {
    subject,
    scopes,
    permission,
    decision,
    ...(denyReason !== undefined && { denyReason }),
    authorizationVersion: authorizationVersion as string | number,
    evaluatedAt,
    correlationId,
    sessionExpiresAt,
    validUntil,
  };
}

/** Never throws. Unknown extra fields are ignored and not copied. */
export function parseEvaluatorResponse(raw: unknown): ParsedEvaluatorResponse {
  try {
    const response = parseFields(raw);
    if (response) return { ok: true, response };
  } catch {
    // A throwing getter or proxy is just another malformed answer.
  }
  return { ok: false, reason: 'malformed' };
}
