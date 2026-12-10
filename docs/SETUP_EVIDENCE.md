# Setup Evidence: Capture service (practice), Member 2

Guide: "01 Backend setup and team alignment" (28 November 2026)
Verified on: 10 December 2026, Windows 11, PowerShell
Scope: verification of the existing NestJS foundation only. No business logic, database, schema, DTOs, service contracts or extra endpoints exist.

## 1. Recorded versions

| Item | Version |
| --- | --- |
| Node.js | v26.13.1 |
| npm | 11.20.0 |
| Nest CLI (`@nestjs/cli`, installed) | 12.0.15 (package.json range `^12.0.0`) |
| Nest framework (`@nestjs/core`, `common`, `platform-express`, installed) | 12.6.3 (package.json range `^12.0.1`) |
| TypeScript | 6.0.3 (package.json range `^6.0.2`) |
| Jest | 30.5.2 (package.json range `^30.0.0`) |
| ts-jest | package.json range `^29.4.0` |

Guide choices:

- TypeScript strict: **on** (`"strict": true` in tsconfig.json; `strictPropertyInitialization` is turned off).
- Module format: **CommonJS output**. tsconfig uses `"module": "nodenext"` and package.json has no `"type"` field, so files compile as CommonJS. `dist/main.js` uses `require(...)`.
- Test runner: **Jest** (unit tests `*.spec.ts` in `src/`, e2e in `test/`).

## 2. Command results

| Command | Result | Reason |
| --- | --- | --- |
| `npm ci` | PASS | Installed exactly from package-lock.json, exit 0. It reported 25 vulnerabilities in dependencies (3 low, 19 moderate, 2 high, 1 critical). Nothing was changed. |
| `npm run build` | PASS | `nest build` finished with exit 0 and no errors. |
| `npm run test` | PASS | 1 suite, 1 test passed. |
| `npm run test:e2e` | PASS | 1 suite, 1 test passed. |
| `npm run lint` | PASS | `oxlint --type-aware src/ test/` exited 0. Nothing was fixed. |
| `npm run start:dev` | PASS | Compiled with 0 errors. The app mapped `GET /` and listened on port 3000. Port 3000 was free before the run. |
| Hello World check | PASS | A single `Invoke-WebRequest http://localhost:3000` returned status 200 with body `Hello World!`. |
| Server stop | PASS | The dev process tree was stopped and port 3000 was no longer listening afterwards. |

Notes:

- `npm run test` and `npm run test:e2e` print a Node `ExperimentalWarning: VM Modules` message. This comes from `--experimental-vm-modules` in the generated scripts and is not a failure.
- `npm ci` warned that `@parcel/watcher@2.6.0` has install scripts not covered by `allowScripts`. This is informational and nothing was approved.

## 3. .gitignore check

All required rules are present: `node_modules/`, `dist/`, `coverage/`, `.env`, `.env.*`, `!.env.example`, `*.log`.
Missing rules: none. The file also ignores `*.tsbuildinfo`.

## 4. Completion checklist

- [x] Repository URL and tool versions: https://github.com/KAVINDU-GIT-PLACE/tealeaf-capture-practice (tool versions recorded in section 1)
- [x] Build passed
- [x] Unit tests passed
- [x] E2E tests passed
- [x] Hello World verified (`GET /` returns `Hello World!`)
- [x] No tracked dependencies or secrets (node_modules tracked count is 0, confirmed by the owner. No `.env` file exists.)
- [x] `main` pushed (confirmed by the owner)
- [x] Feature branch pushed (confirmed by the owner)

## 5. Generated files and what they are for

- **AGENTS.md**: Guidance for AI coding agents working in the repository. It points to the current NestJS docs (`https://docs.nestjs.com/llms.txt`), lists Nest's first-party packages to check before adding another library, and describes the project layout and testing. It does affect how we work:
  - Check Nest's first-party packages before adding a library or writing our own.
  - When a task says how to test, follow it. Otherwise cover changed behaviour with focused tests, not broad e2e suites.
  - Unit tests sit beside the code as `*.spec.ts` and the e2e test lives in `test/`.
  - This NestJS version is newer than most tooling knows, so use the linked docs.
- **.oxlintrc.json**: Config for the Oxlint linter (`npm run lint`, type-aware). It turns `typescript/no-explicit-any` off and `typescript/no-floating-promises` to error, and sets the Node environment.
- **jest.config.ts**: Config for the unit tests. It runs `*.spec.ts` files through ts-jest in a Node environment, reads path aliases from tsconfig.json, and writes coverage to `./coverage`. The e2e tests use `test/jest-e2e.json` instead.
- **.gitattributes**: `* text=auto eol=lf` normalises text files to LF line endings in the repository, so Windows and other machines do not produce line-ending-only diffs.

Other config read: `.prettierrc` (single quotes, trailing commas everywhere), `nest-cli.json` (schematics collection, `src` as source root, `deleteOutDir` on build), `tsconfig.json` (see section 1).
