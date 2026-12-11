// Creates the real local env files (.env and docker/.env) from their .example files by
// replacing every CHANGE_ME* placeholder with a random alphanumeric secret.
// - The same placeholder gets the same secret in both files, so passwords stay in sync.
// - Never overwrites an existing file. Never prints, logs or returns secret values.
import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pairs = [
  { example: join(root, '.env.example'), target: join(root, '.env') },
  { example: join(root, 'docker', '.env.example'), target: join(root, 'docker', '.env') },
];

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const generate = (length = 32) =>
  Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

const existing = pairs.filter((p) => existsSync(p.target));
if (existing.length === pairs.length) {
  console.log('Both env files already exist. Nothing to do.');
  process.exit(0);
}
if (existing.length > 0) {
  console.error(
    'Only one of .env and docker/.env exists. Refusing to continue because the passwords ' +
      'must match in both files and existing files are never overwritten or read. ' +
      'Remove the incomplete set yourself (your own decision) and run this script again.',
  );
  process.exit(1);
}

const secrets = new Map();
const placeholder = /CHANGE_ME[A-Z0-9_]*/g;
for (const { example, target } of pairs) {
  const rendered = readFileSync(example, 'utf8').replace(placeholder, (token) => {
    if (!secrets.has(token)) secrets.set(token, generate());
    return secrets.get(token);
  });
  writeFileSync(target, rendered, { encoding: 'utf8', flag: 'wx' });
  console.log(`Created ${target.slice(root.length + 1)}`);
}
console.log(`Replaced ${secrets.size} placeholder(s) with generated secrets (values not shown).`);
