# SuDuo 桌面外壳（client/desktop）

Electron 外壳：拉起本机服务（与源码运行同一份代码），在自己的窗口里显示它，并负责托盘常驻、退出确认等桌面行为。业务逻辑都在本机服务和前端里，外壳不承载。

- 需求：[客户端桌面应用安装包](../../docs/02_需求设计/客户端桌面应用安装包-需求.md)
- 技术设计：[客户端桌面应用](../../docs/03_开发计划/客户端桌面应用-技术设计.md)
- 决策：[ADR-0013](../../docs/06_决策记录/ADR-0013-客户端桌面外壳采用Electron-本机服务跑在捆绑的官方Node上.md)

安装包（D1）已随 0.9.0 发布；应用内更新（D3）读 GitHub Release 上的 `latest.yml` / `latest-mac.yml`。签名（D4）等证书。

## 开发态运行

在 `client/` 下执行：

```bash
pnpm build          # 本机服务与前端的产物，外壳直接用它们
pnpm desktop:dev    # 首次运行会下载 Electron 二进制（约 130 MB）
```

开发态与安装版的区别：

| | 开发态 | 安装版 |
|---|---|---|
| 本机服务 | `client/server/dist/main.js` | 安装包里的 `resources/suduo/server/dist/main.mjs` |
| Node | 运行 `pnpm desktop:dev` 的那个 | 安装包自带的官方 Node |
| Codex | `client/node_modules` 里锁定版本的二进制 | 安装包自带的锁定版本 |
| 外壳数据 | `…/SuDuo Desktop Dev/`（Mac 在 `~/Library/Application Support/` 下） | `…/SuDuo Desktop/` |

下面几个环境变量可以覆盖默认行为：

- `SUDUO_DESKTOP_HOME`：外壳数据目录。本机服务的数据放在它下面的 `data/`，测试时指向一个临时目录。
- `SUDUO_CODEX_HOME`：Codex 配置目录，默认 `~/.codex`。测试时建议指向临时目录，不要动自己的配置。
- `SUDUO_DESKTOP_DEVTOOLS=1`：安装版的「显示」菜单里也出现开发者工具。
- `SUDUO_DESKTOP_UPDATE_FEED`：测试用的更新源地址（放 `latest.yml` / `latest-mac.yml` 和 `suduo-update.json` 的目录）。设了它，开发态也会检查更新，安装版改从这里检查。安装版只是换了去哪里拿：更新清单照样要过内置公钥的验签、通道要对得上、业务包地址必须是 https。
- `SUDUO_DESKTOP_UPDATE_KEY`：测试用的清单验签公钥，**只有没打包的外壳认**。同样只有没打包的外壳才允许清单里写 http 地址、才跳过通道核对。
- `SUDUO_DESKTOP_RESOURCES`：让没打包的外壳把这个目录当成安装后的资源目录（自带的业务包、Node、Codex 都从这里找），热更新的端到端检查用它。安装版不认。

改了外壳之后，可以跑一遍端到端检查（会在屏幕上开关几次窗口，要求 8790–8799 空闲）：

```bash
node desktop/scripts/verify-dev.mjs
```

它覆盖启动、关窗常驻、单实例、崩溃重启、退出确认、上次留下的服务、端口被占和失败页，以及 D2 / D3 的帮助菜单、偏好、唤出窗口、Git 检查、ChatGPT 登录的开始与取消、对本地更新源检查更新。

网络慢时可以设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。Electron 默认缓存在 `~/Library/Caches/electron`；要放到别处，设置 `electron_config_cache`。

## 打安装包

在 `client/` 下执行：

```bash
pnpm dist:desktop                        # 本机平台；--target darwin-arm64|darwin-x64|win32-x64 指定目标
pnpm dist:desktop:smoke                  # 对刚打好的包跑冒烟
```

产物在 `client/dist-desktop/`，下载的 Node、Codex、SQLite 模块缓存在 `client/.cache/desktop/`。正式发布用的包由 `.github/workflows/desktop.yml` 在三种构建机上各自构建；打版本标签时，它把安装包、`SHA256SUMS.txt`、更新用的 `latest.yml`、合并后的 `latest-mac.yml`（`scripts/merge-update-info.mjs`）、`.blockmap`，以及热更新用的业务包和清单（见下一节）挂到同名 Release。Release 不要标成「预发布」：标了的话应用内更新会跳过它。

`pnpm dist:desktop` 每次开始前会清空 `client/dist-desktop/`；要留旧的安装包，先挪到这个目录外面。

本机要经代理上网时，同时设置 `HTTPS_PROXY` 和 `NODE_USE_ENV_PROXY=1`。暂存步骤会用 Node 自带的 fetch 去 Electron 的发布页取许可文件（Electron 的许可与 Chromium 的第三方许可清单），不设后者它不走代理。

## 两层更新：业务包与底座

安装包里的东西分两层，更新方式不同（设计见 [桌面应用热更新 技术设计](../../docs/03_开发计划/桌面应用热更新-技术设计.md)）：

