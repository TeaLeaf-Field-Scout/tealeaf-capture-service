# Dependency Audit: Capture service (practice)

Date: 10 December 2026
Node: v26.15.0
npm: 11.21.3
Commands: `npm audit --json` (full), `npm audit --omit=dev`, `npm ls <package> --all`. Analysis only. No fix was applied.

**No changes were made. No forced upgrades. Decisions pending team review.**

## Summary

| Severity | Count |
| --- | --- |
| Critical | 1 |
| High | 2 |
| Moderate | 19 |
| Low | 3 |
| **Total** | **25** |

**Production audit: clean.** `npm audit --omit=dev` reports 0 vulnerabilities. The runtime dependencies are `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `reflect-metadata` and `rxjs`. Every finding below comes from devDependencies only.

## Critical and high

| Package | Installed | Severity | Advisories (GHSA) | Vulnerable range | Dependency path (direct parent first) | Runtime or dev-only | Fix available / breaking? | Recommendation |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cross-spawn | 7.0.6 | Critical | Command injection on Windows when spawning batch files (GHSA-ghv9-86vm-4v8m); Argument injection on Windows via backslashes before a double quote (GHSA-m6qr-m48x-3xhh); Command injection on Windows when the command is not a plain program name or path (GHSA-w3gc-668g-rf8f) | 7.0.0 - 7.1.0 (per the advisories: `>=7.0.0 <7.1.1`) | `jest` > `@jest/core` > `jest-changed-files` > `execa@5.1.1` > `cross-spawn`; also `ts-jest` > `@jest/transform` > `babel-plugin-istanbul` > `test-exclude` > `glob@10.5.0` > `foreground-child` > `cross-spawn` | Dev-only | Yes, fix available, not flagged semver-major | Leave until the Jest toolchain updates it. It is only used by test tooling and is not in production. Review with the team. |
| tmp | 0.0.33 | High | tmp allows arbitrary temporary file / directory write via symbolic link `dir` parameter (GHSA-52f5-9888-hmc6); tmp has Path Traversal via unsanitized prefix/postfix that enables directory escape (GHSA-ph9p-34f9-6g65) | `<=0.2.5` | `@nestjs/mau` > `inquirer@8.2.6` > `external-editor@3.1.0` > `tmp` | Dev-only | Fix offered is `@nestjs/mau@0.0.6`, flagged semver-major. This is a downgrade from the installed 0.2.9, so it is not a real upgrade path. | Review with the team. `@nestjs/mau` is a deployment tool that the starter added to devDependencies. Ask whether we need it at all. |
| undici | 6.20.1 | High | 22 advisories, e.g. Use of Insufficiently Random Values (GHSA-c76h-2ccp-4975), unbounded decompression chain (GHSA-g9mf-h72j-4rw9), HTTP Request/Response Smuggling (GHSA-2mjp-6q6p-2qxm), TLS certificate validation bypass via dropped tls options in Agent (GHSA-2m5v-pch6-74hx), plus further WebSocket, cookie, CRLF and DoS advisories. Run `npm audit --json` for the full list. | `<=6.29.0` | `@nestjs/mau` > `undici` | Dev-only | Same as tmp: only `@nestjs/mau@0.0.6`, flagged semver-major (a downgrade). | Review with the team. Same decision as tmp: keep `@nestjs/mau` or not. |

## Moderate and low

| Package | Installed | Severity | Issue (GHSA where npm shows one) | Pulled in by | Dev-only | Fix available / breaking? | Recommendation |
| --- | --- | --- | --- | --- | --- | --- | --- |
| glob | 13.0.7 | Moderate | AbortSignal cancellation bypass (GHSA-3g3m-2fjr-6pw4); `ignore` patterns lack braceExpandMax limit (GHSA-qxr8-q827-836c); absolute `ignore` pattern bypassed when path contains braces (GHSA-c6wh-w8c3-cv3g) | `jest` > `@jest/core` > `@jest/reporters` (also used by `jest-config`, `jest-runtime`) | Yes | Yes, not major | Leave until Jest updates. |
| minimatch | 11.0.9 (also 10.2.6, 9.0.9 deeper) | Moderate | globparts amplification DoS (GHSA-g3hv-75wg-m249); `minimatch.escape()` mismatch (GHSA-c859-jr93-m5j4); proto key cache bypass (GHSA-3924-r96c-gp9w) | `@nestjs/cli` (11.0.9); `glob` and `test-exclude` in the Jest chain | Yes | Yes, not major | Leave until `@nestjs/cli` and Jest update. |
| @nestjs/mau | 0.2.9 | Moderate | Inherited from `undici` and `inquirer` (no own advisory) | Direct devDependency | Yes | Only `0.0.6`, flagged major (downgrade) | Review with the team. Candidate for removal if not needed. |
| jest | 30.5.2 | Moderate | Inherited from the `@jest/*` chain via `glob`/`minimatch` | Direct devDependency | Yes | Yes, not major | Leave until Jest releases an update. |
| @jest/core, @jest/expect, @jest/globals, @jest/reporters, @jest/transform, babel-jest, babel-plugin-istanbul, jest-circus, jest-cli, jest-config, jest-resolve-dependencies, jest-runner, jest-runtime, jest-snapshot, test-exclude | 30.5.2 (babel-plugin-istanbul 8.0.0, test-exclude 7.0.2) | Moderate (15 packages) | No advisory of their own; flagged only because they depend on vulnerable `glob`/`minimatch` | Jest chain (`jest`, and `ts-jest` for `@jest/transform`, `babel-plugin-istanbul`, `test-exclude`) | Yes | Yes, not major | Leave. These clear when `glob`/`minimatch` are updated upstream. |
| @nestjs/cli | 12.0.15 | Low | Inherited from `minimatch` | Direct devDependency | Yes | Yes, not major | Leave until the CLI updates `minimatch`. |
| inquirer | 8.2.6 | Low | Inherited from `external-editor` > `tmp` | `@nestjs/mau` | Yes | Only `@nestjs/mau@0.0.6`, flagged major | Review with `@nestjs/mau`. |
| external-editor | 3.1.0 | Low | Inherited from `tmp` | `@nestjs/mau` > `inquirer` | Yes | Only `@nestjs/mau@0.0.6`, flagged major | Review with `@nestjs/mau`. |

Counts check: 1 critical, 2 high, 19 moderate (glob, minimatch, @nestjs/mau, jest, plus the 15 grouped packages), 3 low.

## Warnings

1. **Deprecated `glob@10.5.0`**: pulled in by `ts-jest` > `@jest/transform` > `babel-plugin-istanbul` > `test-exclude` > `glob@10.5.0` (dev-only). It is not a direct dependency, so we cannot fix it ourselves. It should resolve when `ts-jest`, Jest or `test-exclude` update.
2. **`@parcel/watcher@2.6.0` install-scripts / allowScripts warning**: pulled in by `jest` > `@jest/core` > `jest-haste-map` > `@parcel/watcher` (dev-only). npm reports that its install script (`node scripts/build-from-source.js`) is not covered by `allowScripts`. Nothing was approved. Review with `npm install-scripts ls` if the team wants an explicit policy.

## Notes and limits

- The fix npm offers for `@nestjs/mau` is version 0.0.6, which is older than the installed 0.2.9. Do not apply it blindly. The sensible question is whether `@nestjs/mau` should be in devDependencies at all.
- Several advisory ranges in the audit data look odd against installed versions (for example cross-spawn 7.0.6 is reported as inside a `7.0.0 - 7.1.0` range). These are recorded exactly as `npm audit` printed them and were not independently checked against the advisory sources.
- No `.env` files were opened.

**No changes were made. No forced upgrades. Decisions pending team review.**
