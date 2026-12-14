# 更新记录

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
