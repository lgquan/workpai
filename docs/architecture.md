# WorkPai 桌面架构

## 宿主构建

宿主逐步迁入 [TypeScript 源码目录](../src/official/typed/)。已迁移模块的业务实现维护在严格 TypeScript 中，稳定的 `.mjs` 和 `.cjs` 入口继续保留。例如 [Worker 用量](../src/official/worker/usage.mjs)是 [usage.ts](../src/official/typed/worker/usage.ts) 的兼容导出。仍在迁移边界上的旧实现由对应适配器加载，完成调用方迁移和回归后再移除。构建先在临时目录编译，成功后整体替换 `generated/`。开发与 Windows 打包使用同一份可执行 JS。语音插件继续独立编译。

仓库包含八个严格 TypeScript 的 `typed -> generated` 工程映射。`npm run test:list` 输出这些映射，`npm run typecheck` 还检查官方 UI、备用桌面入口、语音工作区和 `test/types/` 类型契约，`npm run build` 生成运行时模块。`npm test` 会先核对生成物，再只把 `.test.mjs` 和 `.test.js` 传给 Node 测试运行器，静态类型用例不会重复统计。

后续新增功能和业务模块默认使用严格 TypeScript，并维护在对应工程的源码目录。宿主和多数插件使用 `typed/`，语音插件沿用 `plugins/voice/src/`。运行时 JavaScript 由构建生成。启动器、构建与发布脚本、稳定兼容入口、外部动态适配器和明确登记的回退实现可以继续使用 JavaScript，新增这类文件时应在代码评审或架构说明中记录原因。测试可以按运行边界使用 `.mjs` 或 `.js`，类型契约放在 `test/types/`。`generated/` 只保存构建输出，不作为源码编辑。

## WorkPai 使用助手

项目会话、临时聊天和 Marina 共用[本地指南查询](../src/official/typed/worker/workpai-help.ts)。Worker 在普通和计划模式中注册只读工具。Marina 通过[兼容入口](../src/official/worker/workpai-help.mjs)接入同一查询，无需建立项目会话或委托 Worker。工具只接受问题文字或主题编号，不读取用户目录或设置。

[构建脚本](../scripts/build-workpai-help.mjs)从[使用指南](guide.md)提取带主题编号的章节，编译宿主时写入临时输出目录。它与其他构建脚本一样直接由 Node.js 执行。手册索引跟随应用代码更新，启动回退时使用对应版本的索引。构建或打包检查发现内容错误时停止。运行中若手册缺失或版本不一致，查询报告资料不可用，普通对话仍可继续。

## 一次项目请求

1. Electron 提供窗口与本地静态资源。独立 Node.js 进程运行 Harness 工作区和设置服务。桌面入口见 [main.mjs](../src/main.mjs)。
2. 项目会话的用户输入进入 Worker 队列。Claude Agent SDK 管理项目对话正文、上下文续接和工具执行。稳定的 [Claude 执行入口](../src/official/worker/claude.mjs)负责装配严格 TypeScript 实现和仍需保留的运行时适配器。
3. 宿主根据会话权限和本轮执行上限接入文件补丁和受限终端。稳定的 JS 适配器调用严格类型化的 Worker 模块和 [DSH 工作区工具](../src/official/worker/dsh-workspace-tools.mjs)。运行状态、轨迹、审批和交付结果通过[桌面 UI 插件](../plugins/ui/)展示。
4. 开启项目记录时，Worker 可将进度、方案和证据写入[项目任务表](../plugins/project-tasks/)。同一工作区的会话共用任务表，项目助手在本工作区内查阅原文和任务。

