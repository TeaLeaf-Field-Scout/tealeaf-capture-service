// Runs the integration tests with the explicit opt-in flag set.
// Works on Windows, macOS and Linux (no inline env syntax in npm scripts).
import { spawnSync } from 'node:child_process';

const result = spawnSync(
  process.execPath,
  [
    '--experimental-vm-modules',
    './node_modules/jest/bin/jest.js',
    '--config',
    './test/jest-integration.json',
    '--runInBand',
  ],
  { stdio: 'inherit', env: { ...process.env, RUN_INTEGRATION_TESTS: 'true' } },
);
process.exit(result.status ?? 1);
