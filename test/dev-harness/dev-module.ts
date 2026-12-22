import { Body, Controller, Get, HttpCode, HttpException, Inject, Module, Post, Req, type DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { CaptureApiModule } from '../../src/capture-api/capture-api.module';
import { DEFAULT_STORE_CONFIG, PgStoredPairResolver, fromPgPool } from '../../src/capture-api/persistence';
import type { SyntheticFolderStorage } from '../support/capture-api/synthetic-object-storage';
import { BANNER } from './dev-gates';
import { DEFAULT_TOKEN_SECONDS, DEV_USERS, DevIdentity, MAX_TOKEN_SECONDS } from './dev-identity';

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The /dev routes exist only in this entrypoint (they are outside /api/v1, so the Capture pipeline never sees them).
 * Each answers a loopback peer only, even though the socket is bound to 127.0.0.1.
 */
@Controller('dev')
export class DevController {
  constructor(@Inject(DevIdentity) private readonly identity: DevIdentity) {}

  @Get('ping')
  ping(@Req() request: Request) {
    this.assertLoopback(request);
    return { harness: BANNER, users: DEV_USERS.map((u) => ({ subject: u.subject, note: u.note })) };
  }

  /** POST /dev/token { user, expiresInSeconds? } -> { accessToken, tokenType, expiresAt, subject, deviceId, estateId, divisionId } */
  @Post('token')
  @HttpCode(200)
  token(@Req() request: Request, @Body() body: unknown) {
    this.assertLoopback(request);
    if (!isPlainObject(body) || typeof body.user !== 'string') throw this.fail(400, 'bad_request');
    const user = this.identity.userOf(body.user);
    if (!user) throw this.fail(404, 'unknown_user');
    let seconds = DEFAULT_TOKEN_SECONDS;
    if (body.expiresInSeconds !== undefined) {
      const n = body.expiresInSeconds;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_TOKEN_SECONDS) throw this.fail(400, 'bad_request');
      seconds = n;
    }
    return this.identity.issue(user, seconds);
  }

  private assertLoopback(request: Request): void {
    if (!LOOPBACK_PEERS.has(request.socket.remoteAddress ?? '')) throw this.fail(403, 'loopback_only');
  }

  private fail(status: number, code: string): HttpException {
    return new HttpException({ error: code }, status);
  }
}

export interface DevHarnessResources {
  pool: Pool;
  storage: SyntheticFolderStorage;
  identity: DevIdentity;
}

/** The development composition: the unchanged CaptureApiModule over synthetic ports. Never imported by src. */
@Module({})
export class DevHarnessModule {
  static forRoot(resources: DevHarnessResources): DynamicModule {
    const db = fromPgPool(resources.pool);
    return {
      module: DevHarnessModule,
      imports: [
        CaptureApiModule.forRoot({
          verifier: resources.identity.verifier,
          evaluator: resources.identity.evaluator,
          storedPairs: new PgStoredPairResolver(db, DEFAULT_STORE_CONFIG),
          persistence: { db },
          storage: resources.storage,
        }),
      ],
      controllers: [DevController],
      providers: [{ provide: DevIdentity, useValue: resources.identity }],
    };
  }
}
