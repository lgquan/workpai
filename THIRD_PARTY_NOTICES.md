# 第三方软件声明

WorkPai 的自有代码使用 [MIT 许可证](./LICENSE)。以下组件按各自的许可证或使用条款提供。

## DeepSeek Harness

WorkPai 使用 DeepSeek Harness `0.3.0-rc.4` 的 npm 发布包，包括运行时、SDK 与官方客户端。桌面端加载官方客户端的构建资源，并对部分模块进行适配。感谢 DeepSeek Harness 团队和开源社区。下方为已安装发布包随附的许可原文。 [上游仓库](https://github.com/deepseek-ai/deepseek-harness) · [上游第三方声明](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/THIRD_PARTY_NOTICES.md)

WorkPai 的右侧栏浏览器复用官方客户端，桌面网页隔离及页面挂载参考上游 MIT 实现。 [上游桌面浏览器宿主](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/apps/desktop/src/browser-guests.ts)

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## LobsterAI

微信接入参考 LobsterAI 的 iLink 实现，微信设置图标来自该项目，依据 MIT 许可随应用分发。[上游微信驱动](https://github.com/netease-youdao/LobsterAI/blob/129c2f0e83e9bdc46fb06c1f61e492a113a9c9d8/dsh-bundles/lobsterai-channels/plugins/drivers/weixin.mjs) · [上游图标](https://github.com/netease-youdao/LobsterAI/blob/129c2f0e83e9bdc46fb06c1f61e492a113a9c9d8/public/weixin.png)

```text
MIT License

Copyright (c) 2026 NetEase Youdao

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Claude Agent SDK

WorkPai Worker 通过 npm 引入 `@anthropic-ai/claude-agent-sdk` 及对应平台的运行组件。源码仓库提供依赖清单、锁文件和 WorkPai 的适配代码。安装时由 npm 获取 SDK 和运行文件。发布包的声明为「© Anthropic PBC. All rights reserved.」，其使用受 Anthropic 条款约束。 [Claude Code 法律与合规说明](https://code.claude.com/docs/en/legal-and-compliance)

使用者应核对所选模型、网关及认证方式适用的服务条款。使用 Anthropic API 时，请使用自己的 API 密钥。将运行组件集成到产品或服务中时，还需核对运行文件、认证方式、计费、地区及品牌使用条件。 [SDK 说明](https://code.claude.com/docs/en/agent-sdk/overview) · [商业条款](https://www.anthropic.com/legal/commercial-terms) · [支持地区](https://www.anthropic.com/legal/supported-regions)

## Sharp 与 libvips

Windows x64 安装包使用 sharp 0.35.5（Copyright 2013 Lovell Fuller and others，Apache-2.0）。`resources/app/node_modules/@img/sharp-win32-x64/` 下的 `README.md`、`LICENSE` 和 `versions.json` 列出许可证和版本。`lib/` 中的 libvips 8.18.7（© libvips contributors）以及其中的 FriBidi、GLib、libexif、libheif、librsvg、Pango 和 proxy-libintl 按 LGPLv3 使用。安装目录 `resources/app/scripts/installer/licenses/` 提供 [GNU GPL v3](./scripts/installer/licenses/GPL-3.0-LICENSE.txt) 和 [GNU LGPL v3](./scripts/installer/licenses/LGPL-3.0-LICENSE.txt) 全文。可替换接口兼容的库，并可为调试这些修改进行逆向工程。

源代码与构建材料见 [sharp 0.35.5](https://github.com/lovell/sharp/tree/v0.35.5)、[sharp-libvips 1.3.4 打包脚本](https://github.com/lovell/sharp-libvips/blob/v1.3.4/build/win.sh)、[libvips 8.18.7](https://github.com/libvips/libvips/tree/v8.18.7)、[Windows 构建脚本、依赖版本和补丁](https://github.com/libvips/build-win64-mxe/tree/v8.18.7)及 [MXE 源码下载与校验规则](https://github.com/kleisauke/mxe/tree/c36160b231e66e1cbe032ed54aef7617e8b259da/src)。Windows 构建使用 `vips-web` 和 `x86_64-w64-mingw32.static`。各依赖的源码位置和校验值见该版本的 `build/` 和 MXE 的 `src/` 下对应的 `.mk` 文件。

## Silero VAD

语音模块随源码保存 Silero VAD 模型、来源及原始 MIT 许可。 [来源](./plugins/voice/assets/silero-vad-SOURCE.md) · [原始许可证](./plugins/voice/assets/silero-vad-LICENSE.txt)

## Liquid Glass UI 与 UI SDK

侧栏使用 Liquid Glass UI 的 GlassTabs 和 GlassLens 源码。分段控件由 UI SDK 的 @ui-sdk/core 与 @ui-sdk/react 0.1.0-beta.13 提供，采用 Apache-2.0 许可。 [Liquid Glass UI](https://github.com/bilalgursen/liquid-glass) · [UI SDK](https://github.com/vercel-labs/ui) · [Apache-2.0 许可原文](./plugins/brand/UI-SDK-LICENSE.txt)

```text
MIT License

Copyright (c) 2026 Bilal Abdullah Gürşen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## CodeMirror 6

知识库的 Markdown 编辑使用 CodeMirror 6 与 Lezer。构建脚本将编辑器分块所包含各 npm 包的许可原文写入分块文件，随应用一同分发。 [CodeMirror](https://codemirror.net/) · [Lezer](https://lezer.codemirror.net/) · [许可声明构建](./scripts/build-knowledge-editor.mjs)

## jsdiff

会话面板用 `diff` 9.0.0 计算文件差异。该组件采用 BSD 3-Clause 许可证，版权归 Kevin Decker 所有。安装包在 `resources/app/node_modules/diff/LICENSE` 保留完整版权声明、许可条件和免责声明。

## 安装包分发

技能市场随应用分发 Liquid Glass UI 的 `SKILL.md`、组件手册和布局指南。`skill-market/liquid-glass.zip` 与安装副本均保留上述作者的 MIT 许可证。 [上游技能目录](https://github.com/bilalgursen/liquid-glass/tree/eb79ea775ff7f099145a2731c4468dc756337fbf/skills/liquid-glass) · [原始许可证](https://github.com/bilalgursen/liquid-glass/blob/eb79ea775ff7f099145a2731c4468dc756337fbf/LICENSE)

技能市场随应用分发 Matt Pocock 技能集固定版本的原始归档，归档和安装副本均保留 MIT 许可证。 [上游仓库](https://github.com/mattpocock/skills/tree/fe3b143d813e0d9f0b22531e4e4c5f239745d643) · [原始许可证](./src/official/worker/matt-pocock-LICENSE.txt)

技能市场随应用分发 AnySearch 3.1.1 的原始归档，归档和安装副本均保留 Apache License 2.0 的 `LICENSE` 和 `NOTICE`。 [上游仓库](https://github.com/anysearch-ai/anysearch-skill/tree/15b7ea5039983c9dee328be8c7c609f3eb86058e)

后台网页验收使用 `playwright-core`，按 Apache License 2.0 分发。安装包通过生产依赖保留其 `LICENSE`、`NOTICE` 和 `ThirdPartyNotices.txt`。验收运行电脑上已安装的 Microsoft Edge。 [Playwright 源码和许可证](https://github.com/microsoft/playwright)


制作安装包时，按实际随包组件及版本核对各自的许可、版权和第三方声明，并将应保留的文本随包交付。若安装包直接包含 Claude Agent SDK 或其运行文件，需核对 Anthropic 条款中适用的再分发授权。
