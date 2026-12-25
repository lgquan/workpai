# 开发与贡献

从 [README](README_zh-CN.md) 启动项目。阅读[架构说明](docs/architecture.md)后，在独立分支完成一项可复现的改动。提交时描述受影响的功能、复现步骤和验证结果。界面改动可附明暗主题截图，使用示例项目和虚构数据。

## 隔离测试数据

在仓库根目录打开新的 PowerShell 窗口，设置本次进程使用的数据位置。实际数据写入该目录下的 official-desktop 子目录。关闭应用时从托盘退出。

    $env:WORKPAI_DATA_DIR = Join-Path $env:TEMP (New-Guid).Guid
    npm run dev

## 首次启动下载 Electron

首次启动需要获取锁定版本的 Electron 运行文件。如默认下载源连接失败，Windows PowerShell 可在当前窗口临时指定镜像，安装程序会校验版本对应的校验和。

    $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
    npm run dev

## 构建和测试

安装依赖后执行以下命令。`npm run test:list` 展示八个严格 TypeScript 工程的 `typed -> generated` 映射。`npm run typecheck` 还检查官方 UI、备用桌面入口、语音工作区和静态类型反例。构建会编译宿主和插件，并生成备用界面。主桌面窗口通过 `npm run dev` 单独验证。

    npm run typecheck
    npm run build
    npm run test:list
    npm test

修改[使用指南](docs/guide.md)时，在每个二级或三级标题的下一行保留主题标记，例如 `<!-- help:skills | 技能 | skill -->`。编号保持稳定，关键词用竖线分隔。每节正文最多 2,400 个字符。更新后运行 `npm run build:host`，再用 `node --test src/official/worker/workpai-help.test.mjs plugins/global-router/global-router.test.mjs` 检查本地查询、缺失资料的处理和 Marina 接入。索引由构建生成，无需提交。

`npm run test:list` 会列出当前发现的运行时测试、静态类型用例和 `typed/**/*.ts -> generated/**/*.js` 映射。`npm test` 先核对生成物，再只运行 `.test.mjs` 和 `.test.js`，不会把 [test/types](src/official/test/types/) 传给 Node 测试运行器，也不会重复统计语音测试。宿主 TS 实现在 [typed](src/official/typed/) 下。首次构建后，仅修改这里的实现可用 `npm run build:host` 重建。不提交生成的 JS。类型用例直接引用源码，由 `npm run typecheck` 执行。

后续新增功能和业务模块默认使用严格 TypeScript，源码放在对应工程的维护源码目录。宿主和多数插件使用 `typed/`，语音插件沿用 `plugins/voice/src/`，再由构建生成运行时 JavaScript。新的运行时测试可以继续使用 `.mjs` 或 `.js`，类型契约放在 `test/types/`。只有启动器、构建与发布脚本、稳定兼容入口、外部动态适配器和明确登记的回退实现适合新增 JavaScript。新增 JS 需要在代码评审或架构说明中写明保留原因，不要编辑或提交 `generated/`。

归档插件的[日志验证](plugins/session-archive/typed/verified-log.ts)独立构建，单独修改时用 `npm run build:archive`。涉及实时语音时可运行 `npm run test:voice`。在已解锁的独立 Windows x64 测试桌面上，完成构建后可运行 `node scripts/worker-window-desktop.mjs`。脚本启动隔离的应用和测试窗口，通过本机模拟模型验证审批、截图、重启和关闭试用开关后的回退。运行期间请避免操作其他窗口。

Windows x64 本地试装入口为 `npm run package:win`。离线构建生成安装器、应用更新包、完整运行包和本地构建记录。要验证更新签名，打包前用 `WORKPAI_UPDATE_PUBLIC_KEY` 指定自己的测试公钥路径，再用 `WORKPAI_UPDATE_PRIVATE_KEY` 指定配对私钥路径，运行 `npm run release:win` 在本地生成 `workpai-win-x64.json`。私钥应保存在仓库以外。安装向导使用系统 .NET Framework 4.x 的 `csc.exe` 和 WPF，制作安装包前请阅读[第三方软件声明](THIRD_PARTY_NOTICES.md)。真实模型、麦克风和微信联调需要相应的服务或设备，请注明使用了哪些条件。

公开报告请移除私人对话、项目目录、密钥和个人资料。涉及隐私的问题请参阅[私下反馈方式](SECURITY.md)。
