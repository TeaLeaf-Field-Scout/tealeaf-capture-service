import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { validateEnvironment } from './config/environment.variables';
import { PhotoLimitsModule } from './config/photo-limits';
import { HealthModule } from './health/health.module';
import { DrizzleModule } from './infrastructure/database/drizzle.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    PhotoLimitsModule,
    DrizzleModule,
    HealthModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
