# Working on WorkPai

WorkPai is a Windows desktop AI workspace for projects that span multiple conversations.
Electron hosts the window. DeepSeek Harness (DSH) provides workspace services and the UI foundation.
The Claude Agent SDK handles project conversations, session continuity, and tool execution.

## Find the code that runs

Before changing the desktop, workspace, or plugins, read the [architecture guide](docs/architecture.md).
Trace the affected action from its UI entry point to the service that owns the state.

| If you are changing | Start here |
| --- | --- |
| Window startup or desktop IPC | [Electron entry](src/main.mjs), [desktop](src/official/desktop.mjs), [preload bridge](src/official/typed/preload.cts) |
| Workspace services or plugin registration | [Node.js host](src/official/host.mjs) |
| Project Worker, model calls, or tool registration | [Claude integration](src/official/worker/claude.mjs) and [workspace tools](src/official/worker/dsh-workspace-tools.mjs) |
| Project assistant or conversation lookup | [Project router](src/official/project-router.mjs) and [project history](src/official/project-history.mjs) |
| Memory or shared project tasks | [Memory plugin](plugins/memory/) and [task board](plugins/project-tasks/) |
| Marina or WeChat messages | [Personal assistant](plugins/global-router/), [WeChat bridge](src/official/wechat.mjs), [settings UI](plugins/ui/typed/client.wechat.ts) |
| MCP, skills, or knowledge bases | [Connectors](plugins/connectors/), [skill catalog](src/official/worker/skill-market.mjs), [knowledge service](src/official/knowledge.mjs) |
| Voice calls | [Voice plugin](plugins/voice/) and [host integration](src/official/voice-host.mjs) |
| Settings, composer, or chat layout | [Desktop UI plugin](plugins/ui/) and [style registration](plugins/ui/index.mjs) |

`npm run dev` starts the desktop under `src/official/`. The `src/desktop/` entry runs only in the classic development UI. Stable `.mjs` and `.cjs` files remain as bootstraps or compatibility adapters. Edit maintained implementations under `typed/` and never edit generated output.
Keep DSH customizations in the repository's adapters and plugins so dependency reinstalls preserve them.

## Preserve conversation boundaries

- Keep coding work in the originating project session. Route file edits and terminal calls through the host's session permission checks.
- When changing plan mode, verify that requesting revisions keeps the plan under review and approval starts execution with the session's permissions.
- Scope project assistant lookups and shared tasks to the active workspace. Respect the project recording setting when the Worker writes progress.
- Route WeChat messages into Marina's existing conversation and return replies to the originating chat. Keep Windows completion notices local. Sending a task update to WeChat requires an explicit WeChat follow-up or an eligible unread result under the opt-in **Reminders while away** setting. Recheck the original binding and run before sending.

## Desktop UI

Reuse the [shared styles](plugins/ui/surfaces.css) and the affected feature's stylesheet.
Keep work surfaces solid, use subtle translucency on menus and dialogs, and keep controls stationary on hover.
Check the changed interaction in light and dark themes, at narrow widths, with keyboard focus and reduced motion.

## Run and verify

Use PowerShell at the repository root on Windows x64 with Node.js `^24.22.3` or `>=26.13.1`.
Run `npm ci` on a fresh checkout. For desktop checks, start a separate profile in a new shell.

```powershell
$env:WORKPAI_DATA_DIR = Join-Path $env:TEMP (New-Guid).Guid
npm run dev
```

Keep the same shell and profile to test persistence across restarts. Quit from the system tray to stop the app fully.
Use a sample workspace and synthetic conversations. Remove credentials, private paths, and personal data from fixtures, logs, and screenshots before sharing them.

Run `npm run typecheck` and `npm run build` before testing a fresh checkout. Use `npm run test:list` to inspect the runtime test and generated-module mapping, then run `npm test` for the full runtime suite. After editing host TypeScript, regenerate its JavaScript with `npm run build:host`. Edit the sources under `src/official/typed/` and leave `generated/` out of commits.
Choose checks for the affected behavior. The unified runner only passes `.test.mjs` and `.test.js` files to Node. Static contracts under `test/types/` are checked by `npm run typecheck`.
For Marina and desktop UI changes, run the focused regression suite.

```powershell
node --test plugins/global-router/global-router.test.mjs "plugins/ui/*.test.mjs"
```

- Run `npm run test:voice` for voice changes.
- Run `npm run build` for changes to the voice or knowledge editor builds or the classic UI. Exercise the main desktop separately with `npm run dev`.
- Report the commands run, the observed results, and any unverified scenarios that require a live provider, microphone, or WeChat account.

## Keep documentation in sync

- Update the [user guide](docs/guide.md) for behavior or settings and the [contribution guide](CONTRIBUTING.md) for setup, build, or test changes.
- Keep the [English README](README.md) and [Simplified Chinese README](README_zh-CN.md) aligned when changing quick-start steps, examples, or requirements.
- Update the [architecture guide](docs/architecture.md) when module responsibilities or data flows change. Verify relative links from the published repository root.
- Follow [SECURITY.md](SECURITY.md) for private reports involving sensitive data.