项目会话的[会话面板](../plugins/ui/typed/session-panel.ts)分别使用两个会话标识。登记会话由[宿主路由](../src/official/typed/project-changes-route.ts)核对项目和工作树绑定，提供只读 Git 摘要、文件清单与单文件差异。三个查询共用同一比较范围和版本校验。「全部更改」默认从当前提交与本机远程跟踪分支的共同祖先算起。没有可用基准或选择「未提交更改」时从当前提交算起。单轮文件卡片和工作树审阅保留各自的基线。当前 Claude 视图通过 [Worker 活动投影](../src/official/typed/worker/panel-activities.ts)更新子智能体和后台任务。查看面板无需发起模型请求。
5. [宿主](../src/official/typed/worker-completion.ts)将桌面提交与成功回执配对，按运行编号读取本轮最终回复，向 Electron 发送会话编号、可选的标题和两行预览。[主进程](../src/official/typed/desktop-completion.ts)在应用处于后台时更新 Windows 任务栏角标并尝试发出系统通知。[主窗口](../plugins/ui/typed/client.ts)只回传正在显示的会话编号和被归档、移除的编号。主进程结合窗口焦点维护本次运行的待查看集合。详见[完成提醒](guide.md#跟进正在执行的任务)。

## 外部技能

每次进入「已安装」，[发现模块](../src/official/typed/worker/external-skills.ts)都会以只读方式扫描 `~/.agents/skills`，支持其中的本地目录联接和符号链接，按实际目录去重。[技能服务](../src/official/typed/worker/service-external-skills.ts)忽略旧配置中的额外目录及其授权。新发现和恢复引用的技能默认停用。启用时记录逻辑入口、实际目录及 `SKILL.md` 和可选文件 `agents/openai.yaml` 的内容摘要。

Worker 按需回读已启用的入口，复核实际目录和内容摘要。使用时仅装入本轮临时插件，个人技能库不保存副本。用户在[技能页](guide.md#技能)管理启用状态和引用。技能发现、启用和挂载均不预检 CLI 或 MCP 服务。工具调用遵循当前会话权限。

Windows 下，宿主在启动 Worker SDK 进程或工作区命令时读取[搜索路径](../src/official/typed/worker/worker-search-path.ts)。模块保留启动时继承的目录顺序，追加最新系统和用户 `PATH` 中的本机绝对目录，读取失败时沿用原路径。全局环境变量和已运行的程序保持不变。

## 任务跟进与恢复

[Worker 服务](../src/official/worker/service.mjs)按执行编号跟踪本轮进度和[后台任务](../src/official/worker/claude-background.mjs)，把停滞和核验提示留在原会话。临时故障发生后，确认原执行已结束、尚无输出和工具调用且权限仍有效时，才可自动接续一次。[宿主健康检查](../src/official/host-health.mjs)在确认进程意外退出后尝试恢复连接。

用户指定的跟进通过 [Marina](../src/official/marina-relay.mjs) 汇报。用户开启[无人值守提醒](../src/official/unattended.mjs)后，[桌面空闲检测](../src/official/desktop-idle.mjs)结合操作、锁屏和媒体状态判断是否发送未读结果预览。手动跟进优先。发送前复核原执行、会话归属和微信绑定。

## Windows 应用更新

离线版根目录的 WorkPai.exe 读取 current，启动 r/<运行版本> 下的 Electron。应用代码位于该目录内的 resources/app/v/<应用版本>。[桌面更新](../src/official/desktop-settings.mjs)验证签名并按运行指纹选择轻量包或完整包。完整包在可写目录预展开，受保护目录在授权后完成写入。[独立更新器](../scripts/installer/update/)复验内容，以原用户身份试启。主界面就绪后原子提交应用版本或运行版本。启动失败则重开旧版。0.1.7 起，完整运行包内含与安装器相同的启动器。提交后由新版本在安装锁内检查当前目录和启动器摘要，原子替换根目录入口并通知 Windows 刷新图标。文件持续占用时保留旧入口，下次更新重试。新旧版本共用用户资料，数据迁移需兼容回退。

## 长期上下文

[记忆插件](../plugins/memory/)处理会话摘要和来源。项目助手服务于单个项目。[Marina](../plugins/global-router/)拥有独立会话，可以检索项目画像、任务、共享摘要和决定，并按需回查在册项目的对话片段。宿主校验来源和工作区归属后生成会话链接。长会话在空闲时切换原生日志分段，按需从本地 SQLite 读取旧消息。记忆引用沿用原会话和事件序号，聊天搜索按需创建全文索引。工作区中的直接开发保留在原项目会话。

[语音插件](../plugins/voice/)负责实时通话。微信消息经[桌面微信适配](../src/official/wechat.mjs)进入 Marina。桌面数据目录由[数据目录模块](../src/official/data-directory.mjs)确定。

## Windows 窗口与验收

**Marina 通话与桌面控制**　普通通话开启共享后，按提问附上桌面截图。用户切换到「控制桌面」时，通话共享停止。[语音宿主](../src/official/voice-host.mjs)在启动和重连时核对 Marina 会话及当前模型的图片输入能力。[控制器](../src/official/marina-control.mjs)根据文字指令或增量转写管理[任务队列](../src/official/marina-queue.mjs)，结合前台控件和按需采集的画面选择下一步。[桌面执行器](../src/official/marina-desktop.mjs)复核现场，优先使用可用的 Windows UI Automation 控件，也可执行键鼠输入。用户可暂停、改口或停止。

**Worker 单窗口操作**　[Worker 服务](../src/official/worker/service.mjs)默认在完全访问的执行轮提供 `check_test_window`。打开[指定窗口试用开关](guide.md#指定窗口操作试用)后，常规项目执行轮改用 `operate_window`。[权限策略](../src/official/typed/worker/computer-use-policy.ts)在只读时禁止点击、选择和填写，工作区内修改时逐次确认，完全访问时允许经过核验的普通本地动作自动执行。识别到高风险动作仍需确认，登录验证交给用户。[会话管理](../src/official/worker/window-check.mjs)绑定本轮目标、授权和截图资格。[窗口执行器](../src/official/window-session.mjs)启动隔离的 DSH `cua-mcp` 进程，通过 UI Automation 读取控件、触发、选择、填写和滚动。派发前核对身份和控件状态，用户接管或撤销授权后断开连接。

**回复配图**　[截图选择器](../plugins/playwright-check/screenshots.mjs)只接受本轮工具返回的截图编号，按所选顺序引用原图或生成拼图。撤销窗口授权会移除待交付的窗口截图和包含它们的拼图。[历史投影](../src/official/worker/native-history.mjs)把成功交付的图片作为原生附件呈现在回复中。

## 界面约定

工作区使用纯色，菜单和弹窗采用轻量毛玻璃。常驻控件悬停时保持位置稳定。改动时复用[共享样式](../plugins/ui/surfaces.css)，同时检查浅色、深色、窄窗口、键盘焦点和减少动态效果。
