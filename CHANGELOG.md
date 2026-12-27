# 更新记录

## 0.3.3 for Windows x64

- **Review changes in the session panel.** See the Git branch, net line counts and file diffs. **All changes** includes unpushed commits and uncommitted edits across the working directory. Switch to **Uncommitted changes** to narrow the view. The panel also tracks subagents and background tasks.
- **Use OpenAI Responses models.** Project conversations and temporary chats now support streaming, tool calls and follow-up messages over Responses. Tool and image support varies by model and provider.
- **Follow long conversations.** Existing chats pick up changes to the model’s context limit. Automatic compaction shows its progress and completion as a collapsible step. Streamed text appears more promptly. If a turn fails, the question, tool steps and partial reply stay visible.
- **Choose skills directly.** The Worker can select a skill without first generating search keywords. **Skills → System** now lists 12 skills, including four from the Claude Agent SDK.
- **Other fixes.** Automatically reopened drafts keep their saved permissions. Fixed false interruptions for tools with empty results and false timeouts after background commands. Read-aloud and voice calls now explain when the Bailian free speech synthesis quota runs out.

**Before your next message**, review **Skills → Installed**. Each turn sends the selected model the ID, name, source category and full description of every enabled, available personal and external skill. The Worker loads instructions and files as needed. Disable any entries you want to exclude from future catalogs.

### 简体中文

- **在会话面板查看项目变化。** 查看 Git 分支、净增删行数和逐文件差异。「全部更改」包含工作目录内未推送的提交和未提交的修改，也可以切换到「未提交更改」。面板还能查看子智能体和后台任务的进度。
- **支持 OpenAI Responses 协议。** 项目会话和临时聊天都能使用 Responses 模型进行流式对话、调用工具和继续追问。工具和图片能力取决于具体模型和提供商。
- **更容易跟进长会话。** 修改模型上下文上限后，已有会话也会更新。自动压缩的进度和完成状态随执行步骤折叠。流式文字显示更及时。任务失败时，仍能看到本轮提问、工具步骤和已生成的回复。
- **Worker 直接从目录选用技能。** 省去先生成关键词再检索的步骤。「技能 → 系统」现在列出 12 项技能，其中 4 项来自 Claude Agent SDK。
- **其他修复。** 启动时自动恢复的草稿保留已保存的权限。修复工具返回空结果时误报中断、后台命令完成后误报回复超时的问题。朗读和语音通话会明确提示百炼语音合成免费额度已用完。

**发送下一条消息前，请检查「技能 → 已安装」。** 每轮会把全部已启用且可用的个人技能和外部技能的 ID、名称、来源类别及完整简介发送给所选模型。正文和资料按需读取。停用后，该项将从后续目录中移除。

## 0.3.2 for Windows x64

- **Get the result while you work in another app.** When a project conversation or temporary chat finishes successfully in the background, Windows shows the title and up to two lines of the final reply. Click the notification to return to that conversation. The taskbar badge counts conversations with unseen results.
- **Use skills you already have.** Open **Skills → Installed → External skills** to review skills in `~/.agents/skills`. Enable the ones you trust. WorkPai reads them in place and shows their names as soon as you send a message. Unlinking a skill keeps the source files.
- **Choose a default for new conversations.** Your last manual permission choice carries over to new project conversations and temporary chats, even after a restart. Existing conversations retain their own settings. With **Workspace write**, you can review a command, its working directory and the reason before allowing it to run once outside the sandbox.
- **Follow tool calls and review past work.** Fixed spurious `Interrupted: ABORTED` messages, inaccurate elapsed times and missing terminal commands. Restored chat avatars. Windows source builds now retry brief file locks and use the WorkPai icon for the taskbar and notifications.

After upgrading, check the new conversation default. It may be **Full access**. If you return to 0.3.1 or earlier, check each project’s permissions before sending tasks. Windows Notification Center may retain conversation titles and reply previews.

