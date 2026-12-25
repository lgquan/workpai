# Development and contribution

Start with the [English README](README.md). Read the [architecture guide](docs/architecture.md), then make a reproducible change on a separate branch. Describe the affected behavior, reproduction steps, and verification in the commit or pull request. For UI changes, include light and dark theme screenshots made with sample data.

## Isolated test data

Open a new PowerShell window at the repository root and give this process a separate data directory. Quit WorkPai from the system tray when finished.

```powershell
$env:WORKPAI_DATA_DIR = Join-Path $env:TEMP (New-Guid).Guid
npm run dev
```

## Build and test

Install the locked dependencies, then run the type checks and build before the runtime suite.

```powershell
npm ci
npm run typecheck
npm run build
npm run test:list
npm test
```

In the [user guide](docs/guide.md), keep a stable topic ID and searchable aliases directly below each level 2 or 3 heading, for example `<!-- help:skills | 技能 | skill -->`. Limit each section to 2,400 characters. Run `npm run build:host` to refresh the generated index, then `node --test src/official/worker/workpai-help.test.mjs plugins/global-router/global-router.test.mjs` to check offline lookup, missing guides and Marina integration. Leave the generated index out of commits.

`npm run test:list` prints the eight strict TypeScript `typed/**/*.ts -> generated/**/*.js` mappings. `npm run typecheck` also checks the official UI, classic desktop entry, voice workspace, and static type contracts. `npm run build` compiles maintained sources into ignored `generated/` directories and builds the classic renderer and plugins. `npm test` verifies the generated modules, then runs each `.test.mjs` and `.test.js` file once. It does not pass static type cases to Node's runtime test runner.

New features and product modules should use strict TypeScript by default. Put maintained source under the matching project source directory. Host code and most plugins use `typed/`, while the voice plugin keeps its maintained source under `plugins/voice/src/`. Let the build produce runtime JavaScript. Runtime tests may remain `.mjs` or `.js` when they exercise a JavaScript boundary, while type contracts belong under `test/types/`. Add JavaScript only for bootstraps, build and release scripts, stable compatibility adapters, dynamic external boundaries, or a documented fallback. Explain the reason in the review or architecture notes, and never edit or commit `generated/` output.

For a focused change, run the nearest files directly after the build.

```powershell
node --test src/official/worker/usage.test.mjs src/official/worker/gateway.test.mjs
npm run test:voice
```

After editing host TypeScript, `npm run build:host` is enough for a local iteration. Use `npm run build:archive`, `npm run build:brand`, or `npm run build:browser-control` for the corresponding plugin. Do not edit or commit generated JavaScript.

## Windows desktop checks

Use a separate Windows x64 profile for desktop checks. A local installer build uses `npm run package:win`. Real model providers, microphones, WeChat accounts, and signed update packages are optional test conditions. Report which conditions were available and which scenarios remain unverified.

## Reports

Remove private conversations, project paths, credentials, and personal data from reports, fixtures, logs, and screenshots. Follow [SECURITY.md](SECURITY.md) for sensitive reports.
