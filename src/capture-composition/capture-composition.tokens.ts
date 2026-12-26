/** PROVISIONAL names. The validated, non-secret settings of the Capture API composition. */
export const CAPTURE_WIRING_CONFIG = Symbol('CAPTURE_WIRING_CONFIG');

/**
 * The key resolver of the token verifier. It is injected (never passed as a parameter of the production factory), so
 * a test can replace it with overrideProvider. Its default is a placeholder that fails closed.
 */
export const IDENTITY_KEY_RESOLVER = Symbol('IDENTITY_KEY_RESOLVER');
