import { formatBusinessId, parseBusinessId } from './business-id';

/**
 * OBSR is the observation REVISION id. It is derived from the observation
 * business ID and a version number, not from a separate counter.
 * OBS-000123 + version 2 -> OBSR-000123-2
 */
export type ParsedObsrId = { observationId: string; version: number };

export type ObsrParseResult =
  | ({ ok: true } & ParsedObsrId)
  | {
      ok: false;
      reason: 'not_a_string' | 'bad_format' | 'bad_observation' | 'bad_version';
    };

function isValidVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function obsrId(obsBusinessId: string, version: number): string {
  const parsed = parseBusinessId(obsBusinessId);
  if (!parsed.ok || parsed.prefix !== 'OBS') {
    throw new RangeError('Expected an OBS business ID');
  }
  if (!isValidVersion(version)) {
    throw new RangeError('Version must be an integer >= 1');
  }
  return `${formatBusinessId('OBSR', parsed.sequence)}-${version}`;
}

const OBSR_PATTERN = /^(OBSR-\d+)-(\d+)$/;

export function parseObsrId(value: unknown): ObsrParseResult {
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  const match = OBSR_PATTERN.exec(value);
  if (!match) return { ok: false, reason: 'bad_format' };
  const base = parseBusinessId(match[1]);
  if (!base.ok || base.prefix !== 'OBSR') {
    return { ok: false, reason: 'bad_observation' };
  }
  const version = Number(match[2]);
  if (!isValidVersion(version) || String(version) !== match[2]) {
    return { ok: false, reason: 'bad_version' };
  }
  return {
    ok: true,
    observationId: formatBusinessId('OBS', base.sequence),
    version,
  };
}
