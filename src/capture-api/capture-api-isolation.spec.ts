import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { CAPTURE_TOKEN_VERIFIER } from './capture-api.tokens';
import { CaptureApiModule } from './capture-api.module';

/**
 * B2 is not active: nothing the application imports may reach it (activation is slice B7), and no production
 * composition may resolve a synthetic adapter.
 */
const SRC = resolve(__dirname, '..');
const B2 = resolve(__dirname);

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

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe('B2 isolation', () => {
  it('AppModule and main.ts (and everything they import) never import src/capture-api', () => {
    const reached = closure([join(SRC, 'app.module.ts'), join(SRC, 'main.ts')]);
    expect(reached.size).toBeGreaterThan(3); // the walk really walked
    const offenders = [...reached].filter((f) => f.startsWith(`${B2}\\`) || f.startsWith(`${B2}/`));
    expect(offenders).toEqual([]);
  });

  it('no non-spec file under src imports from test/ or a synthetic adapter of B2', () => {
    const files = walk(SRC).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    const offenders = files.filter((f) =>
      importsOf(f).some((s) => /(^|\/)test\//.test(s) || /support\/capture-api/.test(s)),
    );
    expect(offenders).toEqual([]);
  });

  it('the B2 sources contain no synthetic adapter and no default port', () => {
    const files = walk(B2).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/synthetic/i);
    }
  });

  it('the B2 sources open no migrator, admin or environment connection (the database comes through the CAPTURE_DB token)', () => {
    const files = walk(B2).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    for (const f of files) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/MIGRATOR|capture_admin|capture_migrator|DATABASE_URL|process\.env|new Pool\(/);
    }
  });

  it('a production composition cannot resolve any port: the module has no defaults', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [CaptureApiModule] }).compile();
    expect(() => moduleRef.get(CAPTURE_TOKEN_VERIFIER, { strict: false })).toThrow();
  });
});
