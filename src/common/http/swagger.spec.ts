import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC = resolve(__dirname, '..', '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');

describe('SWAGGER_ENABLED is read in one place', () => {
  const sources = walk(SRC).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));

  it('only the validation declares it, and only main.ts reads it', () => {
    expect(sources.length).toBeGreaterThan(50);
    const naming = sources.filter((f) => readFileSync(f, 'utf8').includes('SWAGGER_ENABLED')).map(rel).sort();
    expect(naming).toEqual(['config/environment.variables.ts', 'main.ts']);
  });

  it('setupSwagger takes the decision as a parameter and does not read the setting itself', () => {
    const code = readFileSync(join(SRC, 'common', 'http', 'swagger.ts'), 'utf8');
    expect(code).not.toMatch(/ConfigService|process\.env|SWAGGER_ENABLED/);
  });

  it('main.ts passes the setting to setupSwagger and no longer builds the document itself', () => {
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    expect(main).toMatch(/setupSwagger\(app, config\.get\('SWAGGER_ENABLED'/);
    expect(main).not.toMatch(/SwaggerModule|DocumentBuilder/);
  });

  it('the Swagger helper is restricted to the health module and imports no Capture code', () => {
    const code = readFileSync(join(SRC, 'common', 'http', 'swagger.ts'), 'utf8');
    expect(code).toMatch(/include:\s*\[HealthModule\]/);
    expect(code).not.toMatch(/capture-api/);
  });
});
