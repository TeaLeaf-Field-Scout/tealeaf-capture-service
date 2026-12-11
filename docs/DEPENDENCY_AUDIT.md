
## Remediation (10 December 2026)

Approved by the team lead: (a) remove `@nestjs/mau` if unused, (b) bring `cross-spawn` to the patched 7.1.0 line (GHSA-ghv9-86vm-4v8m). Nothing else. Node v26.15.0, npm 11.21.3. Branch: chore/dependency-remediation.

### Before and after

| Severity | Before (full) | After (full) | Before (`--omit=dev`) | After (`--omit=dev`) |
| --- | --- | --- | --- | --- |
| Critical | 1 | 0 | 0 | 0 |
| High | 2 | 0 | 0 | 0 |
| Moderate | 19 | 18 | 0 | 0 |
| Low | 3 | 1 | 0 | 0 |
| **Total** | **25** | **19** | **0** | **0** |

### What changed and why

- **`@nestjs/mau` removed** (`npm uninstall @nestjs/mau`). A search of package.json scripts, nest-cli.json, `src/`, `test/`, `docs/`, `.github/` and config files found no use. The only mentions were generic Nest boilerplate prose in README.md (a link to the Mau platform and an optional global `npm install -g @nestjs/mau` example), which is not a project dependency. The lock file went from 644 to 602 package entries (42 removed). This cleared `tmp`, `undici`, `inquirer` and `external-editor`, which accounts for both high findings and two of the three low ones.
- **`cross-spawn` updated 7.0.6 to 7.1.2** with `npm update cross-spawn`, inside the ranges the parents already allow. Both paths (`jest > @jest/core > jest-changed-files > execa` and `ts-jest > ... > glob@10.5.0 > foreground-child`) now resolve to 7.1.2, so no `overrides` entry was needed and none was added. There is no 6.x copy in the tree. The critical finding is gone.

### Dry-run review (`npm audit fix --dry-run`, nothing applied)

npm would add 205 packages, remove 13 and change 50. It would not fix anything by moving forward. It mostly proposes **downgrades**: Jest packages 30.5.x to 30.4.x, `babel-plugin-istanbul` 8.0.0 to 7.0.1, `glob` 13.0.7 to 10.5.0 (a deprecated line) and 10.5.0 to 7.2.3, `minimatch` to 3.1.5/9.0.9/11.0.5, `@nestjs/cli` 12.0.15 to 12.0.13, `test-exclude` 7.0.2 to 6.0.0, and it would remove `@parcel/watcher`. It also adds `@angular-devkit/*` 22.2.6. These are not semver-major bumps but they are backwards moves that change the toolchain. Recommendation: do not apply. Wait for upstream Jest / `@nestjs/cli` releases that update `glob` and `minimatch`.

### Remaining findings (19)

- 18 moderate and 1 low, all dev-only. The production audit stays clean (0).
- Root causes: `glob` 13.0.7 and `minimatch` (11.0.9, plus older copies in the Jest chain). The Jest packages (`jest`, `@jest/*`, `jest-*`, `babel-jest`, `babel-plugin-istanbul`, `test-exclude`) are flagged only because they depend on them. The one low finding is `@nestjs/cli`, flagged through `minimatch`.
- No fix is available that moves forward. They wait on upstream releases.

### Install-scripts state

`@parcel/watcher@2.6.0` is still installed, pulled in by `jest > @jest/core > jest-haste-map`. `npm ci` still prints the allowScripts warning for it. No approval was added and `npm install-scripts approve` was not run.

### Verification after the changes

`npm ci`, `npm run build`, `npm run lint`, `npm test` and `npm run test:e2e` all passed (exit 0). The dev server started on port 3001 (via `PORT=3001`), `GET http://localhost:3001/` returned 200 `Hello World!`, and the server was stopped by process id.

No forced upgrades. Other updates pending team review.
