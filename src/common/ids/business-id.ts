import {
  type CaptureOwnedPrefix,
  isCaptureOwnedPrefix,
  isForeignPrefix,
} from './id-prefixes';

/**
 * PROPOSAL pending team: business ID format is PREFIX-NNNNNN.
 * Change the width here (existing longer numbers still work, never truncated).
 */
export const BUSINESS_ID_SEQUENCE_WIDTH = 6;

/**
 * Only Capture-owned prefixes (OBS, OBSR, IMG) can be formatted or parsed here. Foreign ids
 * (USR, DEV, SYM, DIAG, ...) are opaque: use isSafeForeignId from foreign-id.ts.
 *
 * Clients treat business IDs as OPAQUE strings. Parsing is for the owner
 * service only. Do not parse IDs on the phone or in other services.
 */
export type ParsedBusinessId = { prefix: CaptureOwnedPrefix; sequence: number };

export type BusinessIdParseFailure =
  | 'not_a_string'
  | 'bad_format'
  | 'unknown_prefix'
  | 'foreign_prefix'
  | 'bad_sequence';

export type BusinessIdParseResult =
  | ({ ok: true } & ParsedBusinessId)
  | { ok: false; reason: BusinessIdParseFailure };

/** A sequence is a positive safe integer (1 .. Number.MAX_SAFE_INTEGER). */
export function isValidSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function formatBusinessId(
  prefix: CaptureOwnedPrefix,
  sequence: number,
): string {
  if (!isCaptureOwnedPrefix(prefix)) {
    throw new RangeError(`Not a Capture-owned ID prefix: ${String(prefix)}`);
  }
  if (!isValidSequence(sequence)) {
    throw new RangeError('Sequence must be a positive safe integer');
  }
  return `${prefix}-${String(sequence).padStart(BUSINESS_ID_SEQUENCE_WIDTH, '0')}`;
}

const BUSINESS_ID_PATTERN = /^([A-Z]+)-(\d+)$/;

/** Owner service only. Accepts only the exact canonical form we would issue. */
export function parseBusinessId(value: unknown): BusinessIdParseResult {
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  const match = BUSINESS_ID_PATTERN.exec(value);
  if (!match) return { ok: false, reason: 'bad_format' };
  const [, prefix, digits] = match;
  if (isForeignPrefix(prefix)) return { ok: false, reason: 'foreign_prefix' };
  if (!isCaptureOwnedPrefix(prefix)) {
    return { ok: false, reason: 'unknown_prefix' };
  }
  const sequence = Number(digits);
  if (
    !isValidSequence(sequence) ||
    formatBusinessId(prefix, sequence) !== value
  ) {
    // zero, too large, or not zero-padded the canonical way (e.g. OBS-0001)
    return { ok: false, reason: 'bad_sequence' };
  }
  return { ok: true, prefix, sequence };
}

/** True if value is a valid business ID, optionally of one given prefix. */
export function isBusinessId(
  value: unknown,
  prefix?: CaptureOwnedPrefix,
): boolean {
  const parsed = parseBusinessId(value);
  return parsed.ok && (prefix === undefined || parsed.prefix === prefix);
}
