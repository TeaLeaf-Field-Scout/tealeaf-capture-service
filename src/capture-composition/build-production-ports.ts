import { Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import type { CaptureApiPorts } from '../capture-api/capture-api.module';
import { fromPgPool } from '../capture-api/persistence/db.port';
import { PgStoredPairResolver } from '../capture-api/persistence/pg-stored-pair-resolver';
import { DEFAULT_STORE_CONFIG } from '../capture-api/persistence/store.config';
import { Rs256TokenVerifier } from '../common/auth/rs256-token-verifier';
import type { KeyResolver } from '../common/auth/key-provider';
import type { CaptureWiringConfig } from './capture-wiring.config';
import { assertBranded, isPlaceholder, markReal, markUnconfigured } from './port-brand';
import { UnconfiguredEvaluator, UnconfiguredStorage } from './unconfigured-ports';

/** The only dependencies of the production factory. None of them is a port set: the ports are built below. */
export interface ProductionWiringInputs {
  /** Injected as IDENTITY_KEY_RESOLVER (a placeholder unless a test replaces it). It must carry a brand. */
  readonly keyResolver: KeyResolver;
  /** The runtime-role pool of DrizzleModule (the only database connection of the application). */
  readonly pool: Pool;
}

export interface WiringLogger {
  warn(message: string): void;
}

/** The variable that would configure each placeholder (names only). */
const VARIABLE_OF = {
  keyResolver: 'IDENTITY_JWKS_URL',
  evaluator: 'IDENTITY_EVALUATOR_URL',
  storage: 'STORAGE_ENABLED',
} as const;

/**
 * Builds the ports of the production composition. It has NO parameter that accepts ports: the verifier, evaluator,
 * stored-pair resolver, storage and database are built here from the validated settings. No real Identity or storage
 * adapter exists yet, so the evaluator and the storage are placeholders (fail closed).
 *
 * Every port carries a brand, an unbranded one aborts startup, and in production any placeholder aborts startup. Elsewhere
 * each placeholder logs one warning naming the variable that would configure it.
 */
export function buildProductionPorts(
  config: CaptureWiringConfig,
  inputs: ProductionWiringInputs,
  logger: WiringLogger = new Logger('CaptureComposition'),
): CaptureApiPorts {
  const { keyResolver, pool } = inputs;
  const verifier = markReal(
    new Rs256TokenVerifier({
      issuer: config.tokenIssuer,
      audience: [...config.tokenAudiences],
      keyResolver,
      now: () => Date.now(),
      ...(config.clockToleranceSeconds === undefined ? {} : { clockToleranceSeconds: config.clockToleranceSeconds }),
    }),
  );
  const evaluator = markUnconfigured(new UnconfiguredEvaluator());
  const storage = markUnconfigured(new UnconfiguredStorage());
  const db = fromPgPool(pool);
  const storedPairs = markReal(new PgStoredPairResolver(db, DEFAULT_STORE_CONFIG));

  assertBranded({ keyResolver, verifier, evaluator, storage, storedPairs });

  const placeholders = (['keyResolver', 'evaluator', 'storage'] as const)
    .filter((name) => isPlaceholder({ keyResolver, evaluator, storage }[name]))
    .map((name) => VARIABLE_OF[name]);
  if (placeholders.length > 0) {
    if (config.nodeEnv === 'production') {
      throw new Error(
        `Capture wiring: a placeholder is in effect in production, startup refused (configure: ${placeholders.join(', ')})`,
      );
    }
    for (const variable of placeholders) {
      logger.warn(`Capture wiring: a placeholder is in effect (${variable}); requests that need it fail closed`);
    }
  }

  return {
    verifier,
    evaluator,
    storedPairs,
    storage,
    persistence: { db },
    upload: { maxPhotoBytes: config.uploadMaxBytes },
  };
}
