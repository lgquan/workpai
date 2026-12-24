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

`npm run typecheck` checks the eight strict TypeScript projects and their `test/types/` contracts. `npm run build` compiles `typed/` sources into ignored `generated/` directories and builds the classic renderer and plugins. `npm run test:list` prints the discovered runtime files, static type cases, and the `typed/**/*.ts -> generated/**/*.js` mapping. `npm test` verifies the generated modules, then runs each `.test.mjs` and `.test.js` file once. It does not pass static type cases to Node's runtime test runner.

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
