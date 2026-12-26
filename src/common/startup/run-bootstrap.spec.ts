import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  describeStartupError,
  runBootstrap,
  STARTUP_MESSAGE_MAX_LENGTH,
} from './run-bootstrap';

describe('describeStartupError', () => {
  it('returns the error name and message', () => {
    const error = new TypeError('Invalid environment configuration. Missing or invalid variables: PORT');
    expect(describeStartupError(error)).toEqual({
      name: 'TypeError',
      message: 'Invalid environment configuration. Missing or invalid variables: PORT',
    });
  });

  it('replaces anything shaped like a URL (connection strings can carry credentials)', () => {
    const { message } = describeStartupError(
      new Error('connect failed for postgresql://app_user:pw-123@db.internal:5432/capture_db, retrying https://example.test/x?token=abc'),
    );
    // The pattern takes everything up to the next space, so the comma after the first URL goes with it.
    expect(message).toBe('connect failed for [url removed] retrying [url removed]');
    expect(message).not.toContain('pw-123');
    expect(message).not.toContain('app_user');
    expect(message).not.toContain('token=abc');
  });

  it('collapses line breaks and cuts the message at the cap', () => {
    const long = describeStartupError(new Error(`${'a'.repeat(500)}\nsecond line`));
    expect(long.message).toHaveLength(STARTUP_MESSAGE_MAX_LENGTH);
    expect(long.message).not.toContain('\n');
    expect(describeStartupError(new Error('one\n  two\r\nthree')).message).toBe('one two three');
  });

  it('never includes the stack', () => {
    const error = new Error('boom');
    const described = JSON.stringify(describeStartupError(error));
    expect(described).not.toContain('at ');
    expect(described).not.toContain('.ts');
  });

  it.each([
    ['a string', 'postgresql://u:secret@h/db'],
    ['an object', { password: 'secret-value' }],
    ['null', null],
    ['undefined', undefined],
  ])('never turns a thrown non-Error (%s) into text', (_label, thrown) => {
    expect(describeStartupError(thrown)).toEqual({ name: 'NonError', message: '' });
  });

  it('falls back to "Error" for an error without a name', () => {
    const error = new Error('x');
    error.name = '';
    expect(describeStartupError(error).name).toBe('Error');
  });
});

describe('runBootstrap', () => {
  const deps = () => ({ logger: { error: jest.fn() }, exit: jest.fn() });

  it('logs one line with the name and scrubbed message and exits with code 1 when start fails', async () => {
    const d = deps();
    const error = new Error('cannot reach postgresql://user:pw@host/db now');
    error.name = 'ConnectionError';
    await runBootstrap(() => Promise.reject(error), d);
    expect(d.logger.error).toHaveBeenCalledTimes(1);
    expect(d.logger.error).toHaveBeenCalledWith('Startup failed: ConnectionError: cannot reach [url removed] now');
    expect(d.exit).toHaveBeenCalledTimes(1);
    expect(d.exit).toHaveBeenCalledWith(1);
  });

  it('logs no stack text', async () => {
    const d = deps();
    await runBootstrap(() => Promise.reject(new Error('boom')), d);
    const line = String(d.logger.error.mock.calls[0][0]);
    expect(line).toBe('Startup failed: Error: boom');
    expect(line).not.toMatch(/\bat\b.*\(/);
  });

  it('logs only a fixed name for a thrown non-Error', async () => {
    const d = deps();
    await runBootstrap(() => Promise.reject('postgresql://u:secret@h/db'), d);
    expect(d.logger.error).toHaveBeenCalledWith('Startup failed: NonError');
    expect(d.exit).toHaveBeenCalledWith(1);
  });

  it('does not log or exit when start succeeds', async () => {
    const d = deps();
    await runBootstrap(() => Promise.resolve(), d);
    expect(d.logger.error).not.toHaveBeenCalled();
    expect(d.exit).not.toHaveBeenCalled();
  });
});

describe('startup wiring in main.ts', () => {
  const SRC = resolve(__dirname, '..', '..');

  it('main.ts starts through runBootstrap and no longer leaves a bare void bootstrap()', () => {
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    expect(main).toMatch(/runBootstrap\(bootstrap\)/);
    expect(main).not.toMatch(/void bootstrap\(\)/);
  });

  it('the startup files import no Capture code', () => {
    const dir = __dirname;
    const files = readdirSync(dir)
      .map((name) => join(dir, name))
      .filter((p) => statSync(p).isFile() && p.endsWith('.ts') && !p.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).not.toMatch(/capture-api/);
    }
  });
});
