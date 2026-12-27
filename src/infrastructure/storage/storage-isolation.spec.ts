import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * B3 isolation (slices 4 and 7): the S3-style adapter and the sentinel readiness checker exist but are NOT registered
 * anywhere. The deployed application (AppModule, main.ts) and the B7 composition must not reach them, and nothing
 * here may import a storage SDK or touch TLS verification.
 */
const SRC = resolve(__dirname, '..', '..');
const ROOT = resolve(SRC, '..');
const S3_DIR = join(SRC, 'infrastructure', 'storage', 's3');
const SENTINEL_CHECKER = join(SRC, 'infrastructure', 'storage', 'sentinel-storage.health-checker.ts');
const slash = (file: string): string => file.replace(/\\/g, '/');

function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const found: string[] = [];
  const pattern = /(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]*)['"]/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) found.push(m[1] as string);
  return found;
}

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function closure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsOf(file)) {
      const target = resolveImport(file, spec);
      if (target?.endsWith('.ts')) queue.push(target);
    }
  }
  return seen;
}

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

const productionFiles = (dir: string): string[] => walk(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
const withoutComments = (file: string): string =>
  readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

describe('B3 isolation: the adapter and the sentinel checker are not registered anywhere', () => {
  const guarded = (): string[] => [...productionFiles(S3_DIR), ...(existsSync(SENTINEL_CHECKER) ? [SENTINEL_CHECKER] : [])];

  it('the guard really sees the adapter files', () => {
    expect(productionFiles(S3_DIR).map((f) => slash(f).split('/').pop())).toEqual(
      expect.arrayContaining(['s3-object-storage.ts', 'object-storage-client.ts', 'storage-key.ts', 's3-error-mapper.ts']),
    );
  });

  it('AppModule and main.ts (and everything they import) never reach the adapter or the checker', () => {
    const reached = [...closure([join(SRC, 'app.module.ts'), join(SRC, 'main.ts')])].map(slash);
    expect(reached.length).toBeGreaterThan(3);
    const offenders = reached.filter((f) => f.includes('/infrastructure/storage/s3/') || f.endsWith('sentinel-storage.health-checker.ts'));
    expect(offenders).toEqual([]);
  });

  it('no production file outside the adapter folder (B7 composition, Capture API, health module) imports the adapter or the checker', () => {
    const offenders = productionFiles(SRC)
      .filter((f) => !slash(f).includes('/infrastructure/storage/s3/') && f !== SENTINEL_CHECKER)
      .filter((f) => importsOf(f).some((spec) => /infrastructure\/storage\/s3\/|(^|\/)s3\/|sentinel-storage\.health-checker/.test(spec)))
      .map(slash);
    expect(offenders).toEqual([]);
  });

  it('the health module, the storage module and the Capture composition do not mention them', () => {
    for (const file of ['health/health.module.ts', 'infrastructure/storage/storage.module.ts', 'capture-composition/build-production-ports.ts', 'app.module.ts', 'main.ts']) {
      expect(readFileSync(join(SRC, file), 'utf8')).not.toMatch(/S3ObjectStorage|SentinelStorageHealthChecker|storage\/s3\//);
    }
  });

  it('no registration: none of the new files is a Nest module, provider or controller', () => {
    for (const file of guarded()) expect(withoutComments(file)).not.toMatch(/@Module|@Injectable|@Controller|Test\.createTestingModule/);
  });

  it('no storage SDK or HTTP signing package is imported, in the sources or in package.json', () => {
    const sdk = /(@aws-sdk|aws-sdk|@smithy|aws4|aws4fetch|['"]minio['"]|@google-cloud\/storage)/;
    for (const file of guarded()) expect(readFileSync(file, 'utf8').match(/(?:from|require\()\s*['"][^'"]+['"]/g)?.filter((m) => sdk.test(m)) ?? []).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const names = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})];
    expect(names.filter((name) => sdk.test(`'${name}'`))).toEqual([]);
  });

  it('TLS verification is never touched', () => {
    for (const file of guarded()) expect(withoutComments(file)).not.toMatch(/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|process\.env/);
  });

  it('the new src/capture-api files do not use the word "synthetic" outside comments', () => {
    for (const file of productionFiles(join(SRC, 'capture-api'))) expect(withoutComments(file)).not.toMatch(/synthetic/i);
  });
});
