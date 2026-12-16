# WorkPai

[English](README.md) · [使用指南](docs/guide.md) · [架构](docs/architecture.md) · [开发与测试](CONTRIBUTING.md) · [路线图](ROADMAP.md)

WorkPai 是一款本地优先的 Windows 桌面 AI 工作空间。你可以与 WorkPai Worker 一起编写和审查代码，在项目助手里找回其他会话中的决定，也可以用语音或微信与个人助理「Marina」交流。

**源码 v0.2.1** · [下载最新 Windows 正式版](https://github.com/lgquan/workpai/releases/latest) · Windows x64 · 源码运行需 Node.js 24.9.0 及以上 · 需自备 API 密钥

## 从一次真实的修改开始

1. 打开一个有代码的文件夹，新建项目会话。输入 `/plan`，请 Worker 「检查首页在窄窗口下的布局，先列修改方案和验收条件」。
2. 在侧栏审阅方案。选择「要求修改」补充细节，或选择「同意执行」开始实施。在设置中开启「显示轨迹」后，可用「轨迹」查看调用过程，打开文件交付卡检查结果。
3. 开启「项目记录」后，Worker 可以把进展和待验收项写到同项目共用的任务表。换一条会话，打开「项目助手」问「上次首页的验收标准是什么？请引用原话」。

## 从源码启动

在仓库根目录打开 PowerShell，使用 npm 安装锁定的依赖并启动桌面应用。

```powershell
npm ci
npm run dev
```

在「设置 → 关于」查看 WorkPai 版本和检查更新。两站版本相同时，Windows 首选语言为简体中文时优先使用 GitCode，其他语言优先使用 GitHub。在「通用设置」选择关闭窗口后是否继续在托盘运行。Windows 安装版还支持登录时自动启动。

### 连接模型

首次启动时，点击「配置模型」进入空白的提供商列表。选择「稍后设置」后，可从「设置 → 模型」进入。使用 Claude Code 或 Anthropic API 前，请查阅 [Anthropic 支持地区](https://www.anthropic.com/legal/supported-regions)。以 Anthropic 官方 API 为例，进入「设置 → 模型 → 添加模型提供商」，选择「自定义模型 API」。

| 字段 | 示例 |
| --- | --- |
| Provider ID | `anthropic-direct` |
| 显示名称 | Anthropic |
| API 地址 | `https://api.anthropic.com` |
| API 协议 | Anthropic Messages |
| API 密钥 | 自己的 Anthropic API 密钥 |
| 模型 ID | 填写账户中支持工具调用的模型的完整 ID |

点击「创建提供商」，然后在项目会话中选择该模型。API 用量由服务商向你计费。AI 回复可能有误、不完整或过时，请独立核实重要事实后再采信。

## 工作方式

| 场景 | 在哪里操作 |
| --- | --- |
| 整理侧栏 | 右键项目或会话可添加到「收藏」。「收藏」「项目」「聊天」各自独立置顶。 |
| 管理归档 | 在「归档」中搜索、筛选或查看会话。取消归档即可续聊，也可以选中多条会话永久删除。 |
| 查看每日用量 | 首页展示近 53 周的用量，悬停可查看当天的 Token 用量和模型请求次数。在通用设置中可以隐藏热力图。 |
| 微信取文件 | 保持 WorkPai 运行并联网，让 Marina 把电脑上的文件发到已绑定的微信，单个文件上限为 24 MiB。 |
| 开始临时会话 | 按 **Ctrl+Alt+N** 或切到「聊天」后点击侧栏右上角的新建按钮。每条会话都有独立的工作目录、权限和记忆。新目录按创建年月存放在 `%USERPROFILE%\WorkPai\Chats\年\月\` 下。 |
| 直接开发 | 按会话选择模型，按项目设置文件权限，让 WorkPai Worker 提出方案、实施修改并运行测试 |
| 跨会话找回决定 | 「记忆」可查当前会话或整个项目。项目助手能查本项目会话原文和任务 |
| 复盘交付进度 | 在「任务」中检查进展、下一步和证据。用户和 Worker 可共同维护 |
| 使用外部能力 | 从「＋」选择技能、MCP 连接器或已授权知识库。技能市场提供随源码附带的资源 |
| 交办工作 | 在桌面或绑定的微信里让 Marina 在项目会话或临时会话中接手任务并汇报结果。可以指定已配置的模型，权限变更对整个项目生效。 |
| 找回旧聊天 | 可以请 Marina 按关键词和日期回查过去的聊天、核对记忆原话，也可向上滚动查看早期消息。 |
| 语音和微信 | 设置语音服务后可通话。点击首页或左上角的海獭打开 Marina，在「设置 → 机器人」绑定微信，手机消息进入同一条 Marina 会话 |

## 数据与许可

应用默认将数据保存在 `%USERPROFILE%\.workpai`。使用模型、语音、搜索、微信或外部连接器时，对应请求会发送给相应服务。请根据项目数据选择提供商和权限。测试用独立目录的设置方法见[开发指南](CONTRIBUTING.md)。

`npm ci` 会为 WorkPai Worker 下载 Claude Agent SDK 和对应平台的运行组件。运行或分发应用前，请查阅 [SDK 适用条款](THIRD_PARTY_NOTICES.md#claude-agent-sdk)。

WorkPai 自有代码采用 [MIT](LICENSE)。第三方包、模型、技能及品牌各有适用条款。参见[第三方软件声明](THIRD_PARTY_NOTICES.md)和[品牌使用说明](TRADEMARKS.md)。