### 简体中文

- **切到其他应用也能看到结果。** 项目会话或临时聊天在后台成功完成时，Windows 通知显示会话标题和最终回复的前两条非空行。点击通知回到原会话，任务栏角标显示还有几个会话的结果待查看。
- **直接使用本机已有的技能。** 打开「技能 → 已安装 → 外部技能」，核对 `~/.agents/skills` 中的技能，按需启用。WorkPai 直接读取原文件，消息发出时立即显示技能原名。解除引用会保留源文件。
- **为新会话选择默认权限。** 手动选择的权限会用于所有项目的新会话和新建临时聊天，重启后仍生效。已有会话保留各自的权限。在「工作区内修改」下，可以先核对命令、工作目录和理由，再允许该命令在沙箱外执行一次。
- **更准确地查看工具调用和历史记录。** 修复工具执行期间误报 `Interrupted: ABORTED`、历史用时不准和终端命令缺失的问题，恢复会话头像。Windows 源码启动遇到短暂文件占用会重试，任务栏和通知中心也会显示海獭图标。

升级后请核对新会话的默认权限，它可能是「完全访问」。若切回 0.3.1 或更早版本，请先逐项目检查权限，再发送任务。Windows 通知中心可能保留会话标题和回复预览。

## 0.3.1 for Windows x64

- **See what the Worker already knows.** Open **Skills → System** to read all eight built-in skills. Project conversations and temporary chats load their instructions automatically. Each tool still follows the session permissions.
- **Reuse a workflow with its files.** Ask the Worker to save a weekly reporting process with a template and reference notes. You can also install several marketplace skills in one request. Check the result for each skill. Reinstalling a disabled skill keeps it disabled.
- **Get help in context.** Ask Marina or the Worker how to use a feature in this version. The assistant can look up the bundled guide. Ask the Worker about available models or request an independent review for one read-only turn.
- **Control one window with fewer prompts.** The Windows experiment remains off by default. With `WORKPAI_WORKER_WINDOW_TASKS=1` and full access, the Worker can perform routine local actions after verification. Flagged actions and screenshots still require approval.
- **Fixes and source builds.** Fixed permanent deletion of some archived conversations and corrected usage counts for cached input. The host and plugins now build from TypeScript. Run `npm ci` after updating the source. Windows installations include the compiled files.

Before switching back to an older release, back up your skills folder. Uninstall multi-file skills created in 0.3.1 using 0.3.1 or later to avoid leaving files behind.

### 简体中文

- **查看 Worker 自带的技能。** 打开「技能 → 系统」，可以逐项阅读 8 个系统技能的说明。项目会话和临时聊天自动加载全部说明，工具仍遵循会话权限。
- **把模板和工作流程一起保存。** 可以让 Worker 将周报流程、模板和参考资料保存为个人技能。也可以一次安装多个市场技能，逐项查看结果。重新安装已停用的技能会保留停用状态。
- **在会话里获得帮助。** 询问 Marina 或 Worker 如何使用某项功能，助手可以查阅随软件提供的本版指南。还可以让 Worker 根据会话可用的模型给出建议，或发起仅本轮只读的独立审查。
- **减少指定窗口操作的确认次数。** Windows 试用功能仍默认关闭。启用 `WORKPAI_WORKER_WINDOW_TASKS=1` 且选择「完全访问」后，Worker 可在核验后自动执行普通本地操作。识别到高风险动作以及截图时仍需确认。
- **修复与源码构建。** 修复部分归档会话无法永久删除的问题，补齐缓存输入的用量统计。宿主和插件改用 TypeScript 构建。源码更新后请运行 `npm ci`，Windows 安装版已包含编译好的文件。

切回旧版前请备份技能目录。请使用 0.3.1 或更高版本卸载本版创建的多文件技能，以免留下模板等文件。

## 0.3.0 for Windows x64

