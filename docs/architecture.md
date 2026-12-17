# WorkPai 桌面架构

## 一次项目请求

1. Electron 提供窗口与本地静态资源。独立 Node.js 进程运行 Harness 工作区和设置服务。桌面入口见 [main.mjs](../src/main.mjs)。
2. 项目会话的用户输入进入 Worker 队列。Claude Agent SDK 管理项目对话正文、上下文续接和工具执行。模型协议适配及工具注册见 [Claude 执行入口](../src/official/worker/claude.mjs)。
3. 宿主根据项目权限和本轮执行上限接入文件补丁和受限终端。对应工具在 [DSH 工作区工具](../src/official/worker/dsh-workspace-tools.mjs) 中实现。运行状态、轨迹、审批和交付结果通过[桌面 UI 插件](../plugins/ui/)展示。
4. 开启项目记录时，Worker 可将进度、方案和证据写入[项目任务表](../plugins/project-tasks/)。同一工作区的会话共用任务表，项目助手在本工作区内查阅原文和任务。

## 任务跟进与恢复

[Worker 服务](../src/official/worker/service.mjs)按执行编号跟踪本轮进度和[后台任务](../src/official/worker/claude-background.mjs)，把停滞和核验提示留在原会话。临时故障发生后，确认原执行已结束、尚无输出和工具调用且权限仍有效时，才可自动接续一次。[宿主健康检查](../src/official/host-health.mjs)在确认进程意外退出后尝试恢复连接。

用户指定的跟进通过 [Marina](../src/official/marina-relay.mjs) 汇报。用户开启[无人值守提醒](../src/official/unattended.mjs)后，[桌面空闲检测](../src/official/desktop-idle.mjs)结合操作、锁屏和媒体状态判断是否发送未读结果预览。手动跟进优先。发送前复核原执行、会话归属和微信绑定。

## Windows 应用更新

离线版根目录的 WorkPai.exe 读取 current，启动 r/<运行版本> 下的 Electron。应用代码位于该目录内的 resources/app/v/<应用版本>。[桌面更新](../src/official/desktop-settings.mjs)验证签名并按运行指纹选择轻量包或完整包。完整包在可写目录预展开，受保护目录在授权后完成写入。[独立更新器](../scripts/installer/update/)复验内容，以原用户身份试启。主界面就绪后原子提交应用版本或运行版本。启动失败则重开旧版。0.1.7 起，完整运行包内含与安装器相同的启动器。提交后由新版本在安装锁内检查当前目录和启动器摘要，原子替换根目录入口并通知 Windows 刷新图标。文件持续占用时保留旧入口，下次更新重试。新旧版本共用用户资料，数据迁移需兼容回退。

## 长期上下文

[记忆插件](../plugins/memory/)处理会话摘要和来源。项目助手服务于单个项目。[Marina](../plugins/global-router/)拥有独立会话，可以检索项目画像、任务、共享摘要和决定，并按需回查在册项目的对话片段。宿主校验来源和工作区归属后生成会话链接。长会话在空闲时切换原生日志分段，按需从本地 SQLite 读取旧消息。记忆引用沿用原会话和事件序号，聊天搜索按需创建全文索引。工作区中的直接开发保留在原项目会话。

[语音插件](../plugins/voice/)负责实时通话。微信消息经[桌面微信适配](../src/official/wechat.mjs)进入 Marina。桌面数据目录由[数据目录模块](../src/official/data-directory.mjs)确定。

## 界面约定

工作区使用纯色，菜单和弹窗采用轻量毛玻璃。常驻控件悬停时保持位置稳定。改动时复用[共享样式](../plugins/ui/surfaces.css)，同时检查浅色、深色、窄窗口、键盘焦点和减少动态效果。
