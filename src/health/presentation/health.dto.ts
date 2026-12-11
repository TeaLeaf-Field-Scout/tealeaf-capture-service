import { ApiProperty } from '@nestjs/swagger';
import type { DependencyStatus } from '../domain/health.ports';

export class LiveResponseDto {
  @ApiProperty({ example: 'ok' })
  status: 'ok';
}

export class ReadinessDependenciesDto {
  @ApiProperty({ enum: ['ok', 'down'], example: 'ok' })
  database: DependencyStatus;

  @ApiProperty({
    enum: ['ok', 'down', 'disabled'],
    example: 'disabled',
    description:
      '"disabled" while STORAGE_ENABLED=false. It does not make readiness fail.',
  })
  storage: DependencyStatus;
}

export class ReadinessResponseDto {
  @ApiProperty({ enum: ['ok', 'unavailable'], example: 'ok' })
  status: 'ok' | 'unavailable';

  @ApiProperty({ type: ReadinessDependenciesDto })
  dependencies: ReadinessDependenciesDto;
}