- **Review screenshots in the final reply.** Ask the Worker for individual screenshots or a labeled grid of up to nine images from the current turn. The capture steps keep the originals. Delivered PNG, JPEG, WebP and GIF files now have inline previews alongside their download cards.
- **Share your screen during a Marina call.** Turn on screen sharing to include a desktop screenshot with each question. Turn it off when you are done. Choose a model that accepts images.
- **Try desktop control with Marina.** Open the floating window and choose **Control desktop**. Type or speak a task, add a follow-up or correct a step. Marina uses Windows controls when available and can operate the mouse and keyboard across apps. This experimental mode can send desktop images to your model. Keep sensitive data out of view.
- **Test one app window with a project Worker.** The opt-in `WORKPAI_WORKER_WINDOW_TASKS=1` experiment checks the window identity and asks for approval before reading its controls, then again for each action and screenshot. We fixed a problem that could hide approval cards.
- **Pick a model before starting work.** If the current model is unavailable, WorkPai prompts you to choose one before sending the first message or submitting an automation. We also fixed timestamps for older Worker messages and messages sent while a task is running.
- **Build with DeepSeek Harness 0.3.0-rc.4.** Use Node.js `^24.22.3` or `>=26.13.1` and run `npm ci` after updating the source. Use a separate data folder for testing if you plan to switch back to an older version.

### 简体中文

- **在最终回复中看图验收。** 可以让 Worker 逐张展示截图，也可以把同一轮的最多九张截图拼成一张带标签的总览图。截图步骤保留原图。交付 PNG、JPEG、WebP 和 GIF 文件时，回复里会同时显示图片预览和下载卡片。
- **与 Marina 通话时按需共享屏幕。** 选择支持图片输入的模型，开启共享后，每次提问都会附上当时的桌面截图。再次点击即可停止共享。
- **试用 Marina 桌面控制。** 在浮窗选择「控制桌面」，用文字或语音交代任务，途中可以补充要求或改口。Marina 优先使用 Windows 控件，也可以跨应用操作键鼠。这项实验功能会按需向所选模型发送桌面画面，请先收起敏感信息。
- **让项目 Worker 在指定窗口中测试。** 启用 `WORKPAI_WORKER_WINDOW_TASKS=1` 后，Worker 会核对窗口身份，先申请读取控件，再逐次申请操作和截图。这项实验功能默认关闭。修复了部分审批卡片无法显示的问题。
- **开始任务前选好模型。** 首次发消息或提交自动化任务时，WorkPai 会在缺少可用模型时引导你选择。修复了 Worker 历史消息和任务执行中插话的时间显示。
- **升级到 DeepSeek Harness 0.3.0-rc.4。** 从源码启动需 Node.js `^24.22.3` 或 `>=26.13.1`。更新源码后请重新执行 `npm ci`。如需切回旧版，建议试用时使用独立数据目录。

## 0.2.2 for Windows x64

- **Ask Marina to follow up.** Choose desktop or WeChat from the menu of a running conversation. Switch channels or cancel follow-up without stopping the task. We fixed missed and duplicate reports in long conversations.
- **Get a preview while away.** Link WeChat, message Marina once, then enable **Settings → Bots → WeChat → Reminders while away**. After a desktop task finishes and its queue clears, three idle minutes can trigger a preview of up to 500 characters for an unread result. Off by default.
- **Spot stalled work sooner.** Watch for long pauses, repeated failures and unverified file or test results in the chat. WorkPai can retry a temporary network failure once when safe, before any model output or tool use.
- **Track background commands and subagents.** With full access on Windows x64, ask WorkPai to start a local server, check its port and stop it later.
- **Save earlier replies or code verbatim.** With write access, ask “Save the first version as index.html” in the same conversation.
- **Find chats by title.** New chats and project conversations get a short title from the first text message. Your edits take priority.
- **Install for your Windows account.** New installations default to `%USERPROFILE%\Programs\WorkPai`. You can choose another writable folder. Existing installations keep their location and scope.

