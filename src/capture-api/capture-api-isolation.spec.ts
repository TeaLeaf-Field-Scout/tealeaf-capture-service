import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import * as ts from 'typescript';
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

  // B7 (PROVISIONAL): the composition module and the flag-consistency check exist but are NOT registered in the deployed
  // application. The deployed AppModule has no Capture routes.
  it('AppModule does not import CaptureCompositionModule or the flag-consistency check, and does not reach them', () => {
    const appModule = join(SRC, 'app.module.ts');
    const text = readFileSync(appModule, 'utf8');
    expect(text).not.toMatch(
      /CaptureCompositionModule|capture-composition|capture-flag|captureFlagCheckProvider|captureApiEnabledFromEnvironment|assertCaptureFlagMatches|CAPTURE_API_ENABLED/,
    );
    const slash = (f: string) => f.replace(/\\/g, '/');
    const reached = [...closure([appModule, join(SRC, 'main.ts')])].map(slash);
    expect(reached.filter((f) => /\/capture-composition\//.test(f) || f.endsWith('/config/capture-flag.ts'))).toEqual([]);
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

describe('the development harness is outside the production graph and build (slice B2.D)', () => {
  const ROOT = resolve(SRC, '..');
  it('the production build compiles only src: tsconfig.build.json includes src and nothing from test/', () => {
    const configPath = join(ROOT, 'tsconfig.build.json');
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, (f) => ts.sys.readFile(f)).config, ts.sys, ROOT);
    expect(parsed.fileNames.length).toBeGreaterThan(50);
    const slash = (f: string) => f.replace(/\\/g, '/');
    expect(parsed.fileNames.filter((f) => /dev-harness|\/test\//.test(slash(f)))).toEqual([]);
    expect(parsed.fileNames.every((f) => slash(f).startsWith(`${slash(SRC)}/`))).toBe(true);
    expect(parsed.fileNames.filter((f) => f.endsWith('.spec.ts'))).toEqual([]);
  });
  it('AppModule and main.ts never reach the dev harness, the dev module or a dev route', () => {
    const reached = [...closure([join(SRC, 'app.module.ts'), join(SRC, 'main.ts')])];
    expect(reached.filter((f) => /dev-harness|capture-dev/.test(f.replace(/\\/g, '/')))).toEqual([]);
  });
  it('no source file under src (spec files aside) names the harness, its flag or its routes', () => {
    const offenders = walk(SRC)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .filter((f) => /dev-harness|CAPTURE_DEV_|capture-dev-main|\/dev\/token|DevHarnessModule/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
  it('the harness files exist where the documentation says, outside src', () => {
    for (const name of ['capture-dev-main.ts', 'dev-gates.ts', 'dev-identity.ts', 'dev-module.ts', 'smoke.ts']) {
      expect(existsSync(join(ROOT, 'test', 'dev-harness', name))).toBe(true);
    }
    expect(existsSync(join(SRC, 'dev'))).toBe(false);
  });
});
