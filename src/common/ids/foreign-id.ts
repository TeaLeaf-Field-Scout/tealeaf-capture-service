/** Longest foreign id accepted. */
export const FOREIGN_ID_MAX_LENGTH = 64;

const FOREIGN_ID_PATTERN = /^[A-Za-z0-9-]+$/;

/**
 * Ids issued by other services (users, devices, symptoms, diagnoses, ...) are OPAQUE strings.
 * This is only a generic safety check: not empty, at most 64 characters, ASCII letters, digits
 * and hyphen. No prefix, width or revision pattern is enforced, because Capture does not own
 * those formats and they may change.
 */
export function isSafeForeignId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= FOREIGN_ID_MAX_LENGTH &&
    FOREIGN_ID_PATTERN.test(value)
  );
}