### 简体中文

- **让 Marina 跟进正在执行的任务。** 打开项目会话或聊天菜单，选择「交给 Marina 跟进」，指定通过桌面或微信提醒。中途可以切换提醒方式或取消跟进，任务会继续执行。修复了部分长会话中汇报遗漏或重复的问题。
- **离开电脑后，用微信接收结果预览。** 绑定微信并私聊 Marina 一次，在「设置 → 机器人 → 微信」开启「无人值守提醒」。从桌面直接发起的新任务成功完成、队列清空后，若电脑持续空闲 3 分钟且结果仍未读，WorkPai 会尝试发送最多 500 个字符的回复预览。此功能默认关闭。
- **在原会话里发现任务异常。** 长时间没有进展、工具反复失败，或文件写入与测试结果需要核实时，会话里会出现提示。遇到临时网络故障，如果模型尚未输出、未调用工具且可以安全重试，WorkPai 会尝试自动接续一次。
- **跟踪后台命令和子任务。** 在会话里可以看到后台任务是否还在运行。Windows x64 上的完全访问会话还能按要求启动本地开发服务、确认端口就绪，并在用完后停止服务。
- **原样保存之前的回复或代码。** 在同一会话里说「把第一版代码保存为 index.html」，有写入权限时，WorkPai 可以直接取用原文，省去重新生成的等待。
- **自动生成会话短标题。** 新项目会话和聊天会根据第一条文字消息生成标题，手动改名优先。
- **Windows 新安装默认仅供当前用户使用。** 默认目录为 `%USERPROFILE%\Programs\WorkPai`，也可以选择其他可写目录。已有安装沿用原位置和安装范围。

## 0.2.1 for Windows x64

- **Get files from your PC in WeChat.** Ask Marina to “send me the report on my desktop.” She can find files in common folders and ask which one you meant if several match. Link WeChat and keep WorkPai running and online. Images, videos and other files can be up to 24 MiB each.
- **Follow a task through to the result.** Marina now summarizes work she delegates and reports back where you asked. We fixed cases where the final reply never reached WeChat or a project lookup interrupted memory capture. You can also open Marina from the otter on the home screen.
- **Organize your sidebar.** Switch between Favorites, Projects, Chats and Archive. Pin items per tab, search archived conversations and unarchive one to resume it. WorkPai remembers your last tab and expanded folders. You can filter archived chats and permanently delete several at once.
- **See daily usage.** The home screen shows token usage and model requests over the last 53 weeks. Hover over a day for details. Totals stay on your device when you delete a chat. Hide the heatmap in General settings.
- **Find your working files by month.** New standalone chat folders are grouped by creation year and month. Existing chats keep their original folders.
- **Install the Liquid Glass UI skill offline** from the built-in skill marketplace.

### 简体中文

- **在微信上取电脑里的文件。** 试试对 Marina 说「把桌面上的报告发给我」。她会查找常用目录，遇到多个匹配项再请你选择。绑定微信后，让电脑上的 WorkPai 保持运行并联网即可。支持图片、视频和普通文件，单个文件上限为 24 MiB。
- **交办的事，由 Marina 跟进并汇报。** Marina 会整理执行结果，回到你交办任务的桌面或微信会话里回复。修复了部分任务完成后微信收不到结果，以及查询项目后问答遗漏记忆整理的问题。点击首页海獭也能打开 Marina。
- **侧栏分为收藏、项目、聊天和归档。** 常用内容可以分栏置顶，重启后会回到上次的栏目和文件夹展开状态。归档后仍能搜索和查看，取消归档即可续聊，也可以筛选后批量永久删除。
- **首页新增用量热力图。** 查看最近 53 周的 Token 用量和模型请求次数，悬停可看每日明细。统计保存在本机，删除会话后仍会保留。可在通用设置中隐藏热力图。
- **聊天工作区按年月整理。** 新建聊天按创建年份和月份存放，旧聊天继续使用原目录。
- **技能市场新增 Liquid Glass UI 技能**，可离线安装。

