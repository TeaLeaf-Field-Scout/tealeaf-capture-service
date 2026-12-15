import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import {
  createRequestLoggingMiddleware,
  pathWithoutQuery,
} from './request-logging.middleware';

function run(req: Partial<Request> & Record<string, unknown>, status = 200) {
  const logger = { log: jest.fn(), debug: jest.fn() };
  const res = Object.assign(new EventEmitter(), { statusCode: status });
  const next = jest.fn() as unknown as NextFunction;
  createRequestLoggingMiddleware(logger)(
    req as Request,
    res as unknown as Response,
    next,
  );
  expect(next).toHaveBeenCalled();
  res.emit('finish');
  return logger;
}

describe('pathWithoutQuery', () => {
  it('drops the query string', () => {
    expect(pathWithoutQuery('/a/b?token=secret&x=1')).toBe('/a/b');
    expect(pathWithoutQuery('/a/b')).toBe('/a/b');
    expect(pathWithoutQuery('/a?')).toBe('/a');
  });
});

describe('request logging middleware', () => {
  it('logs method, path without query, status, duration and correlation id', () => {
    const logger = run(
      {
        method: 'POST',
        originalUrl: '/api/v1/things?token=secret',
        correlationId: 'abc-12345',
      },
      201,
    );
    expect(logger.debug).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledTimes(1);
    const line = logger.log.mock.calls[0][0] as string;
    expect(line).toMatch(
      /^POST \/api\/v1\/things 201 \d+ms correlationId=abc-12345$/,
    );
    expect(line).not.toContain('secret');
    expect(line).not.toContain('?');
  });

  it.each([
    '/api/v1/health/live',
    '/api/v1/health/ready?x=1',
    '/api/v1/health',
  ])('logs health route %s at debug level', (url) => {
    const logger = run({
      method: 'GET',
      originalUrl: url,
      correlationId: 'abc-12345',
    });
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);
  });

  it('does not treat look-alike paths as health', () => {
    const logger = run({ method: 'GET', originalUrl: '/api/v1/healthy' });
    expect(logger.log).toHaveBeenCalledTimes(1);
  });

  it('never puts headers, cookies, authorization or bodies in the line', () => {
    const logger = run({
      method: 'POST',
      originalUrl: '/api/v1/things',
      correlationId: 'abc-12345',
      headers: {
        authorization: 'Bearer SECRET-TOKEN',
        cookie: 'sid=SECRET-COOKIE',
      },
      body: { password: 'SECRET-BODY' },
    });
    const line = logger.log.mock.calls[0][0] as string;
    expect(line).not.toMatch(/SECRET/);
    expect(line).not.toMatch(/Bearer|sid=|password/);
  });

  it('uses a dash when there is no correlation id', () => {
    const logger = run({ method: 'GET', originalUrl: '/x' });
    expect(logger.log.mock.calls[0][0]).toMatch(/correlationId=-$/);
  });
});
