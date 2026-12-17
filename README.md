# WorkPai

**English** · [简体中文](README_zh-CN.md)

WorkPai is a local-first AI workspace for software projects on Windows. Write and review code with WorkPai Worker, find past decisions with the project assistant, or talk to Marina, your personal assistant, by voice or through WeChat.

**Source v0.2.2** · [Download latest Windows release](https://github.com/lgquan/workpai/releases/latest) · Windows x64 · Node.js 24.9.0 or later for source builds · Requires your own API key

## Quick start

Launch WorkPai from the Windows installer, or open PowerShell in the repository root and run these commands to start from source.

```powershell
npm ci
npm run dev
```

Open **Settings → About** to see the WorkPai version and check for releases. When both platforms have the same version, WorkPai prefers GitCode for Simplified Chinese in Windows and GitHub for other system languages. In **General**, choose whether closing the window keeps WorkPai running in the system tray. Windows installer builds also support starting at login.

### Connect a model

On first launch, select **Set up a model** to open the empty provider list. If you choose **Set up later**, you can return through **Settings → Models**. Check the [supported regions](https://www.anthropic.com/legal/supported-regions) before using Claude Code or the Anthropic API. To configure the API, open **Settings → Models → Add model provider** and choose **Custom model API**.

| Field | Example |
| --- | --- |
| Provider ID | `anthropic-direct` |
| Display name | Anthropic |
| API URL | `https://api.anthropic.com` |
| API protocol | Anthropic Messages |
| API key | Your own Anthropic API key |
| Model ID | An exact model ID from your Anthropic account that supports tool calls |

Create the provider and select the model in a project conversation. Your provider bills you for API usage. AI replies can be inaccurate, incomplete, or out of date. Independently verify important facts before relying on them.

## Try a change across two conversations

1. Open a project folder that contains a website and start a conversation. Turn on **Project tracking** (项目记录) so the Worker can update the shared task board. Enter `/plan` and ask, “Check how the homepage looks in a narrow window. Propose a fix and tell me how to verify it.”
2. Review the plan in the side panel. Request changes (要求修改) or approve the plan (同意执行) to start work. Open the delivered files to check the result. To inspect tool calls, enable **Show trace** (显示轨迹) in Settings and open the **Trace** (轨迹) tab.
3. Start another conversation in the same project. Open the **Project assistant** (项目助手) and ask, “What did we agree to check on the homepage? Quote the original conversation.”

## Working with WorkPai

| What you want to do | Where to start |
| --- | --- |
| Organize the sidebar | Right-click a project or chat to add it to **Favorites**. Pin items independently in **Favorites**, **Projects** and **Chats**. |
| Manage archived chats | Search or filter **Archive** to read past conversations. Unarchive one to continue, or select multiple chats for permanent deletion. |
| Check daily usage | Hover over a day on the home screen for tokens and model requests. You can hide the 53-week heatmap in General settings. |
| Follow a running task | Open the conversation menu and select **Ask Marina to follow up**. Choose desktop or WeChat for this run. |
| Get a preview while away | Link WeChat and message Marina once. Enable **Settings → Bots → WeChat → Reminders while away** for new desktop tasks. WorkPai can send an unread result preview after three idle minutes following completion. |
| Save a reply exactly as written | In a conversation with write access, ask “Save the first code block from your previous reply as index.html.” |
| Get a file in WeChat | With WorkPai running and online, ask Marina to send a file from your PC to your linked WeChat account. The limit is 24 MiB per file. |
| Start a temporary chat | Press **Ctrl+Alt+N** or select **Chats** and click the new chat button at the top right. Each chat has its own working folder, permissions and memory. New folders are grouped by creation year and month under `%USERPROFILE%\WorkPai\Chats\YYYY\MM\`. |
| Write and review code | Choose a model for each conversation and set file permissions once per project. Ask WorkPai Worker to propose a change, implement it, and run tests. |
| Find a past decision | Search **Memory** (记忆) within a conversation or across the project. The project assistant can also look up original messages and tasks. |
| Track progress | Open **Tasks** (任务) to review progress, next steps, and supporting evidence. You and the Worker can both update the board. |
| Use tools and reference material | Select **+** in the message box to choose a skill, an MCP connector, or a knowledge base authorized for the project. The skill marketplace installs skills bundled with the source. |
| Delegate a task | Ask Marina to start or continue a task in a project or temporary chat and report back on the desktop or in WeChat. Specify a configured model if needed. Permission changes apply to the whole project. |
| Find past conversations | Ask Marina to look up earlier messages by keyword and date or check the original wording of a memory. Scroll up to load older conversations. |
| Talk to Marina | Click the otter on the home screen or at the top left. Configure a voice service for calls, or link WeChat under **Settings → Bots** (设置 → 机器人). Messages from WeChat appear in the same Marina conversation on your desktop. |

## Data and licensing

WorkPai stores local data in `%USERPROFILE%\.workpai` by default. When you use a model, voice service, search provider, WeChat, or an external connector, WorkPai sends the data needed for that request to the corresponding service. Choose providers and permissions appropriate for your project. The [development guide](CONTRIBUTING.md) explains how to set up a separate test profile.

`npm ci` downloads the Claude Agent SDK and its platform runtime for WorkPai Worker. Review the [SDK terms](THIRD_PARTY_NOTICES.md#claude-agent-sdk) before running or distributing the application.

WorkPai's own code is available under the [MIT license](LICENSE). Third-party packages, models, skills, and brands have their own terms. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [brand usage guidelines](TRADEMARKS.md).

## Documentation in Simplified Chinese

[User guide](docs/guide.md) · [Architecture](docs/architecture.md) · [Development and testing](CONTRIBUTING.md) · [Roadmap](ROADMAP.md)
