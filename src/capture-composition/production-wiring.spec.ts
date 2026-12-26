import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The production wiring (B7, PROVISIONAL). The composition module and the flag-consistency check exist but are NOT
 * registered in the deployed AppModule (that is excluded from the current authorization): the application closure
 * reaches none of them. If it is ever registered, src/capture-api is reached ONLY through
 * src/capture-composition/capture-composition.module.ts, and nothing in that closure may be a synthetic or test
 * adapter. capture-api-isolation.spec.ts keeps the assertion that AppModule never imports src/capture-api.
 *
 * The walk follows literal relative imports (type-only imports included, which is conservative).
 */
const SRC = resolve(__dirname, '..');
const COMPOSITION = resolve(__dirname);
const CAPTURE_API = join(SRC, 'capture-api');
const COMPOSITION_MODULE = join(COMPOSITION, 'capture-composition.module.ts');

const slash = (f: string): string => f.replace(/\\/g, '/');
const under = (file: string, dir: string): boolean => slash(file).startsWith(`${slash(dir)}/`);

function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const found: string[] = [];
  const pattern = /(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]*)['"]/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) found.push(m[1]);
  return found;
}

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  for (const c of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return undefined;
}

/** Files reachable from the entries. A file in `stopAt` is included but not walked into. */
function closure(entries: string[], stopAt: readonly string[] = []): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (stopAt.includes(file)) continue;
    for (const spec of importsOf(file)) {
      const target = resolveImport(file, spec);
      if (target?.endsWith('.ts')) queue.push(target);
    }
  }
  return seen;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const nonSpec = (files: string[]): string[] => files.filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const APP_ENTRIES = [join(SRC, 'app.module.ts'), join(SRC, 'main.ts')];
const compositionFiles = nonSpec(walk(COMPOSITION));

describe('production wiring: the composition is NOT part of the deployed application (not registered in AppModule)', () => {
  it('the walk really walked, and the application closure reaches neither the composition, the flag check nor src/capture-api', () => {
    const reached = [...closure(APP_ENTRIES)];
    expect(reached.length).toBeGreaterThan(20);
    expect(reached.filter((f) => under(f, COMPOSITION))).toEqual([]);
    expect(reached.filter((f) => under(f, CAPTURE_API))).toEqual([]);
    expect(reached.map(slash).filter((f) => f.endsWith('config/capture-flag.ts'))).toEqual([]);
  });

  it('the composition closure does reach src/capture-api (it is the only way in) and the walk of it is real', () => {
    const reached = [...closure([COMPOSITION_MODULE])];
    expect(reached.length).toBeGreaterThan(20);
    expect(reached.some((f) => under(f, CAPTURE_API))).toBe(true);
  });

  it('neither AppModule nor main.ts imports anything of the composition', () => {
    expect(importsOf(join(SRC, 'app.module.ts')).filter((s) => /capture-(api|composition)|capture-flag/.test(s))).toEqual([]);
    expect(importsOf(join(SRC, 'main.ts')).filter((s) => /capture-(api|composition)|capture-flag/.test(s))).toEqual([]);
  });
});

describe('production wiring: nothing synthetic or test-only is in the production closure', () => {
  const FORBIDDEN_PATH = /synthetic|support\/capture-api|\/test\/|dev-harness|capture-dev|in-memory-key-resolver/;

  // The production closure as if the composition were registered: the application plus the composition module.
  const PRODUCTION_ENTRIES = [...APP_ENTRIES, COMPOSITION_MODULE];

  it('the closure of the application plus the composition matches no synthetic, test, support or dev-harness path', () => {
    const reached = [...closure(PRODUCTION_ENTRIES)].map(slash);
    expect(reached.filter((f) => FORBIDDEN_PATH.test(f))).toEqual([]);
  });

  it('neither synthetic adapter file of src is in the production closure', () => {
    const reached = [...closure(PRODUCTION_ENTRIES)].map(slash);
    expect(reached.some((f) => f.endsWith('authorization/infrastructure/synthetic-evaluator.ts'))).toBe(false);
    expect(reached.some((f) => f.endsWith('infrastructure/storage/synthetic-storage.ts'))).toBe(false);
  });

  it('the in-memory key resolver is not in key-provider.ts, so the verifier cannot reach it', () => {
    expect(readFileSync(join(SRC, 'common', 'auth', 'key-provider.ts'), 'utf8')).not.toMatch(/InMemoryKeyResolver/);
  });

  it('the closure of the composition files matches no forbidden path and does not include the flag reader', () => {
    expect(compositionFiles.length).toBeGreaterThanOrEqual(6); // tokens, wiring config, brand, placeholders, factory, module
    const reached = [...closure(compositionFiles)].map(slash);
    expect(reached.filter((f) => FORBIDDEN_PATH.test(f))).toEqual([]);
    expect(reached.some((f) => f.endsWith('config/capture-flag.ts'))).toBe(false);
  });

  it('no non-spec composition file names a synthetic adapter, reads the process environment, or loads code dynamically', () => {
    const patterns: Array<[string, RegExp]> = [
      ['synthetic', /synthetic/i],
      ['process.env', /process\.env/],
      ['require(', /\brequire\s*\(/],
      ['dynamic import(', /\bimport\s*\(/],
      ['test/', /(^|[^\w])test\//],
      ['dev-harness', /dev-harness/],
    ];
    for (const file of compositionFiles) {
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const [name, pattern] of patterns) {
        if (pattern.test(code)) throw new Error(`${slash(file)} contains ${name}`);
      }
    }
  });

  it('the process environment is read in exactly one non-spec file of src: config/capture-flag.ts', () => {
    const readers = nonSpec(walk(SRC)).filter((f) => /process\.env/.test(stripComments(readFileSync(f, 'utf8'))));
    expect(readers.map(slash).map((f) => f.slice(slash(SRC).length + 1))).toEqual(['config/capture-flag.ts']);
  });
});

describe('production wiring: the factory takes no ports and brands cannot be imported from outside', () => {
  it('buildProductionPorts has no parameter that accepts ports', () => {
    const text = readFileSync(join(COMPOSITION, 'build-production-ports.ts'), 'utf8');
    const match = /export function buildProductionPorts\(([\s\S]*?)\):\s*CaptureApiPorts/.exec(text);
    expect(match).not.toBeNull();
    const parameters = match?.[1] ?? '';
    expect(parameters).not.toMatch(/CaptureApiPorts|\bports\b|verifier|evaluator|storedPairs|storage/i);
    const inputs = /export interface ProductionWiringInputs \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? '';
    expect(inputs).not.toMatch(/CaptureApiPorts|verifier|evaluator|storedPairs|storage/i);
  });

  it('no non-spec file outside src/capture-composition imports the port-brand file', () => {
    const offenders = nonSpec(walk(SRC))
      .filter((f) => !under(f, COMPOSITION))
      .filter((f) => importsOf(f).some((s) => /port-brand/.test(s)));
    expect(offenders).toEqual([]);
  });

  it('the module is enabled only by the argument of register(), and the flag-off result is empty', () => {
    const moduleText = stripComments(readFileSync(COMPOSITION_MODULE, 'utf8'));
    expect(moduleText).toMatch(/static register\(enabled: boolean\)/);
    expect(moduleText).toMatch(/if \(!enabled\) return \{ module: CaptureCompositionModule \};/);
  });
});