## 0.2.0 for Windows x64

- **Pick up work across projects.** Ask Marina “Which tasks are waiting for me?” or describe a change you remember. She can find the conversation, show its progress and link you back to it.
- **Hand off a task from your desktop or WeChat.** Ask Marina to create a project, start a conversation or continue in an existing one. She can report the result or tell you when work needs your attention. Keep WorkPai running and online for WeChat. Approve permission requests on the desktop.
- **Start a temporary chat** with **Ctrl+Alt+N** or the **+** next to **Temporary chats**. Each chat has its own folder, permissions and memory. You can return later, pin it or ask Marina to follow up. Deleting the chat keeps its working files.
- **Find your way around faster.** Start conversations directly from a project or the temporary chat section. The sidebar now gives titles more room, first launch takes you straight to model setup, and the update prompt takes up less space.
- Fixed duplicate tasks across conversations in the same project. The project assistant can now check the shared board without changing it.

### 简体中文

- **跨项目找进度。** 问 Marina「哪些任务在等我回复？」或「上次改首页的是哪条会话？」她可以帮你找到相关会话、查看进度，点击回复里的链接就能回到原处。
- **在桌面或微信上交办工作。** 让 Marina 创建项目、开新会话，或回到原会话继续做。她会跟进交办的任务，在完成或需要你处理时发来消息。使用微信时请保持电脑上的 WorkPai 运行并联网，权限审批仍在桌面完成。
- **临时会话，随时开工。** 按 **Ctrl+Alt+N** 或点击「临时会话」右侧的加号，即可开始。每条会话都有独立的文件夹、权限和记忆，可以置顶、回来续聊，也可以交给 Marina 跟进。删除会话后，工作文件仍会保留。
- **常用操作更顺手。** 在项目或临时会话分组旁直接新建会话，侧栏为标题留出更多空间。首次启动可直达模型设置，更新提示卡片也更紧凑。
- 修复了同一项目中不同会话重复记录任务的问题。项目助手现在可以只读查询共享任务看板。

## 0.1.8 Windows release

- Marina opens long conversations at the most recent messages. Scroll up to load older turns, or ask Marina to find a past message by date or keyword and check the original wording.
- Clearing Marina’s memories keeps the chat searchable. Deleting all chat history clears archived conversations and their search index while keeping saved summaries.
- A restart prompt appears when an update is ready. Settings and About no longer show red dots. Updates also refresh the version and icon in Windows Installed apps.
- Fixed issues with interrupted first launches, newly created project conversations, voice transcripts and closing the vocabulary editor.

### 简体中文

- Marina 打开长会话时先显示近期消息，向上滚动可继续查看更早的记录。你也可以请她按日期和关键词找回旧聊天，核对当时的原话。
- 清除 Marina 记忆后，保留的聊天仍可搜索。删除所有聊天记录会同时清除旧分段和聊天搜索索引，已保存的摘要会保留。
- 更新就绪后会弹出重启提示，移除设置和关于页的红点。更新后会同步 Windows「已安装的应用」里的版本和图标。
- 修复首次启动中断后恢复、新建项目会话登记、语音转写和退出词库编辑等问题。

## 0.1.7 Windows release

- The sea otter is 10% larger on Windows desktop shortcuts, the taskbar and the system tray. Upgrading from 0.1.6 refreshes the launcher after the new version starts successfully. Existing shortcuts keep working.
- WorkPai now checks for updates every six hours while running, down from twelve.
- Project conversations and memory now share the same logic for replaying history. The Worker also uses a single registry for project tools and permission checks.

### 简体中文

