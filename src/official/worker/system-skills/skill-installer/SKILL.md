---
name: skill-installer
description: 查询离线市场，安装一项或多项技能，也可从本地文件、目录和公开链接导入。
---

1. 查市场用 `manage_skills` 的 `list`，设置 `scope=market`，可传 `query` 筛选。普通查询不安装。用户要安装但目标不明时，用 AskUserQuestion 问“要安装哪些市场技能？”，选项 label 填准确 ID，用途写在 description 中。
2. 仅安装用户点名的技能。`install` 用 `scope=market` 加 `id` 或批量 `ids`。外部导入只传 `source`（本地 Markdown、ZIP、含 SKILL.md 的目录、公开 HTTPS 链接或仓库子目录）。不自动下载替代项、执行脚本或安装依赖。
3. 按回执逐项报告结果。冲突保留原件，停用项不自动开启。中断后先查现状，只按新指令重试未完成项。
