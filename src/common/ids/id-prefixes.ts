/**
 * Business ID prefixes. This is the one place to edit the prefix list.
 *
 * PROPOSAL pending team (Q10): the prefix set and who owns each one.
 *
 * NOTE: REV is the REVIEW RECORD of an observation, NOT a revision.
 * The observation revision is OBSR.
 */
export const ID_PREFIXES = [
  'ASG',
  'OBS',
  'REV',
  'OBSR',
  'COR',
  'REF',
  'CASE',
  'IMG',
  'DIV',
  'EST',
  'USR',
  'DIS',
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Prefixes the Capture service owns (it is the only one that issues them). */
export const CAPTURE_OWNED_PREFIXES = ['OBS', 'OBSR', 'IMG'] as const;

export type CaptureOwnedPrefix = (typeof CAPTURE_OWNED_PREFIXES)[number];

export function isIdPrefix(value: unknown): value is IdPrefix {
  return (
    typeof value === 'string' &&
    (ID_PREFIXES as readonly string[]).includes(value)
  );
}
