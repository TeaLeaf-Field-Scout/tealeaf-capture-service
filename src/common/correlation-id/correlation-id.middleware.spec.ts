import type { NextFunction, Request, Response } from 'express';
import {
  CORRELATION_ID_HEADER,
  correlationIdMiddleware,
  type CorrelationIdRequest,
} from './correlation-id.middleware';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function run(headerValue?: string | string[]) {
  const req = {
    headers:
      headerValue === undefined ? {} : { 'x-correlation-id': headerValue },
  } as unknown as Request;
  const setHeader = jest.fn();
  const res = { setHeader } as unknown as Response;
  const next = jest.fn() as unknown as NextFunction;
  correlationIdMiddleware(req, res, next);
  return {
    id: (req as CorrelationIdRequest).correlationId,
    setHeader,
    next: next as unknown as jest.Mock,
  };
}

describe('correlationIdMiddleware', () => {
  it('keeps a valid incoming id', () => {
    const { id, setHeader, next } = run('abc12345-valid_ID');
    expect(id).toBe('abc12345-valid_ID');
    expect(setHeader).toHaveBeenCalledWith(CORRELATION_ID_HEADER, id);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('accepts the length boundaries (8 and 64)', () => {
    expect(run('a'.repeat(8)).id).toBe('a'.repeat(8));
    expect(run('a'.repeat(64)).id).toBe('a'.repeat(64));
  });

  it('generates a UUID when the header is missing', () => {
    const { id, setHeader } = run();
    expect(id).toMatch(UUID);
    expect(setHeader).toHaveBeenCalledWith(CORRELATION_ID_HEADER, id);
  });

  it.each([
    ['too short', 'a'.repeat(7)],
    ['too long', 'a'.repeat(65)],
    ['bad characters', 'bad id with spaces!'],
    ['header injection attempt', 'abcdefgh\r\nX-Evil: 1'],
    ['empty', ''],
  ])('replaces an invalid id (%s)', (_label, value) => {
    const { id, setHeader } = run(value);
    expect(id).not.toBe(value);
    expect(id).toMatch(UUID);
    expect(setHeader).toHaveBeenCalledWith(CORRELATION_ID_HEADER, id);
  });

  it('replaces a repeated header (array value)', () => {
    expect(run(['abcdefgh1', 'abcdefgh2']).id).toMatch(UUID);
  });

  it('generates unique ids', () => {
    const ids = new Set(Array.from({ length: 50 }, () => run().id));
    expect(ids.size).toBe(50);
  });
});