- Windows 桌面快捷方式、任务栏和托盘里的海獭放大了 10%。从 0.1.6 升级时，新版成功启动后会自动更新启动器，原有快捷方式继续可用。
- 运行期间自动检查更新的间隔从 12 小时缩短到 6 小时。
- 项目会话和记忆统一了历史消息回放逻辑，Worker 集中管理项目工具注册和权限检查。

## 0.1.6 Windows release

- After the one-time installer upgrade from 0.1.5 or earlier, both application and runtime updates support Restart now. WorkPai verifies the new version before making it the default. Windows may ask for administrator approval.
- Improved long reasoning and streamed tool calls with OpenAI-compatible models. Retry and output-limit messages now give more detail.

### 简体中文

- 从 0.1.5 或更早版本升级时需完成一次安装向导。之后应用和运行组件更新都支持「立即重启」。新版通过启动检查后才切换。Windows 可能请求管理员授权。
- 改善 OpenAI 兼容模型长时间推理、工具参数分片期间的连接稳定性，补充重试和输出上限提示。

## 0.1.5 Windows release

- **Get updates ready while you work.** The installed app checks for updates automatically. On an unmetered connection it downloads and verifies them in the background. On a metered connection, start the download in Settings → About.
- **Restart when you're ready.** When the runtime is compatible, WorkPai unpacks just the application update ahead of time. Click Restart now next to Settings to return to your window and conversation. If the new version fails its startup check, WorkPai reopens the previous version.
- **Finish your work first.** Updates wait for running tasks, queued messages and voice calls. Dismiss the prompt and use the red dot next to Settings to reopen it.
- Upgrading from 0.1.4 or earlier uses the full installer. Smaller updates start with compatible releases after 0.1.5.

- **工作时在后台准备更新。** 安装版会自动检查更新，并在非计费网络下后台下载和校验。使用按流量计费的网络时，可在「设置 → 关于」手动下载。
- **准备好之后，一键重启。** 运行组件兼容时，WorkPai 只下载应用更新包并提前解压。点击设置旁的「立即重启」，就能回到原来的窗口和会话。新版启动检查失败时，自动重新打开旧版。
- **等手上的工作结束再更新。** 有任务运行、消息排队或正在通话时，更新会等待。关闭提示后，点击设置旁的红点可以再次打开。
- 从 0.1.4 或更早版本升级仍需完整安装器。安装 0.1.5 后，后续运行组件兼容的版本即可使用轻量更新。

## 0.1.4 Windows release

- Fixed a delay of several seconds before Continue became available after stopping a project chat on Windows.
- 修复 Windows 上停止项目会话后需等待数秒才能继续的问题。

- Click Continue to resume an interrupted project task without adding a chat message, even after restarting WorkPai. If you switch models before clicking Continue, the new model receives the original request and recent progress. Project chats now identify HTTP 402 quota errors and preserve stopped and failed turns in history.
- 项目会话中断后，点击输入框右侧的 ▶ 即可直接恢复执行，聊天中不会额外出现「继续」气泡。重启后也能接着做。切换模型后点击继续，新模型会收到原始要求和近期进度。明确返回 HTTP 402 时会提示额度问题，历史气泡也会保留停止和失败状态。

- Fixed text steering in project chats. Send a follow-up directly or select a queued message to guide the next step of a running task. Later tool calls and the reply appear in a new bubble below your message. Completed replies collapse their steps by default. Hover over the reply and click the elapsed time to review them.
- 修复项目会话插话失败的问题。任务执行中可直接补充文字，也可选择一条排队消息插话，模型会在下一步收到补充。后续思考、工具调用和回复会在插话下方的新气泡中显示，完成后默认收起过程，悬停并点击用时可回看这段步骤。

- Knowledge bases created in a project chat are now shared with that project across chats and restarts. Removing the project revokes its access and keeps the notes.
- 修复项目会话新建知识库后下一轮无法读取的问题。新库自动授权给创建项目，移除项目时自动解除授权并保留笔记。

