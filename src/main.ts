import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { correlationIdMiddleware } from './common/correlation-id/correlation-id.middleware';
import { applyApiPrefix } from './common/http/api-prefix';
import { applyHttpHardening } from './common/http/http-hardening';
import { createRequestLoggingMiddleware } from './common/logging/request-logging.middleware';
import type { EnvironmentVariables } from './config/environment.variables';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // First in the chain, so every response (including 404 and validation errors) carries the id.
  app.use(correlationIdMiddleware);
  // Right after the correlation id, so each request log line can carry it.
  app.use(createRequestLoggingMiddleware(new Logger('HTTP')));
  // After them, so 413 responses also carry the id and are logged.
  applyHttpHardening(app);
  applyApiPrefix(app);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // Closes the database pool on SIGTERM/SIGINT.
  app.enableShutdownHooks();

  // Swagger is served at /api/docs (outside the api/v1 prefix).
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Capture service')
      .setVersion('0.0.1')
      .build(),
  );
  SwaggerModule.setup('api/docs', app, document);

  const config = app.get(ConfigService<EnvironmentVariables, true>);
  await app.listen(config.get('PORT', { infer: true }));
}
void bootstrap();
