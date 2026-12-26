// Side-effect-first helper of production-composition.e2e-spec.ts: it MUST be the first import of that spec.
//
// CAPTURE_API_ENABLED is read from the REAL process environment while AppModule is imported (src/config/capture-flag.ts),
// so it has to be set before that import. test/e2e-setup-env.ts (a Jest setupFile) runs first and sets the flag to
// 'false'; this file then turns it on for this one test file only. DUMMY VALUES: the issuer and the audience equal
// SYNTHETIC_ISSUER and SYNTHETIC_AUDIENCE of test/support/capture-api/synthetic-identity.ts (the spec asserts it).
process.env.CAPTURE_API_ENABLED = 'true';
process.env.IDENTITY_TOKEN_ISSUER = 'synthetic-issuer';
process.env.IDENTITY_TOKEN_AUDIENCE = 'synthetic-audience';
// A sentinel that test/e2e-setup-env.ts never touches: the flag-off spec asserts it is absent, which shows that the
// environment of one test file does not leak into another.
process.env.CAPTURE_E2E_ENV_SENTINEL = 'on';

export {};
