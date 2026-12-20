import {
  type ArgumentsHost,
  BadRequestException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  ValidationPipe,
} from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import { IsString } from 'class-validator';
import {
  CaptureExceptionFilter,
  CaptureHttpError,
  mapFrameworkError,
} from './index';

const SECRET = 'secret-internal-reason';

const bodyParserError = (type: string, status: number, base = new Error()) =>
  Object.assign(base, {
    message: SECRET,
    type,
    status,
    statusCode: status,
    expose: true,
  });

class SampleDto {
  @IsString()
  name!: string;
}

async function validationPipeError(): Promise<unknown> {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  return pipe
    .transform({ name: 1 }, { type: 'body', metatype: SampleDto })
    .then(
      () => {
        throw new Error('expected a validation failure');
      },
      (error: unknown) => error,
    );
}

describe('mapFrameworkError', () => {
  it.each<[string, unknown, string, number]>([
    ['unknown route', new NotFoundException(SECRET), 'not_found', 404],
    ['413 exception', new PayloadTooLargeException(), 'payload_too_large', 413],
    ['plain 413', new HttpException(SECRET, 413), 'payload_too_large', 413],
    [
      'raw body-parser too large',
      bodyParserError('entity.too.large', 413),
      'payload_too_large',
      413,
    ],
    [
      '415 exception',
      new UnsupportedMediaTypeException(),
      'unsupported_media_type',
      415,
    ],
    [
      'plain 415',
      new HttpException(SECRET, 415),
      'unsupported_media_type',
      415,
    ],
    [
      'raw body-parser parse failure',
      bodyParserError('entity.parse.failed', 400, new SyntaxError()),
      'request_malformed',
      400,
    ],
    [
      'SyntaxError with status 400',
      Object.assign(new SyntaxError(SECRET), { status: 400 }),
      'request_malformed',
      400,
    ],
    [
      'bad request with a string',
      new BadRequestException(SECRET),
      'request_malformed',
      400,
    ],
    [
      'bad request with a message array',
      new BadRequestException([SECRET]),
      'validation_failed',
      422,
    ],
    ['429', new HttpException(SECRET, 429), 'rate_limited', 429],
    ['unknown 4xx', new HttpException(SECRET, 418), 'request_malformed', 400],
    ['Nest 401', new UnauthorizedException(SECRET), 'auth.token_invalid', 401],
    ['plain 401', new HttpException(SECRET, 401), 'auth.token_invalid', 401],
    ['Nest 403', new ForbiddenException(SECRET), 'auth.forbidden', 403],
    ['plain 403', new HttpException(SECRET, 403), 'auth.forbidden', 403],
    [
      'CaptureHttpError auth.forbidden_scope',
      new CaptureHttpError('auth.forbidden_scope'),
      'auth.forbidden_scope',
      403,
    ],
    ['Nest 500', new InternalServerErrorException(), 'internal_error', 500],
    ['Nest 503', new ServiceUnavailableException(), 'internal_error', 500],
    ['plain Error', new Error(SECRET), 'internal_error', 500],
    ['SyntaxError from our code', new SyntaxError(), 'internal_error', 500],
    ['string', SECRET, 'internal_error', 500],
    ['null', null, 'internal_error', 500],
    ['undefined', undefined, 'internal_error', 500],
    [
      'CaptureHttpError',
      new CaptureHttpError('manifest_changed'),
      'manifest_changed',
      409,
    ],
  ])('maps %s', (_label, error, code, status) => {
    expect(mapFrameworkError(error)).toStrictEqual({ code, status });
  });

  it('maps a real ValidationPipe failure to validation_failed', async () => {
    expect(mapFrameworkError(await validationPipeError())).toStrictEqual({
      code: 'validation_failed',
      status: 422,
    });
  });

  it.each<[string, Error, string]>([
    [
      'malformed JSON',
      bodyParserError('entity.parse.failed', 400, new SyntaxError()),
      'request_malformed',
    ],
    [
      'too large',
      bodyParserError('entity.too.large', 413),
      'payload_too_large',
    ],
    [
      'unsupported charset',
      bodyParserError('charset.unsupported', 415),
      'unsupported_media_type',
    ],
  ])('maps the adapter-wrapped form of %s', (_label, raw, code) => {
    const wrapped: unknown = new ExpressAdapter().mapException(raw);
    expect(wrapped).toBeInstanceOf(HttpException);
    expect(mapFrameworkError(wrapped).code).toBe(code);
  });
});

describe('CaptureExceptionFilter with framework errors', () => {
  function run(exception: unknown) {
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ correlationId: 'corr-0001' }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    new CaptureExceptionFilter().catch(exception, host);
    return response;
  }

  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  it.each<[string, unknown, string, number]>([
    ['404', new NotFoundException(SECRET), 'not_found', 404],
    ['validation', new BadRequestException([SECRET]), 'validation_failed', 422],
    ['unknown 4xx', new HttpException(SECRET, 418), 'request_malformed', 400],
    ['401', new UnauthorizedException(SECRET), 'auth.token_invalid', 401],
    ['403', new ForbiddenException(SECRET), 'auth.forbidden', 403],
    [
      'CaptureHttpError auth.forbidden_scope',
      new CaptureHttpError('auth.forbidden_scope'),
      'auth.forbidden_scope',
      403,
    ],
    ['5xx', new HttpException(SECRET, 502), 'internal_error', 500],
    ['plain Error', new Error(SECRET), 'internal_error', 500],
  ])(
    'writes only code and correlationId for %s',
    (_label, error, code, status) => {
      const res = run(error);
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json.mock.calls).toStrictEqual([
        [{ code, correlationId: 'corr-0001' }],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    },
  );
});