- Fixed conversation messages showing zero tokens in project chats. Context estimates now use the latest reported model input as their total.
- 修复项目会话中对话消息误显示为零的问题。上下文总量优先采用模型最近一次回报的输入量，三项估算按实际请求内容分摊。

- WorkPai remembers the last permission you chose for each project. Existing and new chats in the same project share it across restarts.
- 每个项目自动记住上次选择的权限。同一项目的新旧会话共享该选择，重启后自动恢复。

## 0.1.3 Windows release

- Show progress before extraction and keep temporary rollback files on the same drive when possible during per-user upgrades.

- New installations use 64-bit Program Files for all users by default. Upgrades keep the existing installation scope and location.
- Check the signed website manifest first and recover from release API rate limits and temporary download timeouts.

### 简体中文

- 覆盖升级时显示解压前的各个步骤和已用时间，当前用户安装时尽可能在旧版所在盘暂存回滚文件。
- 首次安装默认面向所有用户，使用 64 位程序目录（通常为 `C:\Program Files\WorkPai`）。升级沿用原安装范围和位置。
- 优先检查官网签名清单，改进发行平台限流和网络超时后的重试与回退。

## 0.1.2 Windows release

- Refresh the WorkPai icon with a centered sea otter holding a scallop. The new artwork appears in the installer, shortcuts, welcome screen, sidebar and chats.
- Improve small icon legibility on the Windows taskbar and in the system tray with transparent variants for light and dark system themes.

## 0.1.1 Windows release

- Fix an intermittent local Worker gateway failure when Windows assigns a port blocked by Fetch.
- Improve project memory, live task tracking, English localization and browser permission handling.
- Automatically connect newly added custom MCP connectors and restore their connection after restart.
- Improve model prompt ordering for cache reuse and record provider-reported cache creation usage.
- Open conversation web links in the built-in browser by default for new users.
- Show a round update badge on Settings and About after a new version is found.

### 简体中文

- 修复 Windows 临时分配到 Fetch 禁用端口时，本地 Worker 网关偶发连接失败的问题。
- 优化项目记忆、实时任务跟踪、英文界面和浏览器权限处理。
- 新增的自定义 MCP 连接器会自动连接，重启应用后也会自动恢复连接。
- 优化模型上下文排序以复用缓存，并补齐服务商返回的缓存创建 Token 统计。
- 新用户点击会话网页链接时默认使用内置浏览器。
- 发现新版后，设置齿轮和「关于」页会同步显示圆形红点。

## 0.1.0 源码预览

- 桌面端采用 WorkPai 名称和海獭图标，反馈入口、Windows 安装包与更新清单使用新名称。
- 根 npm 包名为 `workpai`，语音工作区为 `voice`。桌面数据默认写入 `~/.workpai`，旧测试版用户需重新配置。
- 增加「关于」页面、版本检查、托盘偏好及安装版的登录启动和更新选项。
- Windows x64 支持构建完整离线安装包。裁剪调试符号、类型声明和无关平台组件，保留简繁中文与美英英语资源。
- 新版安装向导在选择父目录后自动补齐 WorkPai，显示单向总进度和已用时间。程序、桌面和开始菜单快捷方式使用海獭图标。
- 带更新公钥的安装版可自动下载，支持断点续传和备用源切换，校验签名和文件后由用户确认安装。
- 修复两站均无发行版时检查更新报错，以及 Windows 已登记开机启动后开关仍提示失败的问题。
- 支持在 Windows 项目工作区中使用 WorkPai Worker、计划模式和文件交付。
- 首次启动时提示如何核实 AI 回复，并提供模型设置入口说明。
- 提供项目助手、任务表、会话记忆、本地技能、MCP 连接器与知识库。
- 支持 Marina 个人会话、实时语音和微信接入。

参见[快速开始](README_zh-CN.md)和[未来计划](ROADMAP.md)。
