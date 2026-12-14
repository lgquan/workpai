# WorkPai 桌面架构

## 一次项目请求

1. Electron 提供窗口与本地静态资源。独立 Node.js 进程运行 Harness 工作区和设置服务。桌面入口见 [main.mjs](../src/main.mjs)。
2. 项目会话的用户输入进入 Worker 队列。Claude Agent SDK 管理项目对话正文、上下文续接和工具执行。模型协议适配及工具注册见 [Claude 执行入口](../src/official/worker/claude.mjs)。
3. 宿主根据项目权限和本轮执行上限接入文件补丁和受限终端。对应工具在 [DSH 工作区工具](../src/official/worker/dsh-workspace-tools.mjs) 中实现。运行状态、轨迹、审批和交付结果通过[桌面 UI 插件](../plugins/ui/)展示。
4. 开启项目记录时，Worker 可将进度、方案和证据写入[项目任务表](../plugins/project-tasks/)。同一工作区的会话共用任务表，项目助手在本工作区内查阅原文和任务。

## Windows 应用更新

离线版把 Electron、独立 Node.js 和依赖保留在安装目录，应用文件按版本放在 `resources/app/v/` 目录。[桌面更新](../src/official/desktop-settings.mjs)核对两类签名和运行环境指纹，匹配时提前下载并解压应用包。用户点击重启后，[独立更新器](../scripts/installer/update/)复验内容、写入独立版本并试启动。桌面界面就绪才原子提交版本。启动失败则重开旧版。新旧版本共用同一份用户资料，数据迁移需兼容回退。运行环境发生变化时使用完整安装器。

## 长期上下文

[记忆插件](../plugins/memory/)处理会话摘要和来源。项目助手服务于单个项目。[Marina](../plugins/global-router/)拥有独立会话，可以检索已保存的共享项目记忆。工作区中的直接开发保留在原项目会话。

[语音插件](../plugins/voice/)负责实时通话。微信消息经[桌面微信适配](../src/official/wechat.mjs)进入 Marina。桌面数据目录由[数据目录模块](../src/official/data-directory.mjs)确定。

## 界面约定

工作区使用纯色，菜单和弹窗采用轻量毛玻璃。常驻控件悬停时保持位置稳定。改动时复用[共享样式](../plugins/ui/surfaces.css)，同时检查浅色、深色、窄窗口、键盘焦点和减少动态效果。