| | 里面是什么 | 怎么更新 |
|---|---|---|
| **业务包** | 本机服务（`server/dist` 打成的 `main.mjs`、`doctor.mjs`、数据库迁移）和前端（`web/dist`），加一份 `payload.json`。纯 JavaScript，不分平台，约 6 MB | 热更新：应用里下载、校验、解压到 `<外壳数据目录>/payloads/<构建号>/`，重启本机服务 |
| **底座** | Electron 外壳、自带的 Node 与 Codex、带原生模块的 `node_modules` | 只能装完整安装包（原来的应用内更新流程） |

`payload.json` 里的几个字段决定一份业务包能不能热更新到某个安装版上：

- `build`：构建号，取提交时间（UTC，`YYYYMMDDHHmmss`）。只装比当前新的。
- `base`：底座指纹（Node 大版本与 ABI、Codex 版本、`node_modules` 里各包的版本）。和安装包的不一样就不能热更新，要装完整安装包。
- `minShell`：业务包要求的外壳能力等级（`client/contracts/src/desktop.ts` 的 `PAYLOAD_MIN_SHELL_LEVEL`）。外壳的等级是 `DESKTOP_SHELL_LEVEL`。**业务包用到了外壳新加的能力（新的 IPC、新的 preload 接口）时，两个常量一起加一**，旧外壳就会被引导去装完整安装包。

更新清单 `suduo-update.json` 带 Ed25519 签名，公钥在 `src/main/update-keys.ts`。私钥不进仓库：CI 从仓库密钥 `SUDUO_UPDATE_SIGNING_KEY` 取。要换密钥时用 `pnpm payload:keys --private-out <文件>` 生成一对，把新公钥**加进** `update-keys.ts`（旧的先留着，等用户都装过带新公钥的安装包再删），私钥放进仓库密钥。

两个通道各看各的清单：

- **正式**：`releases/latest/download/suduo-update.json`，随版本 Release 发布。
- **预览**：`releases/download/preview/suduo-update.json`。`.github/workflows/payload-preview.yml` 在 `main` 上 `client/` 有改动时自动构建，挂到滚动的预发布 Release `preview` 上（只留最近 5 份业务包）。底座变了的预览构建，预览通道只提示「要等新的安装包」。

本机想看一眼业务包：在 `client/` 下 `pnpm payload:pack`（产物在 `client/dist-payload/`）。

## 发布

1. 版本号改在 `client/package.json`（应用版本取它），CHANGELOG 写好，合并到 `main`。
2. 在 GitHub 上先建好这个版本的 Release 草稿（写好发布说明），再推 `v<版本>` 标签：`desktop.yml` 在三台构建机上构建、冒烟，另有一个作业打业务包并签清单；它们把安装包、`SHA256SUMS.txt`、`latest.yml`、`latest-mac.yml`、`.blockmap`、`suduo-payload-<构建号>.zip`、`suduo-update.json` 挂到草稿上（草稿不存在时自己建一个）。
3. 核对附件齐全（三个安装包、两个 `latest*.yml`、一个业务包 zip 和 `suduo-update.json`），`latest-mac.yml` 里两个 dmg 都在。
4. 发布 Release，**不要**标「预发布」（应用内更新只认最新的正式 Release）。
5. 用上一个版本的安装版点「检查更新」，确认能看到新版本：底座没变时是热更新（几 MB，重启本机服务），底座变了时是完整安装包；Windows 按 [Windows 11 实机验收清单](windows-11-验收清单.md) 走「更新」一节。

只改了业务代码、不想发版本时不用做上面这些：合并到 `main` 后预览通道自己就有了。从不支持热更新的旧版本升上来，要手动装一次完整安装包。

## 目录

```
src/main/      主进程：入口与流程（index.ts）、路径、偏好、登录 shell 环境、端口、本机服务进程、菜单、托盘、导航判断、
               开机自启（login-item.ts）、帮助链接、应用内更新（updater.ts 两层状态机、update-backend.ts 整包、
               hot-update-backend.ts 热更新、update-manifest.ts 清单验签与判断、payload-store.ts 业务包的选择与退回、
               payload-install.ts 下载与解压、payload-boot.ts 启动与自动退回、update-keys.ts 公钥）
src/preload/   preload（sandbox）：启动页拿到 window.suDuoStartup，本机服务页面拿到 window.suDuoDesktop
src/startup/   启动页与失败页（静态页面，文字由主进程按语言填好）
src/shared/    主进程、preload、启动页共用的 IPC 约定
src/i18n/      外壳自己的中英文字（菜单、托盘、提示框、启动页）
scripts/       build.mjs（esbuild）、dev.mjs、icons.mjs（从品牌标志渲染托盘与窗口图标）、verify-dev.mjs（端到端检查）、
               dist.mjs / stage.mjs / smoke.mjs（打包与冒烟）、merge-update-info.mjs（合并两台 Mac 的更新信息）、
               payload.mjs / payload-lib.mjs / payload-keys.mjs（打业务包、签清单、生成密钥）
assets/        图标（icons.mjs 的产物，提交在仓库里）
```

Electron 的 npm 安装脚本在 `client/package.json` 的 `ignoredBuiltDependencies` 里被跳过，所以源码运行的 `pnpm install` 不会下载 Electron。`dev.mjs` 在第一次需要时才下载。
