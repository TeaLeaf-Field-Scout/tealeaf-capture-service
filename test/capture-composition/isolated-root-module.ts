import { Module, type Type } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './../../src/app.controller';
import { AppService } from './../../src/app.service';
import { CaptureCompositionModule } from './../../src/capture-composition/capture-composition.module';
import { captureApiEnabledFromEnvironment, captureFlagCheckProvider } from './../../src/config/capture-flag';
import { validateEnvironment } from './../../src/config/environment.variables';
import { PhotoLimitsModule } from './../../src/config/photo-limits';
import { HealthModule } from './../../src/health/health.module';
import { DrizzleModule } from './../../src/infrastructure/database/drizzle.module';

/**
 * An ISOLATED test application root: the same pieces as the deployed AppModule plus the Capture composition, imported
 * explicitly and gated by the flag from the real process environment, with the flag-consistency check registered.
 * The deployed AppModule does NOT do this (registering the composition there is not authorized). Test code only.
 * The .env file is ignored, so the result depends on the process environment alone.
 */
export function createIsolatedRootModule(): Type {
  const enabled = captureApiEnabledFromEnvironment();

  @Module({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validate: validateEnvironment }),
      PhotoLimitsModule,
      DrizzleModule,
      HealthModule,
      CaptureCompositionModule.register(enabled),
    ],
    controllers: [AppController],
    providers: [AppService, captureFlagCheckProvider(enabled)],
  })
  class IsolatedRootModule {}

  return IsolatedRootModule;
}
