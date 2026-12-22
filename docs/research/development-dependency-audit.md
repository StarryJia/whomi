# Whomi 1.0.0 开发依赖审计

2026-12-21 以 `6a72287` 为基线，承接[生产依赖审计](production-dependency-audit.md)。npm 官方仓库报告 30 个受影响包，7 个严重、4 个高危、19 个中危。其中 5 个包直接命中 28 份不同公告，另外 25 个包受依赖关系影响。表中等级按 npm 原始结果记录，实际暴露按 Windows x64 开发和 NSIS 打包路径评估。

## 逐项处理

| # | 原包和版本 | 等级 | 影响及处理 |
| --- | --- | --- | --- |
| 1 | vite 8.3.5 | 严重 | [网络暴露的开发服务器](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)存在代码执行风险。Web 脚本只监听回环地址，桌面开发沿用默认本机监听。升级到 8.3.8，锁定 Rolldown 1.2.19 和配套平台绑定。 |
| 2 | @tailwindcss/vite 4.3.3 | 严重 | 样式编译插件使用 Vite，沿用插件并更新宿主。 |
| 3 | @vitejs/plugin-react 6.1.2 | 严重 | React 热更新依赖开发服务器，随 Vite 修复。 |
| 4 | electron-vite 6.0.0 | 严重 | 桌面开发服务使用 Vite，构建另用 Babel。更新 Vite、Rolldown 和下文 Babel 使用的 semver。 |
| 5 | @vitest/mocker 5.0.5 | 严重 | 测试替身经 Vite 加载模块，沿用当前 Vitest，更新 Vite。 |
| 6 | vitest 5.0.5 | 严重 | 测试进程直接及经 mocker 使用 Vite，两条路径一并修复。 |
| 7 | @testing-library/jest-dom 7.0.1 | 严重 | 测试断言库通过 Vitest 的同伴依赖受影响，随 Vite 修复。 |
| 8 | tar 7.5.22 | 高 | 23 份公告涉及[解包路径](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4)、[归档元数据](https://github.com/advisories/GHSA-mpg7-vg3p-wc3m)、[解包停滞](https://github.com/advisories/GHSA-98v3-7xjr-fg83)和[资源耗尽](https://github.com/advisories/GHSA-7c32-79xj-j3jp)等。锁定 8.1.12，分别验证文件解包和下载流解包。 |
| 9 | node-gyp 12.4.0 | 高 | 原生模块安装时下载头文件。旧调用依赖 tar 7 的可写流，改用[已适配 tar 8 的 13.2.0](https://github.com/nodejs/node-gyp/blob/v13.2.0/lib/install.js)。 |
| 10 | @electron/rebuild 4.2.1 | 高 | Electron 原生模块重建使用 node-gyp。保留重建器，升级其构建依赖。 |
| 11 | app-builder-lib 26.18.0 | 高 | 下载资源、归档、文件筛选及版本判断受影响。更新 tar、minimatch、semver、ASAR 和合包工具，保留构建器及其验包接口。 |
| 12 | glob 7.2.3 | 中 | [特定目录下忽略规则失效](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g)。通过更新 ASAR 和临时目录清理工具切换到 14.0.9。 |
| 13 | @electron/asar 3.4.1 | 中 | 旧版依赖 glob 回调接口。显式声明验包脚本使用的 [4.3.4](https://github.com/electron/asar/blob/v4.3.4/package.json)，构建器和安装工具共用该版本。 |
| 14 | rimraf 2.6.3 | 中 | 旧清理代码使用 glob 7。切换到 6.1.4，验证安装工具进程退出时的同步清理。 |
| 15 | temp 0.9.4 | 中 | 安装时适配 rimraf 6，覆盖进程退出、Promise 和回调清理。 |
| 16 | electron-winstaller 5.4.0 | 中 | 经 temp、ASAR 传递。Whomi 验包使用其 7-Zip，保留工具，修复两条路径。 |
| 17 | minimatch 9.0.9、10.2.6 | 中 | [匹配开销](https://github.com/advisories/GHSA-g3hv-75wg-m249)和[字面量转义](https://github.com/advisories/GHSA-c859-jr93-m5j4)影响构建筛选。移除旧合包路径的 9.x，构建器使用 11.0.13，保留无关的 5.x。 |
| 18 | @electron/universal 2.0.3 | 中 | macOS 合包依赖旧版 ASAR 和 minimatch。升级到 [3.0.6](https://github.com/electron/universal/blob/v3.0.6/package.json)，本轮未执行 macOS 打包。 |
| 19 | semver 5.7.2、6.3.1、7.7.4 | 中 | [版本范围解析开销](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)。各主版本分别更新到 5.7.3、6.3.2、7.8.6。 |
| 20 | @babel/helper-compilation-targets 7.29.7 | 中 | 编译目标判断使用 semver 6，锁至 6.3.2。 |
| 21 | @babel/core 7.29.7 | 中 | 直接及经目标选择工具使用 semver 6，均修复。 |
| 22 | @babel/helper-module-transforms 7.29.7 | 中 | 模块转换经 Babel 核心受影响，随该链修复。 |
| 23 | @babel/plugin-transform-arrow-functions 7.29.7 | 中 | 箭头函数转换经 Babel 核心受影响，随该链修复。 |
| 24 | @electron/get 3.1.0 | 中 | 构建器下载 Electron 工具时使用的嵌套副本，更新 semver 6，保留 Electron 自用的另一版本。 |
| 25 | tiny-async-pool 1.3.0 | 中 | 构建并发工具使用 semver 5，锁至 5.7.3。 |
| 26 | builder-util 26.16.0 | 中 | 经并发工具传递，随 semver 5 修复。 |
| 27 | dmg-builder 26.18.0 | 中 | macOS 安装包工具经构建器和工具库传递，修复下游。Windows 不生成 DMG。 |
| 28 | electron-publish 26.18.0 | 中 | 经构建工具库受影响，修复下游。验证时禁用发布。 |
| 29 | electron-builder-squirrel-windows 26.18.0 | 中 | 关联安装工具和构建器。修复下游，Whomi 仍使用 NSIS。 |
| 30 | electron-builder 26.18.0 | 中 | 构建入口经工具库和各平台打包器传递。保留稳定版，核查 Windows 构建和安装包内容。 |

## 维护边界

- [node-gyp 的引擎要求](https://github.com/nodejs/node-gyp/blob/v13.2.0/package.json)提高了 Node.js 24 系列的最低版本。验证环境为 Windows x64、Node.js 24.24.0、npm 11.6.2。Electron 仍为 45.1.0。
- npm 将多个调用方的共享依赖提升到同一位置。父包级覆盖一度使 `npm ls` 报版本规则冲突，现按依赖和版本范围统一约束。锁文件中生产包的名称、版本及完整性校验值未变。后续升级需复核覆盖规则并删除上游已解决的部分。
- `temp@0.9.4` 的异步 `cleanup()` 依赖旧版 rimraf 回调接口。[安装补丁](../../scripts/patch-temp-cleanup.mjs)用 `callbackify` 适配 rimraf 6 并更新重试参数。仅安装开发工具时应用，写入前核对原件和修改后的 SHA-256。升级安装工具时需复查补丁并运行[清理回归](../../tests/quality/release-verification.test.mjs)。
- 使用 npm 11.21.3 维护锁文件。该版本连续两次重算结果一致，与原锁文件相比仅调整 `peer` 标记。npm 11.6.2 可能删除可选的 `@emnapi` 记录，Windows 上即使 `npm ci` 成功，也可能遗漏其他平台需要的依赖。[打包脚本](../../scripts/desktop-dist.mjs)在安装前用 `npm ls --package-lock-only` 离线检查锁文件树，能发现现有 WASM 分支缺失的必需依赖。整条可选分支是否存在仍需在更新锁文件时复核。
- 初次安装检查发现 Rolldown 可选 WASM 依赖锁记录缺失。补齐锁记录并核验 npm 官方包完整性后，严格安装、锁文件和实际安装树检查通过。2026-12-21 当次全量、生产及锁文件审计均为零。自动化检查与验收状态见 [008](../planning/ideas/008-desktop-experience.md)。

## plist 暂缓修复

2026-12-22 复查 `8d3009a`，提交和锁文件与前一晚相同。npm 全量审计报告 9 个高危包，其中 2 个涉及生产依赖 `parse5`，另 7 个来自 [GHSA-rwwr-mcmf-whxp](https://github.com/advisories/GHSA-rwwr-mcmf-whxp)。本次暂缓仅适用于后者在 Whomi 1.0.0 Windows x64 NSIS 构建和客户端中的使用。

- **范围。** `plist@3.1.0` 命中公告的版本范围（低于 5.0.1）。关联包为 `@electron/osx-sign`、`@electron/universal`、`app-builder-lib`、`dmg-builder`、`electron-builder` 和 `electron-builder-squirrel-windows`，均在开发依赖树中。
- **核查。** 公告涉及二进制属性列表解析函数 `parseBinary` 的资源耗尽风险。检查锁定版本的 `index.js` 和 `lib/parse.js`，解析入口使用 XML DOM，未见该二进制解析实现。打包工具中查到的调用用于 macOS。当前[打包脚本](../../scripts/desktop-dist.mjs)生成 Windows NSIS 安装包，解开上述提交的候选安装包后，在 `app.asar` 与外部依赖中均未见独立的 `plist` 包。
- **决定。** 按[漏洞修复原则](../security.md)，当前未发现该公告在目标构建或客户端中的触发路径。保留原告警，暂不强制跨主版本覆盖打包工具的依赖。此结论不覆盖 macOS。增加平台、改变构建输入、升级打包工具或 `plist`、公告更新或出现新的调用证据时重新评估。
