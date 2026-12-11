import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { correlationIdMiddleware } from './common/correlation-id/correlation-id.middleware';
import type { EnvironmentVariables } from './config/environment.variables';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // First in the chain, so every response (including 404 and validation errors) carries the id.
  app.use(correlationIdMiddleware);
  app.setGlobalPrefix('api/v1');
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
    new DocumentBuilder().setTitle('Capture service').setVersion('0.0.1').build(),
  );
  SwaggerModule.setup('api/docs', app, document);

  const config = app.get(ConfigService<EnvironmentVariables, true>);
  await app.listen(config.get('PORT', { infer: true }));
}
void bootstrap();
