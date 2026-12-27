import { Logger } from '@nestjs/common';

/** Longest message the startup handler logs. */
export const STARTUP_MESSAGE_MAX_LENGTH = 300;

const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;

export interface StartupErrorDescription {
  name: string;
  message: string;
}

/**
 * What may be logged about a startup failure: the error name and a scrubbed message, never the stack.
 * The message has line breaks collapsed, anything shaped like `scheme://...` replaced (connection strings can carry
 * credentials) and is cut at STARTUP_MESSAGE_MAX_LENGTH. A thrown value that is not an Error is never turned into text.
 * Configuration validation errors already name variables only; messages of third-party errors are scrubbed best-effort.
 */
export function describeStartupError(error: unknown): StartupErrorDescription {
  if (!(error instanceof Error)) {
    return { name: 'NonError', message: '' };
  }
  const name = typeof error.name === 'string' && error.name.length > 0 ? error.name : 'Error';
  const raw = typeof error.message === 'string' ? error.message : '';
  const message = raw
    .replace(URL_PATTERN, '[url removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, STARTUP_MESSAGE_MAX_LENGTH);
  return { name, message };
}

export interface RunBootstrapDeps {
  logger?: { error(message: string): void };
  exit?: (code: number) => void;
}

/**
 * Runs the application start. If it fails, one line (error name and scrubbed message) is logged and the process exits
 * with code 1; the stack is never logged. Injectable so a test needs no server and no real exit.
 */
export async function runBootstrap(
  start: () => Promise<unknown>,
  deps: RunBootstrapDeps = {},
): Promise<void> {
  const logger = deps.logger ?? new Logger('Bootstrap');
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  try {
    await start();
  } catch (error) {
    const { name, message } = describeStartupError(error);
    logger.error(message.length > 0 ? `Startup failed: ${name}: ${message}` : `Startup failed: ${name}`);
    exit(1);
  }
}
