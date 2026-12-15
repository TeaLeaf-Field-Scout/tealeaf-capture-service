/**
 * Business ID prefixes. This is the one place to edit the prefix list.
 *
 * PROPOSAL pending team (Q10): the prefix set and who owns each one. Not approved.
 *
 * OWNERSHIP: Capture OWNS and may generate only OBS, OBSR and IMG (CAPTURE_OWNED_PREFIXES).
 * Every other known prefix is FOREIGN: issued by another service (Identity: USR, DIV, EST,
 * DEV; Cases catalogue: SYM, DIAG, CASE; and so on). Capture only stores or passes them on, as
 * opaque strings (see foreign-id.ts). The generating and parsing helpers in this folder accept
 * owned prefixes only, so Capture code cannot mint a foreign id.
 *
 * NOTE: REV is the REVIEW RECORD of an observation, NOT a revision.
 * The observation revision is OBSR.
 */

/** Prefixes the Capture service owns (it is the only one that issues them). */
export const CAPTURE_OWNED_PREFIXES = ['OBS', 'OBSR', 'IMG'] as const;

export type CaptureOwnedPrefix = (typeof CAPTURE_OWNED_PREFIXES)[number];

/** Prefixes owned by other services. Known so they are not mistaken for typos; never generated here. */
export const FOREIGN_PREFIXES = [
  'ASG',
  'REV',
  'COR',
  'REF',
  'CASE',
  'DIV',
  'EST',
  'USR',
  'DIS',
  'DEV', // Identity: devices
  'SYM', // Cases catalogue
  'DIAG', // Cases catalogue
] as const;

export type ForeignPrefix = (typeof FOREIGN_PREFIXES)[number];

export const ID_PREFIXES = [
  ...CAPTURE_OWNED_PREFIXES,
  ...FOREIGN_PREFIXES,
] as const;

export type IdPrefix = CaptureOwnedPrefix | ForeignPrefix;

export function isIdPrefix(value: unknown): value is IdPrefix {
  return (
    typeof value === 'string' &&
    (ID_PREFIXES as readonly string[]).includes(value)
  );
}

export function isCaptureOwnedPrefix(
  value: unknown,
): value is CaptureOwnedPrefix {
  return (
    typeof value === 'string' &&
    (CAPTURE_OWNED_PREFIXES as readonly string[]).includes(value)
  );
}

export function isForeignPrefix(value: unknown): value is ForeignPrefix {
  return (
    typeof value === 'string' &&
    (FOREIGN_PREFIXES as readonly string[]).includes(value)
  );
}
