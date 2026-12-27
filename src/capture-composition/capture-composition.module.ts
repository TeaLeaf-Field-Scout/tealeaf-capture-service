import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Pool } from 'pg';
import { CaptureApiModule } from '../capture-api/capture-api.module';
import type { KeyResolver } from '../common/auth/key-provider';
import type { EnvironmentVariables } from '../config/environment.variables';
import { PG_POOL } from '../infrastructure/database/database.constants';
import { buildProductionPorts } from './build-production-ports';
import { CAPTURE_WIRING_CONFIG, IDENTITY_KEY_RESOLVER } from './capture-composition.tokens';
import { type CaptureWiringConfig, captureWiringConfigFrom } from './capture-wiring.config';
import { markUnconfigured } from './port-brand';
import { UnconfiguredKeyResolver } from './unconfigured-ports';

/** The injectable inputs of the production factory. Replaceable in a test with overrideProvider. */
@Module({
  providers: [
    {
      provide: CAPTURE_WIRING_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>): CaptureWiringConfig => captureWiringConfigFrom(config),
    },
    // No real key source exists yet: the default is a placeholder that fails closed.
    { provide: IDENTITY_KEY_RESOLVER, useFactory: (): KeyResolver => markUnconfigured(new UnconfiguredKeyResolver()) },
  ],
  exports: [CAPTURE_WIRING_CONFIG, IDENTITY_KEY_RESOLVER],
})
class CaptureWiringInputsModule {}

/**
 * The production composition of the Capture API (PROVISIONAL, pending the Team Leader's answer). Off by default:
 * with `enabled` false it is an empty module (no providers, controllers or imports) and nothing changes. The flag is
 * given by the caller (src/config/capture-flag.ts); nothing in this folder reads the process environment.
 */
@Module({})
export class CaptureCompositionModule {
  static register(enabled: boolean): DynamicModule {
    if (!enabled) return { module: CaptureCompositionModule };
    return {
      module: CaptureCompositionModule,
      imports: [
        CaptureApiModule.forRootAsync({
          // Production always has a database and a storage port (a placeholder counts), so route 3 stays mounted.
          features: { persistence: true, storage: true },
          imports: [CaptureWiringInputsModule],
          inject: [CAPTURE_WIRING_CONFIG, IDENTITY_KEY_RESOLVER, PG_POOL],
          useFactory: (config: CaptureWiringConfig, keyResolver: KeyResolver, pool: Pool) =>
            buildProductionPorts(config, { keyResolver, pool }),
        }),
      ],
    };
  }
}
