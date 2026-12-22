# GenUI Runtime：完整参考

第一次来请先看 [README](../README.md)（一页，英文）。这里是给维护者的细节。

一份不用前端框架的 TypeScript 运行时（Bun 1.4.5 构建），把“一个应用目录”变成一个纯静态网站：一个预渲染的双语落地页和文档站，加上 `/app/` 下的聊天页。聊天页通过 WebACP 连接用户自己电脑上的 agent；agent 的回复是富文本加可交互的界面块（GenUI 文档），人既可以在输入框里说话，也可以直接操作这些块。

- 协议参考：[PROTOCOL.md](../PROTOCOL.md)
- 应用目录参考（`app.json`、`site.json`、`docs/`）：[docs/app-config.md](app-config.md)
- 安全细节：[docs/security.md](security.md)
- 最初的设计说明：[draft.md](../draft.md)（保持原样，已与现状不符，见第 2 节）

本文大部分写于 2026-12-10，后续各节注明了自己的日期；落地页与示例按 2026-12-22 的代码更新。

> **位置**：GenUI 自 2026-12-15 起在 WebACP 仓库里维护，是它的一个顶层目录（`genui/`），有自己的 Bun 工具链和测试；之前是一个没有提交记录的独立目录，所以这里没有更早的版本历史。本文里的路径都相对于 `genui/`。
>
> **GenUI 需要的设备改动都在本仓库的 `crates/` 里，已随 WebACP 0.11.0 发布**：定时任务与推送、程序密钥、多终端、语音通话、Parakeet 的特征提取。各自的说明在仓库根目录的 `docs/notes/`（`../docs/notes/`：`tasks-push.md`、`program-keys.md`、`README.md`、`voice-call.md`、`parakeet-front-end.md`）；其中写“补丁”“未发布的补丁”的地方，指的就是这些改动。合并时它们相遇之处怎么定的，见 `../docs/notes/merged.md`。唯一还是补丁的是 relay 上程序密钥那一处可选改动（`../docs/notes/program-keys-relay.patch`，没有应用）。

## 目录

1. [这是什么](#1-这是什么)
2. [与最初设计（draft.md）的差异](#2-与最初设计draftmd的差异)
3. [快速开始](#3-快速开始)
4. [新建一个业务系统](#4-新建一个业务系统)
5. [聊天页](#5-聊天页)
6. [账号、订阅与连接](#6-账号订阅与连接)
7. [组件与富内容](#7-组件与富内容)
8. [安全模型](#8-安全模型)
9. [性能与体积](#9-性能与体积)
10. [目录结构与开发约定](#10-目录结构与开发约定)
11. [测试](#11-测试)
12. [已验证与未验证](#12-已验证与未验证)
13. [需要 WebACP 配合的部分](#13-需要-webacp-配合的部分)
14. [已知问题与后续](#14-已知问题与后续)

## 1. 这是什么

- 许多业务产品共用**同一份**运行时代码和同一个 JS 包；每个产品只是一个目录（`app.json`、给 agent 的 `instructions.md`、品牌文件、可选的 `site.json` 和 `docs/`）。配置在运行时从 `/app/app.json` 读取，不编译进代码。
- agent 不在服务器上：它是人自己电脑上的 Claude Code、Codex、goose 等，经 WebACP（本仓库的 `crates/`）的 relay 与页面相连，默认端到端加密。页面把自己的工具（`ui_render`、`ui_patch`、`ui_ask`、设备工具……）注册给 agent。
- GenUI 是对话里的内容：agent 用声明式 JSON（文档和补丁）在对话里放置界面块，一个对话可以有多个块；页面校验后渲染。不需要 agent 的操作（朗读、复制、显示 / 隐藏、计数……）在页面里用本地动作完成；需要 agent 判断的以事件回到 agent，agent 修补发出它的块来“原地”回答，对话里不为它增加记录（第 5.2 节）。
- 对话跟着**电脑**走：设备在应用目录里保存的记录是事实来源，浏览器本地只是按钱包分开的缓存。
- 登录与订阅可选接入 sub3（钱包登录、链上 USDC 支付）；登录同时可以让这个浏览器无需配对码连接同一钱包名下的电脑（WebACP 0.4 账号）。
- 构建产物是纯静态文件，可以放在任何静态托管上（需要 HTTPS）。

```text
 应用目录 examples/<name>/                       构建 (scripts/build.ts)
 app.json · instructions.md · logo · site.json · docs/ ──────────────┐
                                                                     ▼
 静态网站 ──  /, /zh/, /docs/…   落地页与文档（site/，构建时预渲染；有 hero.play 时一个脚本）
          └─  /app/              聊天页（src/app/main.ts → src/chat-ui + src/chat）
                 ▲  │                     GenUI 块由 src/core/ 的 protocol·store·renderer·surfaces 渲染
   事件、ui_get  │  │ 工具调用 ui_render / ui_patch / ui_ask …（GenUI 文档与补丁）
                 │  ▼
           WebACP relay（默认 wss://relay.webacp.dev；JSON-RPC over WebSocket，端到端加密）
                 ▲  │
                 │  ▼
           人的电脑：webacp 设备 ──► agent（Claude Code / Codex / goose …）
                                     工作目录 = 这个应用在电脑上的文件夹（进度、笔记），
                                     或使用者选的项目（`chat.folder: "project"`）
```

## 2. 与最初设计（draft.md）的差异

draft.md 是项目开始时的设计说明（零依赖、整页“stage”界面、≤ 5 000 行）。所有者随后改变了方向，现状如下。

| draft 说的 | 现在 | 依据 / 原因 |
| --- | --- | --- |
| 整页界面：agent 生成整个页面，首页是一份静态 GenUI 文档（`home.json`），外壳由 `shell` 配置 | 两类静态页：预渲染的双语落地页与文档（`site/`，内容来自 `site.json` 和 `docs/*.md`）；`/app/` 是聊天页。GenUI 是对话中的块，一个对话可有多个文档（`src/core/surfaces.ts`） | `app.json` 里的 `home`、`shell` 现在报错：“已被聊天页取代” |
| 零第三方依赖 | 17 个精确锁定的运行时依赖（见下表），按需加载 | 数学、图表、代码高亮、扫码、沙箱库等功能；`function-plot` 因使用 `new Function` 被拒绝，`graph` 组件用自己的解析器 `src/core/mathexpr.ts` |
| 传输：HTTP / SSE / WebACP 任选 | 只实现了 WebACP（共用的浏览器端代码 `../clients/ts/`）；`src/core/transport.ts` 的 `Transport` 接口仍在 | 只有一个适配器 |
| Runtime 不执行任意 JavaScript | 主页面仍然没有 `eval` 和内联脚本；agent 写的 HTML/JS 只在 `widget` 组件的 iframe 沙箱里运行 | 用于其他组件做不到的交互（`ui_guide widget`） |
| 界面缓存与恢复（IndexedDB 里的最后一份文档） | 对话（文字、工具行、块及其状态）按 设备 + 会话 保存在本地；设备上的记录是事实来源 | `src/chat/transcripts.ts`、`record.ts`；`storage.ts` 的 `saveDocument`/`loadDocument` 已删除 |
| 没有账号与付费 | 可选的 sub3 登录、订阅门槛、结账（`../clients/ts/sub3.ts`、`account.ts`） | — |
| 实现代码 3 000～5 000 行 | `src/` 约 37 100 行 TypeScript + 3 800 行 CSS（不含 3 200 行原样引入的 Lumen Code JS），`site/` 约 3 000 行，`tests/` 约 24 500 行（2026-12-10 计数） | 功能范围扩大（聊天引擎、语音、码、沙箱、站点） |
| 只有界面渲染 | 还有：语音消息与语音对话、朗读与逐词高亮、二维码与 Lumen Code、设备工具、多浏览器同步 | — |

**运行时依赖**（`package.json`，全部精确版本；devDependencies 只用于类型检查：`typescript` 7.0.2、`@types/bun`、`@types/d3`、`@types/three`、`@types/matter-js`）：

| 包 | 版本 | 用途 | 怎么加载 |
| --- | --- | --- | --- |
| `markdown-it` | 15.0.3 | 回复与 `markdown` 组件的 Markdown；落地页 Markdown（构建时） | 首屏：单独的块，随入口预加载（2026-12-10 构建） |
| `markdown-it-texmath` | 1.0.0 | Markdown 里的公式 | 按需块（数学块，第一次出现公式时） |
| `katex` | 0.19.1 | 公式排版（字体打包为同源文件）；落地页 MathML（构建时）；沙箱库 `katex` | 按需块；`vendor/katex.js` |
| `highlight.js` | 11.12.0 | 代码高亮（约 30 种语言）；落地页用 `lib/common`（构建时） | 按需块 |
| `mermaid` | 11.17.2 | 图表（`diagram` 组件、` ```mermaid ` 块） | 按需块 |
| `jsqr` | 1.4.0 | 摄像头 / 图片扫二维码（有 `BarcodeDetector` 时优先用它） | 按需块 |
| `lucide` | 1.88.0 | 图标：应用只打包 `src/icons/icons.ts` 选出的 155 个；落地页的 `features` 可用任意图标（构建时） | 入口包 |
| `three` | 0.187.0 | 沙箱库 `three`、`model` 组件 | `vendor/three.js` |
| `matter-js` | 0.20.0 | 沙箱库 `matter`（2D 物理） | `vendor/matter.js` |
| `d3` | 7.9.2 | 沙箱库 `d3` | `vendor/d3.js` |
| `viem` | 2.58.10 | 沙箱库 `eth`（离线以太坊工具，无 RPC） | `vendor/eth.js` |
| `ox` | 0.14.67 | 沙箱库 `webauthn`（CBOR、COSE、WebAuthn 解析） | `vendor/webauthn.js` |
| `@noble/curves` 1.9.1、`@noble/hashes` 1.8.0、`@scure/base` 1.2.6 | — | 沙箱库 `crypto`、`webauthn` | `vendor/crypto.js` 等 |
| `@noble/post-quantum` | 0.8.0 | 沙箱库 `pq`（未经独立审计；Falcon 为实验性） | `vendor/pq.js` |
| `@nimiq/identicons` | 1.6.2 | `identicon` 组件；沙箱库 `identicon` | 按需块；`vendor/identicon.js` |

另有 **Lumen Code**：`src/lumen/*.js` 是 MIT 许可的上游源码原样复制（v1.2.2，哈希记录在 `src/lumen/VENDORED.md`，`tests/lumen.test.ts` 核对），不是 npm 依赖；`zip` 沙箱库是自己的实现（`src/algo/zip.ts`，基于平台的 `CompressionStream`）；二维码生成器是自己的实现（`src/scan/qr.ts`）。

## 3. 快速开始

### 3.1 安装

需要 Bun 1.4.5。

```sh
bun install          # 版本全部精确锁定（bun.lock）
```

`package.json` 的脚本：`dev` = `bun scripts/dev.ts`、`build` = `bun scripts/build.ts`、`preview` = `bun scripts/preview.ts`（参数跟在后面，如 `bun run dev examples/language --fake-agent`）、`test` = `bun test`、`typecheck` = `tsc --noEmit -p .`、`e2e` = `bun tests/e2e.ts`、`test:browser` = `bun tests/browser-run.ts`、`program` = `bun headless/cli.ts`（程序密钥的命令行，见 6.5）。

### 3.2 开发：用假 agent

```sh
bun scripts/dev.ts examples/language --fake-agent
# 落地页 http://localhost:48400/   聊天页 http://localhost:48400/app/
```

`--fake-agent` 在 `--port + 1`（默认 48401）启动 `tests/fake-relay.ts`：一个本地 relay、一台“假电脑”和一个脚本化的 agent，配对请求约 1 秒后自动批准；开发服务器在 `/app/app.json` 里把 `agent.relay` 换成它。脚本 agent 的行为：应用有 `play.<语言>.json` 时，第一条消息回那张卡片，并说明这是样例、它什么都没读，之后的消息只说它没有别的卡片（`demoCards`）；`examples/language` 演的是下面这套完整剧本：第一条消息 → 一段带表格和代码块的德语练习和一个 `lesson` 块（提交后用补丁批改）；含“quiz”→命名对话、一次被拒绝的渲染（不存在的图标）、读 `icons` 主题后重新渲染、一个 `ui_ask` 问题；含“save”→一张写文件的权限卡片；含“story”→一段很长的流式文字。

四个示例都没有配置 `account`，所以这样就能完全离线试用。自己的应用配置了 `account` 时，`--fake-agent` **不替换 sub3**：页面先显示登录界面，登录会打开真实的 `https://sub3.dev`。

其他选项：`--port N`。开发服务器按请求打包，不加缓存；它**只给落地页加 CSP**，`/app/` 页面没有 CSP（Bun 的热更新要用内联脚本和 `blob:` 脚本，见第 14 节；要在 CSP 下看效果用 `preview`）。`--fake-agent` 的假电脑是一台 WebACP 0.9.0 设备（第 13.2 节）。

### 3.3 生产构建与预览

```sh
bun scripts/preview.ts examples/language [--port 48450] [--fake-agent]   # 与 build 完全相同的构建，放在临时目录，按静态托管的方式提供
bun scripts/build.ts examples/language --out dist [--origin https://coach.example.com]
```

`preview` 对每个 HTML 同时发送与 `<meta>` 相同的 CSP 响应头，提供 404 页，退出时删除临时目录。`--fake-agent` 时它复制应用目录并把配置里的 relay 改成本地假 relay（于是 CSP 也指向它）。两者都打印 CSP、体积摘要和配置警告（`configWarnings`）。`--origin` 用于 `sitemap.xml` 等需要绝对地址的地方，不给就不生成 sitemap。

构建输出：

```text
dist/
  index.html  <lang>/…  docs/…  404.html  robots.txt  [sitemap.xml]  assets/…   落地页与文档（site/render.ts）
  app/index.html  app/boot.js  app/assets/…                                   聊天页（入口 + 按需块，文件名带哈希）
  app/app.json  app/instructions.md  app/logo.svg …                           应用目录的文件
  app/<package>/MANIFEST.json                                                 应用包的清单（有 agent.package 时，4.5）
  app/sw.js  app/manifest.webmanifest                                         Service Worker（关页通知，5.7）与 web app manifest
  vendor/<name>.js                                                            10 个沙箱库（IIFE），只给 widget 用
  widget.html  widget/…                                                       widget 沙箱宿主页
  .well-known/sub3.json                                                       有 account、有 logo、且不是演示产品时
```

### 3.4 测试

```sh
bun test                 # 单元测试（60 个文件，1 086 个测试，2026-12-15 全部通过）
bun run typecheck        # tsc --noEmit -p .（src/ 与 site/）
bun run test:browser     # 真实无头 Chrome 里的组件与页面测试
bun run e2e              # 构建后的站点 + 假 relay + 假 sub3，端到端
```

详见第 11 节。

### 3.5 真实使用：人在电脑上做什么

部署后（或用 `preview` 不带 `--fake-agent`），聊天页默认连 `wss://relay.webacp.dev`。连接电脑有三种方式：

| 方式 | 人在电脑上做什么 | 页面上看到什么 |
| --- | --- | --- |
| 配对码 | 页面给出三条命令之一并带上配对码：`curl -fsSL "https://webacp.dev/install.sh?pair=CODE" \| sh`（macOS/Linux）、`irm "https://webacp.dev/install.ps1?pair=CODE" \| iex`（Windows），已安装时 `webacp pair CODE`；在终端里批准 | 等待 → 一行“已与 … 配对。校验码 123 456”，与终端显示的六位数对照；页头“在线”“已加密” |
| 二维码 | 在电脑上运行 `webacp link`，用页面的“扫描二维码”扫它显示的码（`webacp:join?invite=…`）；在终端按 Enter 确认 | 同上 |
| 账号（WebACP 0.4） | 在电脑上运行 `webacp login`（或第一次 `webacp up`），用与应用相同的钱包登录 | 登录应用后出现“你的电脑”列表，选一台即可，无需配对码（条件见第 6 节） |

之后：刷新、重开都直接重连（密钥在本地 IndexedDB）。电脑离线时页头显示“你的电脑离线了”，提示运行 `webacp up`（或 `webacp service install` 常驻）。连上后：空对话显示问候语和建议，说明 agent 在“这个应用在电脑上的文件夹”里工作，执行命令或改文件前会询问（`chat.folder: "project"` 的应用在这里显示项目按钮：没有项目时先选一个）。设备版本低于 0.9.0 且能自更新（≥ 0.1.2）时，页面会请它自更新（第 13 节）。

## 4. 新建一个业务系统

一个业务系统 = 一个目录，**不写前端代码**。完整字段参考见 [docs/app-config.md](app-config.md)。

```text
my-app/
├── app.json            唯一的配置（必需）
├── instructions.md     给 agent 的领域说明（≤ 8000 字符）
├── package/            应用包：agent 按需阅读的参考文件，安装到用户电脑上（可选，4.5）
├── logo.svg  favicon.svg
├── site.json           落地页内容（可选；没有时生成通用落地页）
├── docs/en/*.md  docs/zh/*.md     文档页（可选）
└── og.en.png  hero.en.svg …       落地页图片（可选；og*/hero* 不进 app/）
```

### 4.1 步骤

1. 复制 `examples/language`，改 `app.json` 的 `id`（`^[a-z0-9][a-z0-9-]{0,62}$`，本地存储的命名空间）和 `brand`。
2. 写 `chat`：`greeting`、`placeholder`、≤ 6 条 `suggestions`（可中英双语，`text` 显示、`prompt` 发出）。
3. 写 `instructions.md`：方法、每一步用什么界面、何时用本地动作何时 `dispatch`、进度存在应用文件夹的哪些文件里（示例见 `examples/language/instructions.md`）。它会出现在注册给 agent 的 instructions 和第一条提示里（见第 14 节）。
4. 需要服务器参与的确定性操作写成 `capabilities`；需要登录或付费时加 `account`。
5. 写 `site.json` 和 `docs/`。
6. `bun scripts/dev.ts my-app --fake-agent` 看效果，`bun scripts/preview.ts my-app` 在 CSP 下检查，`bun scripts/build.ts my-app --out dist` 构建。配置有误时页面显示一页可读的错误列表，构建直接失败。

### 4.2 `app.json` 一览

| 键 | 作用（默认值） |
| --- | --- |
| `id` | 必填，本地存储命名空间 |
| `brand` | 必填：`name`（≤ 60）、`logo`、`favicon`、`primaryColor`、`accentColor` |
| `appearance.mode` | `system`（默认）/ `light` / `dark` |
| `locale` | `auto`（默认）/ `zh` / `en`，界面文字语言 |
| `agent` | `relay`（`wss://relay.webacp.dev`，只能是 origin）、`relays`（另外允许的 relay，`[]`）、`agent`（首选 agent id）、`e2e`（`true`）、`instructions`、`package`（应用包的文件夹，4.5）、`sub3`（`production`） |
| `chat` | `greeting`、`placeholder`、`folder`（`app`；`project` 在使用者的项目里工作）、`suggestions`、`tools`、`widgets`（`true`）、`context`（`{warnAt: 0.6, tidyAt: null}`） |
| `allowedOrigins` | agent 内容里允许的 https origin（空 = 任意 https） |
| `capabilities` | 名字 → `{url, confirm?, auth?, description?}` |
| `account` | `provider: "sub3"`、`product`、`sandbox`（`false`）、`site`、`gate`（`login`）、`minLevel`（0）、`lang`（`auto`） |
| `tasks` | 应用提供的定时任务（`[]`，≤ 8）：`id`、`title`、`description`、`prompt`、`schedule`；见 5.7 |

### 4.3 能力（capabilities）

agent 不能自己注册能力，只能在 `call` 动作里点名；动作在人点击时执行。

- **业务能力**：页面 `POST` JSON `{"capability", "params", "document", "revision"}` 到 `url`（https 或同源路径），15 秒超时；`auth: true` 时带 `Authorization: Bearer <sub3 令牌>`。回答 `{"state"?, "patch"?, "document"?, "toast"?}`，与 agent 输入走同一套校验；非 2xx 时把 `{"error": "…"}` 显示给人。
- **内置能力**：`chat.new`（开一个新对话，同一 agent、同一文件夹，参数 `{"message"?}` ≤ 2000 字符；用于“下一节”按钮）、`scan`（打开扫码器，参数 `{"kinds"?: "qr"|"lumen"|"both", "into"?: 状态路径, "title"?}`）；配置了 `account` 时还有 `account.sign_in`、`account.sign_out`、`account.plans`、`account.checkout`（参数 `{"item": "<条目 key>", "units"?: 1–120}`，tier 的月数）。这些名字不能用作业务能力名。
- 所有能力（含 `description`）会列在给 agent 的 `CAPABILITIES` 段里。

### 4.4 落地页与文档

`site.json` 有 10 种 section（`hero`、`logos`、`features`、`steps`、`showcase`、`quote`、`pricing`、`faq`、`cta`、`prose`），中英双语，默认语言在 `/`，另一种在 `/<lang>/`。文档页 `docs/<lang>/*.md` 需要 front matter（`title`、`description`、`order`、`slug`）。首屏可以放一张现场能用的卡片（`hero.play`，一份 GenUI 文档）。字段、长度限制和链接规则见 [docs/app-config.md](app-config.md) 第 3、4 节。

### 4.5 应用包

领域说明（`instructions.md`）每个会话都告诉 agent，所以要短。更长的参考内容（方法细节、题库写法、评分规则、脚本）放进应用包：`app.json` 里写 `"agent": {"package": "./package"}`，文件夹里放文本文件。

- 只能在聊天页里通过 WebACP 安装：页面连上电脑后，把包写进应用文件夹的 `package/`，并把每个文件的一行说明接在领域说明后面交给 agent；agent 用到哪个读哪个。
- 部署新版本就是升级：页面按文件哈希比较，只写变化的文件。
- 需要 WebACP 0.8+ 的设备。限制与细节见 [docs/app-config.md](app-config.md) 2.7；示例见 `examples/memory/package/`。
- 实现：`src/app/package.ts`（清单与索引，构建和页面共用）、`src/chat/package.ts`（安装）、`scripts/build.ts` 的 `packageManifest`；测试 `tests/package.test.ts`。

### 4.6 上线前要改的

1. `account.product` 换成自己的 sub3 `handle/key`，`account.sandbox` 改为 `false`（构建会对这两项打印警告）。在 sub3 上创建产品和条目（`tier` 有等级、`lifetime` 是买断），先在沙盒里把登录、购买、续费、升级走一遍。
2. **只从一个 origin 提供服务**：sub3 令牌的 `aud` 必须精确等于页面 origin，其他域名请重定向过来。每个业务系统用独立的 origin（本地存储、密钥、会话都按 origin 隔离；`genui:boot` 这个主题键在同 origin 的应用间共享）。
3. 自建 relay 时改 `agent.relay`；还要让人选用或接受别的 relay 时把它们列进 `agent.relays`（页面只连接这些，CSP 也只列这些；不再允许的本地选择回到 `agent.relay`）。relay 认可的 sub3 不是正式环境时改 `agent.sub3`。
4. 需要保护的内容放在自己的服务器上，用 `auth: true` 的能力获取（第 6.4 节）。
5. 构建写出的 `_headers` 给聊天页和 `widget.html` 加上 `frame-ancestors 'self'`（`<meta>` 不能设置它）；主机不读 `_headers` 时请自己在响应头里加上。
6. 构建时给 `--origin`（生成 sitemap、canonical 与 hreflang 的绝对地址）。
7. 检查从示例复制来的文案（FAQ、文档、建议）是否适合你的应用。
8. 有 logo 且不是演示产品时，构建生成 `/.well-known/sub3.json`（`{"merchant", "logo"}`），sub3 的登录 / 付款页会显示你的 logo。

## 5. 聊天页

### 5.1 人能做什么

| 区域 | 功能 |
| --- | --- |
| 侧栏 | 新对话；当前电脑的对话列表，按今天 / 近 7 天 / 更早分组（最多保留 100 条）；对话正在运行或等你回答时有标记；搜索标题和本浏览器保存的对话正文；重命名；从列表移除（电脑上的记录保留）；切换电脑、添加电脑；扫描二维码（webacp 邀请码，或把文字放进消息）；设置；账号菜单（地址、方案、续费 / 升级、退出） |
| 页头 | 选择 agent（电脑上未安装的给出安装说明）；连接状态（在线 / 离线 / 重连中 / 正在接回 agent…）；“已加密 / 未加密”；多个浏览器在同一 agent 上时显示浏览器数（新设备） |
| 对话 | 流式富文本（Markdown、表格、公式、代码高亮与复制、图表、示意图、内联 GenUI 块）；思考过程；工具行（输入 / 输出 / 终端 / diff）；计划；权限卡片（按 1–n 选择，限时）；设备卡片（拍照、选文件、打开链接、扫码）；GenUI 块（块里的操作原地回答；只有回答里有要读的内容时，前面一行小而淡的来源行“↳ 操作 · 块标题”，这一轮的步骤折叠在里面）；长对话只渲染最近部分，向上滚动加载更早的 |
| 回复操作 | 复制；朗读并逐词高亮（播放 / 暂停、上一句 / 下一句、单句循环、0.75–1.5 倍速、跟随滚动） |
| 输入框 | 附件（图片、文本文件、其他文件；拖放、粘贴，长粘贴折叠为“粘贴的文字”）；工作文件夹（本应用的文件夹、最近、共享文件夹、浏览电脑上的文件夹并共享）；模型、思考强度、权限模式；语音消息；语音对话；agent 忙时排队（立即发送、撤回）；↑/↓ 调出之前的输入；上下文用量提示与“整理对话 / 在新对话中继续” |
| 文件 | 图片查看器（缩放、平移、上一张 / 下一张、下载）；输入框里的附件可以“显示为码”（Lumen Code，≤ 1 MiB），发到另一台设备的摄像头 |
| 应用文件夹 | 侧栏里的目标与提案（只对 0.3–0.7 的设备：`_webacp/goals`、`_webacp/proposals`，可批准或拒绝提案；WebACP 0.8 删除了内置目标循环，0.8 设备上这一块不出现，见第 13.2 节） |
| 设置 | 外观；语言（重新加载）；朗读速度；按语言选浏览器声音或本机 `webacp-speech` 语音并试听（0.10+ 设备支持按语言安装本机语音）；系统通知；agent 可用的页面工具开关；允许的 widget 域名（撤销）；最近的页面工具调用；已登录的浏览器（撤销、退出其他浏览器）；程序（为自己的程序生成、列出、吊销程序密钥，见 6.5）；高级：relay（只在 `agent.relays` 列了别的 relay 时，在这些之中选）、忘记这台电脑 |

### 5.2 agent 如何与页面交互

**页面工具**（`src/chat/tools.ts`、`device-tools.ts`，由 `_webacp/tools/register` 注册；输入模式与返回见 PROTOCOL.md 第 12 节）：

| 分组 | 工具 |
| --- | --- |
| `interface` | `ui_render`、`ui_patch`、`ui_get`、`ui_guide`、`ui_ask`、`ui_toast`、`set_conversation_title` |
| `device` | `device_info`、`get_location`、`clipboard_read`、`clipboard_write`、`notify`、`take_photo`、`pick_files`、`speak`、`open_url`、`scan_code` |
| `schedule` | `schedule_task`、`list_tasks`、`remove_task`（只在电脑能运行定时任务时注册，见 5.7） |

- `chat.tools` 给默认值，人在设置里的开关优先；关掉的工具不注册。
- agent 请求使用 `interface` 组和 `schedule` 组工具的权限时，页面替人“允许一次”；从不选“总是允许”。`schedule` 组的工具自己会在对话里问人。
- **给 agent 的说明**有两处：注册时的 `instructions`（固定说明 + 应用的领域说明，≤ 8000 个码点，超出截断；Claude Code 会放进系统提示）；以及一个会话第一条提示末尾的 `<genui-guide>` 块（协议的紧凑说明、常用组件的关键属性、`ui_guide` 主题列表、应用的领域说明）。不含领域说明时第一条提示的固定部分约 5 950 字符（`tests/guide.test.ts` 要求 ≤ 6 000）。
- **领域说明交给电脑**（WebACP ≥ 0.3.13）：页面在开会话之前用 `_webacp/workspace/setup` 把领域说明作为应用目录的规矩交给电脑，此后**会话开在应用目录里**时由设备告诉 agent（第一条提示前的 `<webacp-context>` 和 MCP 说明），页面在上面两处都不再带它；其他情况（更早的设备、调用失败或 -32601、人选了别的目录、说明超过 16 000 个码点）照旧由页面带。见第 13.1 节。完整组件参考按需用 `ui_guide` 取：`component:<type>`、`components`、`rich`、`icons`、`figures`、`widget`、`libs`、`codes`。
- **本地动作**：`speak`（在页面里立即朗读，用人在声音设置里选的声音，与朗读回复同一套机制、无逐词高亮；同一个控件再按一次停止，朗读中控件带 `data-speaking` / `aria-pressed`；≤ 4000 字符；没有声音时提示）和 `copy`（写剪贴板并提示）不经过 agent，对话里什么都不加。给 agent 的说明要求：朗读、复制、显示 / 隐藏、切换、计数、能从状态算出的评分都用本地动作和状态，`dispatch` 只用于需要它判断的事。
- **事件（原地回答）**：人在块里触发 `dispatch` 时，agent 收到一个 `<genui-event>`：名字、文档、修订号、`label`、`payload`，以及 agent 上次看到之后**变了的**状态（`changed` / `removed` / `omitted`；没见过这个块时是完整的 `state`）。格式见 PROTOCOL.md 第 7 节。对话里**不**加“你的操作”一行，也不滚动；发出它的块显示它在等（`$busy`，块上沿一道安静的流光，`aria-busy`）。这一轮的工具行、思考、计划不逐条摆出；只修补了块、显示了提示、读了指南或状态、起了标题时对话里什么都不加；只做了别的“安静”工作（例如写了进度文件）时最多一行可展开的淡行，同一个块连续的这种轮次合并计数；产生了要读的内容（文字、新块、图片、文件、错误）时，内容照常出现，前面一行来源行（点它滚动到那个块），步骤折叠在来源行里。权限卡片、`ui_ask`、设备卡片和错误总是显示。规则是一个纯函数 `foldThread`（`src/chat/fold.ts`），实时、刷新后（包括以前保存的副本）、从记录重建、多终端镜像都用它；存储的条目没有变。人在上面阅读时视图不动，下方有新内容时出现“跳到最新”；人在底部时跟随，但不把发出事件的块推出视口顶部；指针按下时线程不滚动。
- **上下文标记**：页面自己加进提示的块（指南、交接、整理请求、语音说明）带 `_meta.webacp.context = true`，设备不用它们命名、记忆或交接对话；从记录重建对话时它们被剥离。
- **对话宜短**：长期的东西（进度、笔记、偏好）由 agent 写进应用文件夹；一次学习 / 练习 = 一个对话，结束时用 `chat.new` 按钮开下一个。

### 5.3 上下文用量与整理

页面读取 agent 的 `usage_update`（已用 / 上下文大小 / 可选费用）；不报告的 agent 按经过页面的字符数 ÷ 3.5 + 20 000 估算（假定 200 000 的窗口），标注“估算”。用到 `chat.context.warnAt`（默认 60 %）起输入框上方出现提示，到 `tidyAt`（未设置时 85 %）变醒目。

- agent 的命令列表里有 `compact` 时提供“整理对话”：页面单独发一轮 `/compact`，对话里只显示一行说明。设置了 `tidyAt` 时，跨过它（且是报告值，不是估算）的那一轮结束后自动整理一次。
- 总是提供“在新对话中继续”：agent 先把该长期保存的写进应用文件夹，再写一段 ≤ 150 词的交接（`<handover>`）；新对话的第一条提示带上交接和正在使用的块（作为上下文）。不使用 WebACP 的 `_meta.webacp.continues`（它会把整段旧对话塞进新会话）。

### 5.4 同步：什么同步，什么不同步

| 内容 | 同一浏览器的多个标签页 | 不同浏览器 / 设备 |
| --- | --- | --- |
| 对话列表 | 立即（BroadcastChannel，退回 `storage` 事件；确定性合并） | 从电脑读取（`_webacp/conversations`，需要设备 0.2+ 的应用文件夹）；新设备在列表变化时通知，旧设备在连接时读取 |
| 对话内容 | 本浏览器的副本（IndexedDB） | 打开时从电脑的记录重建（`_webacp/conversations/read`）：人的话、操作行、agent 文字、工具行、块恢复到最后状态 |
| 标题 | 立即 | 新设备：写到电脑上（`_webacp/conversations/rename`），人起的标题优先于 agent 的；旧设备：每个浏览器从记录推导，各自保存 |
| 正在进行的一轮 | — | 新设备：任何一端说的话、agent 的回复、块的渲染和更新、`ui_ask` 问题、权限请求都同步，先答的算；旧设备：每个浏览器各自的 agent |
| 排队的消息 | 各标签页各自 | 新设备：在电脑上排队，每一端都看得到（谁发的、立即发送、撤回）；旧设备：页面里排队 |
| 不同步 | 打了一半的字、块里没提交的输入、所有偏好（外观、语言、声音、工具开关、widget 域名）、配对记录 | 同左 |

“新设备”指 `_webacp/info.features` 含 `"terminals"` 的 WebACP 设备：0.11.0 起提供，更早的发布版（0.8.0–0.10.4）没有，按“旧设备”一列工作（见第 13.3 节）。

### 5.5 本地存储

| 存储 | 内容 |
| --- | --- |
| IndexedDB `genui:<scope>` | 配对记录（含不可导出的密钥）；`genui:<app.id>` 里还有浏览器密钥 `pairings/browser-key` |
| IndexedDB `genui-chat:<scope>` | 对话副本，键 `设备:会话` |
| IndexedDB `genui:<app.id>` 的 `pairings/push-vapid` | 关页通知用的签名密钥（这个浏览器自己生成的 P-256 密钥对，见 5.7） |
| localStorage `genui:<scope>:chat.*` | 对话列表、标题缓存、页面工具开关、声音、关页通知是否开启等聊天偏好 |
| localStorage `genui:<scope>:widget.allowedOrigins` | widget 外部域名的“总是允许” |
| localStorage `genui:<app.id>:*` | 外观、语言、会员状态缓存（不按钱包分） |
| localStorage `genui:widgets:running`、sessionStorage `genui:tab` | 正在运行的 widget（代码的长度和哈希、最近一次应答的时间、标签页的随机名字）；页面卡死后留下的那个不再自己运行（`src/widget/fuse.ts`） |
| localStorage `genui:app-config:<path>` | 上次加载的 `app.json`（首屏不等网络） |
| localStorage `genui:sub3:…` | sub3 会话与授权 |
| localStorage `genui:boot` | 外观（首屏前由 `boot.js` 读取） |

`scope` = 未登录时 `app.id`，登录后 `app.id + "." + 钱包地址第 2–10 个十六进制字符`（`scopeOf`，`src/app/main.ts`）：一个钱包的配对、列表和副本不会显示给同一浏览器上登录的另一个钱包。这不是安全边界（同 origin、同磁盘）。

### 5.6 语音

| 功能 | 说明 |
| --- | --- |
| 语音消息 | 录成 16 kHz 单声道 16 位 WAV，最长 5 分钟，作为音频块发出（需要设备 ≥ 0.1.1，否则先请它更新）。agent 不收音频时：WebACP 0.7+ 的设备把它存成文件，请 agent 用电脑上的工具转写（会有执行命令的权限请求），气泡下显示“由 agent 在你的电脑上转写”；0.1.4–0.6 的设备自己转写，结果显示在气泡下方（这一轮结束仍没有文字时同样改为“由 agent 转写”）；< 2 MB 的录音随对话保存，可在刷新后播放 |
| 语音对话 | **WebACP 0.10+（安装了 `webacp-speech`）支持由本机驱动的语音通话**（`_webacp/voice/call` / `hear` / `tap` / `mute` / `hangup`），浏览器持续送 16 kHz 麦克风音频，设备端运行 Silero VAD、转写与流式语音合成，并支持自然插话打断；在 0.7–0.9 设备上（无本机转写）仅当 agent 自身支持音频时可用。通话期间只对只读权限（`read`/`search`/`think`）自动选择“允许一次”，且静音时不自动批准；执行命令与修改文件等仍需明确确认。 |
| 朗读 | 每条回复可朗读，逐词高亮（`CSS.highlights`，不改动回复的 DOM）；声音来自浏览器（`speechSynthesis`）；0.7 以前有语音引擎的设备上，可在设置里改用电脑的声音（`_webacp/speak`），设备回答 -32002 时安静地换回浏览器 |
| 声音排序 | 按语言与地区、质量等级（natural / enhanced / standard / basic，按名字和 URI 判断）、默认声音排序；设置里按语言选择并试听（`src/chat/voices.ts`） |

逐词高亮的时间来源（`source`）与精度：

| 来源 | 何时使用 | 精度 |
| --- | --- | --- |
| `boundary` | 浏览器声音触发逐词 `boundary` 事件时 | 浏览器给的字符位置，逐词准确；Chrome 的在线“Google …”声音不触发 |
| `words` | 电脑的声音随音频返回 `words: [{text, start, end}]`（按 0.4 的补丁写的，没有对照过发布版的设备，见第 13.3 节） | 取决于电脑上的语音引擎 |
| `audio` | 电脑的声音（0.7 以前的设备）返回的音频没有词时间：在页面上对音频能量包络做对齐（`src/chat/align.ts`） | 合成测试片段上平均误差约 3.5–5.5 ms，词数估错时平均约 65 ms（`tests/voice-align.test.ts`）；真实语音未测 |
| `estimate` | 以上都没有（或浏览器声音该触发 boundary 但没有触发） | 按音节数和语速估计，误差随句子增大 |

### 5.7 定时任务与通知

设备一侧已合并入主仓库（`crates/webacp-cli/src/workspace/tasks/`、`pages/push/`；设计笔记见 `../docs/notes/tasks-push.md`）。页面靠 `_webacp/info.features` 里的 `"tasks"` 和 `"push"` 检测；尚未支持 `features` 的旧设备不会显示或调用相关入口。

定时任务是电脑按时间去做的事，页面关着也会做：到点由电脑在应用文件夹里启动 agent，把任务的提示交给它，自己代答权限请求（只允许读写应用文件夹里的文件，其他一律拒绝并记下），把这次运行记成一段对话。

**电脑只能拒绝 agent 来问的请求，所以它还会把运行“关住”。** agent 按它自己的设置不用询问的操作（Claude Code 的允许规则、它认为只读的命令），电脑不知道，也拒绝不了：第一次在真实设备上试的时候，任务里的 `date` 就这样直接运行了。现在的设备补丁对它知道怎么做的 agent（目前只有 Claude Code）在启动时就去掉这些：不加载用户设置，没有命令行和联网的工具，只留读写文件的工具。每次运行的结果带 `contained`；为 `false` 时（其他 agent，或旧一版的设备），设置里那次结果下面会写明“这次运行用的是你的 agent 自己的规则”。在真实设备上复测过：同样的任务，`date` 和抓取网页都做不了，写文件照常（`../docs/notes/tasks-push.md` 第 9 节）。

| 怎么来的 | 说明 |
| --- | --- |
| 应用提供 | `app.json` 的 `tasks`（≤ 8 个，每日或间隔）。只是提供：出现在设置 → 定时任务里，人点“开启”并确认后才交给电脑 |
| agent 提议 | 页面工具 `schedule_task`：先在对话里问人，同意后才安排；`remove_task` 同样先问；`list_tasks` 只读 |
| 人管理 | 设置 → 定时任务：开关、现在运行、移除、打开上次结果；每个任务显示时间安排、下次运行、上次结果和被拒绝的操作 |

结果的三种通知，按人在哪里选一种：

| 人在哪里 | 怎么通知 | 需要 |
| --- | --- | --- |
| 正看着页面 | 页面顶部的提示（“<任务>：<结果的第一行>”） | 电脑的 `tasks` |
| 页面开着，但在别的标签页或窗口 | 系统通知（设置 → 通知已开启时；否则仍是页面里的提示），点它打开那段对话 | 同上 |
| 页面关着 | Web Push：电脑直接发给浏览器的推送服务，Service Worker（`/app/sw.js`）显示，点它打开那段对话 | 电脑的 `push`；人在设置 → 定时任务里开启“页面关着时也通知我” |
| 之后再打开页面 | 一次汇总提示（一个结果说原文，多个说数量）；对话列表里那段对话带标记，直到打开过 | 电脑的 `tasks` |

关页通知不经过应用的服务器，也不经过 relay：

1. 浏览器自己生成一对 P-256 签名密钥（RFC 8292 的 VAPID 密钥），用公钥向浏览器的推送服务订阅。
2. 页面把订阅（地址和两把接收密钥）和签名私钥，经端到端加密的通道交给电脑（`_webacp/push/subscribe`）。每次打开页面、每台电脑交一次，电脑上的会被替换，所以电脑重装后会自己恢复。
3. 电脑用这把私钥签名、按 RFC 8291 加密，直接 POST 给推送服务。推送服务只看到密文；这把密钥只能用来给这一个浏览器发推送。
4. 电脑不给此刻连着的浏览器发推送（那个页面自己通知）。

限制：

- iPhone 和 iPad 上要先把页面“添加到主屏幕”才能收推送（构建会生成 `app/manifest.webmanifest`）。
- 关闭时只有当前连接的电脑立即忘掉订阅；这个人的其他电脑要等推送服务回答“已失效”才删除。
- 无痕窗口不支持推送。
- 电脑睡眠或关机时不会运行；醒来后补跑的规则由电脑决定（见 `../docs/notes/tasks-push.md`）。

代码：`src/chat/tasks.ts`（引擎）、`src/chat/task-tools.ts`（三个工具）、`src/chat/push.ts`（订阅与密钥）、`src/app/sw.ts` 和 `src/app/push-message.ts`（Service Worker 与通知文字）、`src/chat-ui/tasks.ts`（设置里的界面）；除工具定义外都是按需块。测试 `tests/tasks.test.ts`，对手是 `tests/fake-relay.ts` 的 `deviceTasks`。`bun scripts/dev.ts … --fake-agent` 的假电脑带这两项能力：“现在运行”约 2.5 秒后给出一个假结果。

## 6. 账号、订阅与连接

### 6.1 两个 sub3 环境

登录只证明“这个浏览器代表钱包 0x…”；产品（方案、`/v1/access`、结账、订单）按**地址**读取和购买，不需要令牌。所以两者可以在不同的 sub3 环境（`sub3Sites`，`src/app/config.ts`）：

| | 登录环境 | 产品环境 |
| --- | --- | --- |
| 决定于 | `agent.sub3` 不是 `off` 时 = `agent.sub3`（默认 `https://sub3.dev`）；`off` 时 = 产品环境 | `account.site`，否则 `account.sandbox` ? `https://sub3.dev/sandbox` : `https://sub3.dev` |
| 用于 | `/login`、JWKS、令牌的 `iss`、浏览器密钥授权 | 方案、`/v1/access`、`/checkout`、`/v1/orders` |
| 三个示例 | `https://sub3.dev`（正式） | `https://sub3.dev/sandbox`（演示产品 `sub3/test-item`） |

于是示例在正式环境登录（WebACP 公共 relay 认可的环境），在沙盒里读方案和付款。只有在登录后才知道 relay 是否支持账号；页面从不要求人登录两次。

### 6.2 连接电脑：配对与账号

- **配对**：每个 relay 一对密钥，可配对任意多台电脑；配对记录按钱包分开保存。
- **账号**（WebACP 0.4）：条件是配置了 `account` 且 `agent.sub3` 不是 `off`。登录时把这个浏览器的公钥带进 sub3 登录（`/login?key=…`），一次签名同时得到会话令牌和“让这把钥匙代表你”的授权。登录后页面用令牌向 relay 查这个钱包名下的电脑（`GET /v1/devices`，逐台核对设备 id 与公钥），连接时带上令牌，授权放在加密握手里交给电脑核对。relay 不支持账号（旧 relay：`/v1/devices` 的 404 不带 CORS 头）时提示改用配对码。令牌的签发者不是 relay 认可的 sub3 时，令牌不发给 relay，提示重新登录。
- 退出登录时，这个浏览器的授权先在当前电脑（3 秒内）、再在 relay 上立即吊销，然后换一把新钥匙；被别的浏览器吊销时同样换钥匙并回到登录。设置里可以查看并撤销已登录的浏览器（`_webacp/account`）。

### 6.3 WebACP 会员与应用自己的订阅

两者无关。WebACP 账号有自己的免费周和会员（`/v1/devices` 返回的 `account`：`trialEnds`、`member`、`memberEnds`、`allowed`、`upgrade`）；连接电脑的窗口里显示免费周剩余天数。免费周结束且不是会员时，relay 以关闭码 4005 关闭连接，页面显示 WebACP 的升级链接，并说明“连接登录了 WebACP 的电脑需要 WebACP 会员，与本应用的方案无关”。这对纯配对连接有何影响取决于 relay，页面代码里没有相关判断。

### 6.4 门槛（gate）与它的局限

- `none`：直接进入；`login`（默认）：先登录；`subscription`：登录且有效会员（tier 等级 ≥ `minLevel`，或有买断）。未通过门槛时**不连接电脑**。
- 本地有未过期的会话时页面立即打开（`login`，或上次在本机看到会员有效的 `subscription`），随后在后台核实，失败时重新锁上。sub3 暂时不可达（`unknown`）时，上次已知有效就放行，否则显示“暂时无法核实”并可重试，绝不当作未付费。已付款但链上未确认时显示“等待确认”，每 10 秒复查。
- 页面向人说明的规则：不自动续费、无需取消；续费加到期末；升级立即生效且按全价，当前方案剩余时间作废；降级只能在当前会员结束后购买；12 个月按 10 个月计价；用钱包以 Arc 链上的 USDC 支付（沙盒中是测试 USDC，页面有“Sandbox”标记）。
- **局限**：门槛完全在客户端。任何改动页面 JavaScript 的人都能绕过它。sub3 的文档要求访问权限由服务器判定。真正需要保护的内容请放在你自己的服务器上，通过 `"auth": true` 的能力获取：服务器校验令牌（EdDSA，`iss` = 登录环境的 sub3 站点，`aud` = 你的 origin），再在产品环境调用 `GET /v1/access`。

### 6.5 程序密钥（让自己的程序使用电脑）

完整说明（给写程序的人，含线路层步骤和测试向量）见 [docs/programs.md](programs.md)。**设备一侧已随 WebACP 0.11.0 发布（`crates/webacp-cli`；说明见 `../docs/notes/program-keys.md`），sub3 一侧是一种通用登录消息（“带用途标签的钥匙”，WebACP 用标签 `program-<设备 id>`），已在 sub3 仓库的工作区里实现、尚未提交和部署；今天只在测试替身上运行**（第 12、13.5 节）。

- 登录并连上电脑的人在设置 → 程序里生成一把密钥：名字、有效期 30 / 90 / 365 天（默认 30，没有永久），sub3 弹窗里签一次名，页面**只显示一次**密钥字符串（`wacp_sk_1_…`），“完成”或关闭对话框即清除；列表里有创建、到期、最近使用，可吊销。`chat.programKeys: false` 去掉这一节。
- 不能生成时只有一句原因：没连上电脑 / 没登录 / 用配对码连接、没有账号 / 电脑没用这个钱包登录 WebACP / 电脑上的 WebACP 太旧（`_webacp/info` 没有 `programKeys`，已发布的 0.9.0 就是这样）/ sub3 还不能生成（它回的是普通登录）。
- 代码：`src/program-secret.ts`（密钥字符串）、`src/chat/program-keys.ts`（引擎）、`src/chat-ui/programs.ts`（界面）都是按需块；`../clients/ts/sub3.ts` `programGrant`（只用弹窗，被拦截就报错，绝不跳转；不替换已保存的会话和浏览器授权）。
- 程序一侧：`headless/client.ts`（库，不用 DOM；Bun，Node 22.7+ 加 `--experimental-transform-types`）和 `headless/cli.ts`（`bun run program …`：`whoami`、`info`、`agents`、`list`、`show`、`new`、`send`、`chat`、`files`、`read`、`write`、`revoke`，`--json`，`--allow <种类>`，区分的退出码）。程序不注册 GenUI 工具；读页面的对话时块显示为 `[block: 标题]`；接着页面的对话聊时第一条提示前加一句上下文（PROTOCOL.md 13.6）。

## 7. 组件与富内容

### 7.1 组件一览

48 个内置组件，业务方不能添加。属性完整参考见 PROTOCOL.md 第 15 节（由 `describeComponent` 生成）。“懒”表示 DOM 实现按需下载，期间显示按属性估算尺寸的占位。

| 组 | 组件 |
| --- | --- |
| 布局 | `column`、`row`、`grid`、`stack`、`spacer`、`divider`、`card`、`scroll`、`tabs`/`tab`、`accordion`/`section` |
| 文本 | `heading`、`text`、`caption`、`badge`、`markdown`（完整富文本）、`code`（高亮 + 复制） |
| 输入 | `input`、`textarea`、`select`、`radio`、`checkbox`、`switch`、`slider`、`button`、`form`（原生校验后执行 `submit`） |
| 数据 | `table`（排序、筛选）、`list`、`progress`、`statistic` |
| 图形（懒） | `chart`（bar/line/area/pie/donut/scatter，多系列、堆叠）、`graph`（函数图像、隐函数、点、线段、参数滑块，平移缩放） |
| 媒体（懒） | `image`、`audio`（自绘播放器：波形拖动、倍速、下载）、`video`（自绘控件、字幕、全屏） |
| 反馈 | `dialog`、`alert`、`spinner`、`skeleton`、`tooltip` |
| 富内容 | `diagram`（Mermaid，可放大）、`icon`（155 个 Lucide 图标） |
| 身份 | `identicon`（Nimiq 头像） |
| 码（懒） | `qrcode`（下载 SVG/PNG）、`lumencode`（动画色码发送文字 / 文件） |
| 沙箱（懒） | `widget`（agent 写的 HTML/JS）、`model`（.glb 3D 模型） |

未知的组件类型不报错，渲染为惰性占位，其子节点照常渲染（向前兼容）。

### 7.2 富消息块

agent 的回复按 Markdown 渲染（原始 HTML 当文字显示），以下语言的代码块在原位画出（内容必须是合法 JSON / Mermaid）：

| 块 | 内容 |
| --- | --- |
| ` ```mermaid ` | 流程图、时序图、状态图、类图、ER、甘特、时间线、思维导图、饼图……用应用配色 |
| ` ```chart ` | 一个 `chart` 节点的属性（`"type": "bar"` 也被当作 `kind`） |
| ` ```graph ` | 一个 `graph` 节点的属性 |
| ` ```genui ` | 一个 GenUI 节点或整份文档，内联渲染，用于静态或本地交互的卡片（状态、`speak`、`copy`、`open`）；不能被修补，要 agent 回答的用 `ui_render`。`dispatch` 仍会带名字、`label`、`payload` 到达 agent（`document: null`），回答作为新内容显示在来源行之后 |

流式输出时未写完的块显示平静的占位，读不懂的块说明原因。富块最多嵌套 2 层。

### 7.3 widget 与内置库

`widget` 在 iframe 沙箱里运行 agent 写的 HTML/CSS/JS，带应用的设计套件（样式类与配色变量）、桥接对象 `window.genui`（`data`/`onData`、`set`、`send`、`theme`、`copy`、`tex`、`loop`、`resize`、`mode`、`three`、`physics`、`model`、`lib`）。沙箱没有网络；外部域名需要人逐个同意。设计见第 8 节和 [docs/security.md](security.md) 第 4 节，agent 用的说明是 `ui_guide widget`。

`await genui.lib(name)` 可用的库（`src/vendor/index.ts`，构建为 `vendor/<name>.js`，由页面从自己的 origin 取来交给沙箱）：

| 名字 | 内容 | 注意 |
| --- | --- | --- |
| `three` | three.js 0.187：`{THREE, OrbitControls, GLTFLoader, RoomEnvironment}`；通常经 `genui.three()` | 没有 import map，不能 `import 'three'` |
| `matter` | matter-js 0.20 的 `Matter` 命名空间；通常经 `genui.physics()` | — |
| `d3` | 整个 d3 7.9 命名空间 | 只用于图表组件做不到的绘图 |
| `katex` | KaTeX 0.19（CSS 和字体内联）：`{render, renderToString}`；`genui.tex()` | — |
| `eth` | viem 2.58 的离线工具：地址 / EIP-55、hex、keccak256、ABI 编解码、EIP-712、EIP-191、单位、签名、交易、ERC-4337 哈希 | **没有 RPC**；签名验证只支持 EOA（ERC-1271 需要 RPC） |
| `crypto` | noble curves + hashes：p256、secp256k1、ed25519/x25519、sha2/sha3/keccak/ripemd160/blake、hmac/hkdf/pbkdf2/scrypt、base64/base58/bech32 | — |
| `pq` | @noble/post-quantum 0.8：ML-DSA、SLH-DSA、ML-KEM；Falcon | **未经独立审计**（仅自审）；Falcon 为实验性（Round 3，不是 FN-DSA）；非常数时间 |
| `webauthn` | passkey：解析 attestationObject / authenticatorData / clientDataJSON、COSE 密钥、CBOR、DER↔raw、`verifyAssertion`（P-256） | — |
| `zip` | inflate / deflate / gzip（带输出上限）；`unzip(bytes)` 读 .zip/.xlsx/.docx；crc32 | 防 zip 炸弹：每次解压都有上限 |
| `identicon` | Nimiq identicon：`svg(text)`、`dataUrl(text)`、`params(text)` | — |

`model` 组件也运行在这个沙箱里（three.js + 自己的场景代码，`src/widget/scenes.ts`）。`chat.widgets: false` 关闭沙箱：会话的块和消息里的内联块都不创建 iframe（显示“已关闭”的说明），`ui_render` 的结果带警告，`ui_guide` 不提供 `widget`、`libs` 主题和 `widget`、`model` 组件，第一条提示的组件概览也不列它们，注册的 instructions 不介绍 widget（`tests/chat-items.test.ts`、`tests/runtime.test.ts`、`tests/browser-widget.ts`）。

### 7.4 二维码与 Lumen Code

| 功能 | 说明 |
| --- | --- |
| 生成二维码 | `qrcode` 组件，自己的编码器（`src/scan/qr.ts`）；ecc L 时最多 2953 UTF-8 字节（M 2331、Q 1663、H 1273），超出显示错误；可下载 SVG / PNG |
| 扫二维码 | 扫码器（`scan` 能力、`scan_code` 工具、侧栏按钮）：摄像头实时扫，或选一张照片；有 `BarcodeDetector` 时用它，否则 jsQR；终端用方块字符画出的二维码会先做形态学闭运算填缝再识别（`src/scan/qr-still.ts`） |
| jsQR 版本 23 | jsQR 1.4.0 的版本表把 version 23 的对齐图案中心写错（74 应为 78）：ecc L 的 version-23 码即使完美也读不出，M 的容错大幅下降。构建**没有**修补它；有 `BarcodeDetector` 的浏览器能读。`tests/qr-scan.test.ts` 把这个已知限制固定为测试，修好时会提醒 |
| 发送 Lumen Code | `lumencode` 组件（文字，或 base64 文件 ≤ 200 000 字符 ≈ 146 KB）；输入框里的附件“显示为码”（≤ 1 MiB）。模式 c2/c4/c8、4–30 fps、纠错 low–very-high；在默认 12 fps 下约 10–50 KB/s（guide 中的估计） |
| 接收 Lumen Code | 同一个扫码器，在 worker 里解码（`src/scan/worker.gen.js`，由 `bun src/scan/build-worker.ts` 生成）；默认最大 32 MiB；文件名被清理；文本文件作为文字交给 agent |
| 警告 | Lumen Code **快速闪烁**（光敏性癫痫）：只在人按“开始”后播放，先显示警告，尊重“减少动态效果”，滚出视野或标签页隐藏时暂停；**不保密、不认证**：任何能看到屏幕（或录像）的人都能读出内容 |

## 8. 安全模型

agent 生成的一切都是不可信输入。要点如下，细节与残余风险见 [docs/security.md](security.md)。

- **校验**：文档、补丁、URL、动作、表达式都经过校验，有深度、节点、大小、数量和频率限制；结构性错误整份拒绝，界面不变；只有可无损修正的小错以警告形式应用（PROTOCOL.md 第 9 节）。
- **主页面**：没有 `eval`、没有内联脚本、没有 style 属性；文字一律 `textContent`；Markdown 不渲染 HTML；表达式和数学式由自己的解释器求值。
- **CSP**：按页面类型生成（`src/app/csp.ts`），构建写进每个 HTML。`examples/language` 的聊天页（2026-12-10 实际构建）：

  ```text
  default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'none'; font-src 'self'; img-src 'self' data: https:; media-src 'self' blob: https:; connect-src 'self' https://relay.webacp.dev wss://relay.webacp.dev https://sub3.dev; frame-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'
  ```

  落地页：`default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'`。widget 宿主页允许内联脚本和 `eval`，但 `connect-src 'none'`。
- **widget 沙箱**：`<iframe sandbox="allow-scripts">`（不透明 origin）、28 项 Permissions-Policy 功能全部拒绝、两层 CSP（静态基础层 + 运行前插入的收窄层，只含人批准的 origin，默认为空）、没有网络（批准外部域名只允许加载资源，永远不允许 fetch/XHR/WebSocket）、内置库由父页面交付、删除 WebRTC、防资源提示与声明式 shadow root、所有消息校验并限速。
- **能力与确认**：agent 只能调用注册过的能力；配置里的 `confirm` 优先于 agent 的文字；电脑上的命令和写文件由页面逐次询问。
- **连接**：Ed25519 签名的连接 URL；X25519 + HKDF + AES-256-GCM 端到端加密（帧号防重放）；relay 给的设备列表逐台核对 id 与公钥。
- **只在客户端执行**：sub3 门槛、确认框、`allowedOrigins`、工具开关、widget 同意、频率限制。需要保护的东西放在服务器上。
- **秘密**：应用目录会被原样发布，不要放任何秘密；sub3 令牌在 localStorage。

## 9. 性能与体积

**启动（本地优先）**：`index.html` 自带页面骨架，`/app/boot.js` 在首次绘制前设置外观（不闪烁）；`app.json` 用本浏览器上次的副本立即启动、后台刷新（变了就重新加载一次）；门槛按本地会话决定、后台核实；上一个对话先从 IndexedDB 显示，再连接电脑。`tests/e2e.ts` 在每个网络请求加 1.5 秒延迟时断言：DOMContentLoaded 后 300 ms 内显示本地对话副本，页头显示“连接中…”，从不空白。加载中的各种状态有截图脚本 `tests/loading-shots.ts`。

**长对话**：线程只渲染最近 60 项或最近 15 轮（取较多者），向上滚动时每次补 60 项且不移动可见内容；离视口远的条目用 `content-visibility: auto`（最后 5 项、流式中、有焦点、正在朗读的除外）。引擎保留整个对话，窗口外的块仍接收补丁。`bun tests/perf-thread.ts`（`--cpu 4` 模拟慢 CPU，`--json` 输出原始数据）在无头 Chrome 里打开一个合成的 2 000 项对话，分别测“都不用 / 只用 content-visibility / 只用窗口 / 两者”，输出打开时间、交互时间、DOM 节点数、滚动帧时间、内存和流式每块耗时；本文没有收录它的数字（运行它需要独占 Chrome），请运行脚本获取。

**体积**（`bun scripts/build.ts examples/language` 打印的摘要，2026-12-10 21:01 CST 构建；“first load” 是 `app/index.html` 直接引用的文件，含 `modulepreload`；另一项减少入口体积的工作当时正在进行，数字和分块会变）：

```text
Sizes:
  first load CSS   27.0 KB gzip (152.2 KB)  app/assets/index-60xx7rtd.css
  first load JS   198.4 KB gzip (570.2 KB)  app/assets/index-zwa7215k.js
  first load JS    41.2 KB gzip (98.8 KB)  app/assets/markdown-it-971mqhxy.js
  on demand    92 chunks, 1267.7 KB gzip (4266.7 KB)
  vendor       pq.js 46.2 KB, eth.js 47.4 KB, katex.js 336.8 KB, identicon.js 32.1 KB, three.js 207.0 KB, d3.js 94.8 KB, matter.js 27.4 KB, crypto.js 31.4 KB, zip.js 2.5 KB, webauthn.js 37.2 KB (gzip; widgets only)
```

上面是那次的摘要。之后的拆分完成后（2026-12-10 晚），入口 JS 约 **150 KB gzip**（433.6 KB，2026-12-11），`tests/bundle.test.ts` 的预算是 250 KB（所有者 2026-12-11 定，留有余量）；权限卡片、设备卡片、打开的文件与更新卡片、语音消息行和工具行的 diff 是按需块（第一次出现时加载，期间是一个空行）。

**什么时候加载什么**：

| 何时 | 加载 |
| --- | --- |
| 首次打开 `/app/` | `boot.js`、一个 CSS、入口 JS（聊天引擎与界面、协议与非懒组件、155 个图标、英文界面文字）和预加载的 markdown-it 块 |
| 页面语言是中文 | 中文界面文字块（`src/i18n/i18n-zh.ts`） |
| 第一次出现公式 | KaTeX + texmath + 字体 |
| 第一次出现代码块 | highlight.js 及语言 |
| 第一次出现示意图 | mermaid |
| 第一次出现某个懒组件 | 图形（chart/graph）、媒体、码（qrcode/lumencode，Lumen 播放器再单独一块）、widget/model 的实现 |
| 第一次出现 identicon | Nimiq identicon 库 |
| 打开扫码器 | 扫码对话框、jsQR（无 `BarcodeDetector` 时）、Lumen 接收 worker |
| agent 读 `ui_guide` 主题 | `rich`、`figures`、`codes`、`widget`、`libs` 的长文本 |
| widget 调 `genui.lib(name)` | `/vendor/<name>.js`（页面内存缓存，交给沙箱） |

## 10. 目录结构与开发约定

```text
scripts/                       build.ts（构建）、dev.ts（开发服务器）、preview.ts（生产预览）
index.html                     聊天页的 HTML 外壳（骨架 + 入口）
site/                          落地页与文档：schema.ts（site.json 校验）、render.ts（renderSite）、markdown.ts、sections.ts、layout.ts、site.css
src/
  app/                         页面这一层：main.ts（启动：配置 → 主题 → 存储 → 账号门槛 → 聊天引擎 → 界面）、boot.ts（首屏前的外观脚本）、
                               config.ts（app.json 校验与 sub3 环境）、csp.ts（CSP）、package.ts（应用包清单）、sw.ts + push-message.ts（Service Worker 与通知文字）
  core/                        GenUI 运行时（不认识聊天页）：protocol.ts（协议类型、LIMITS、校验）、store.ts（状态与表达式求值）、
                               calc.ts + mathexpr.ts（calc 表达式；安全的数学解析器）、document.ts（文档模型与原子补丁）、actions.ts（动作执行）、
                               registry.ts（组件注册、参考文本、懒加载）、renderer.ts（模型 → DOM）、runtime.ts（单文档运行时）、
                               surfaces.ts + delta.ts（多文档管理；状态差量）、transport.ts（与 agent 协议的边界）、guides.ts（guide 主题）
  components/                  组件（*-impl.ts 是懒加载的实现，*-guide.ts 是按需的主题文本）
  rich/                        富文本：rich.ts（入口）、Markdown、数学、高亮、mermaid、内联块、rich 主题
  chat/                        聊天引擎（无 DOM）：hub、conversation、tools、record、voice…
  chat-ui/                     聊天页视图：app、sidebar、thread、composer、items/…
  account/                     sub3 账号：account.ts（门槛与 account.* 能力）、account-plans.ts（方案界面，按需块）、
                               account-link.ts（引擎看到的账号）；sub3 客户端（无界面）在共用的 ../clients/ts/sub3.ts
  i18n/                        界面文字：i18n.ts（英文与 t()）、i18n-more.ts（只有按需视图读的英文）、i18n-zh.ts（中文表，按需块）
  icons/                       icons.ts（Lucide 图标与 ICON_NAMES、入口用到的图形）、icons-catalogue.ts（其余图形，按需块）
  styles/                      styles.css 只 @import 各领域 CSS：theme、rich、figures、widget、codes、chat、identity；theme.ts（品牌色 → 设计变量）
  widget/                      widget：页面一侧（card、frame、manager…）与沙箱宿主（widget-host.html + widget-host.ts、widget-kit.css）
  vendor/                      沙箱库入口（*.entry.ts）与 VENDOR_LIBS
  algo/                        沙箱库实现：eth、crypto、pq、webauthn、zip、identicon，libs 主题
  scan/                        二维码与 Lumen Code：scan.ts（扫码能力入口）、扫码器（对话框、摄像头、静态图识别、worker）、qr.ts（二维码编码器）
  lumen/                       Lumen Code（上游 JS 原样 + 自己的封装）
  browser-key.ts  program-secret.ts   浏览器密钥、程序密钥字符串（WebACP 线路层：配对、签名、加密、连接，在共用的 ../clients/ts/）
  signal.ts  storage.ts  fingerprint.ts   各层共用的基础：signal / computed / effect；IndexedDB 与 localStorage；文本的短名
headless/                      程序密钥的客户端库（client.ts）和命令行（cli.ts）；不进应用的包，src/ 不引用它
tests/                         单元测试、浏览器测试页、运行脚本、假 relay / 假 sub3、夹具
tools/                         评测与调试工具（silero、vad-eval）
examples/                      readback、language、memory、marketing 四个应用目录
docs/                          本文的几篇参考（app-config、security、programs、voice-interruption）；设备一侧的说明在仓库根目录的 docs/notes/
```

**约定**：

- **视图模式**（`src/chat-ui/app.ts` 开头）：视图是 `createX(ctx, …) → {el, dispose}`，用 `dom.ts` 的辅助函数构建一次 DOM（文字只经 `textContent`），用 `signal.ts` 的 `effect` 保持更新，收集在 `Scope` 里由 `dispose()` 撤销；`.get()` 订阅，`.peek()` 不订阅；线程条目是 `items/*.ts` 里的工厂，线程按 id 和对象身份做差异，只调用变化条目的 `update`；页面级服务（toast、确认、图片查看器、设置）来自 `Ctx`，视图不碰全局。
- **不要从快速变化的 signal 重建带按钮的子树**：在按下和抬起之间被替换的按钮收不到点击（输入框的排队行、语音条、文件夹列表都按键做局部修补）。`tests/views-run.ts`、`voice-run.ts` 用真实指针检查这一点。
- **CSS**：`src/styles/styles.css` 只 `@import` 各领域文件；只改自己领域的文件；构建合并成一个带哈希的 CSS。
- **新组件**：在 `src/components/` 的某个组里写 `ComponentDef`（`type`、`summary`、`children`、`props`）。DOM 实现要么直接给 `create` + `update`，要么给 `load()`（只限叶子组件）和可选的 `skeleton(props)`；实现放在 `*-impl.ts` 里用 `import()` 加载。属性规格同时驱动校验、渲染和给 agent 的参考文本。常用组件要进 `registry.ts` 的 `EVERYDAY` 或 `SPECIAL` 列表（`tests/guide.test.ts` 检查）。
- **guide 主题**：`registerGuide(topic, title, () => import(…))`，长文本按需下载。
- **沙箱库**：新增 `src/vendor/<name>.entry.ts`（打包为单个 IIFE，不能引入 CSS 或资源，把 API 赋给 `globalThis.GenUILib[name]`），并在 `src/vendor/index.ts` 的 `VENDOR_LIBS` 里登记一行摘要；`tests/algo-guide.test.ts` 保证登记、`libs` 主题和打包一致。
- **浏览器测试页**：每个领域一对 `tests/browser-<area>.html` + `.ts`，用 `tests/harness.ts` 的 `test`/`assert`/`equal`/`until`/`mount`；`bun run test:browser <area>` 单独运行。展示文档放在 `tests/docs/<name>.json`（`bun test` 校验），用 `tests/demo.html?doc=<name>` 查看或 `--shot` 截图。
- **改了扫码 worker 或 `src/lumen/`**：运行 `bun src/scan/build-worker.ts` 重新生成 `worker.gen.js`（`tests/lumen.test.ts` 在它过期时失败）。不要编辑 `src/lumen/*.js`。
- **CSP** 只在 `src/app/csp.ts` 改；页面不能自己写 CSP。

## 11. 测试

聊天单测在每个文件调用一次 `tests/chat-fixture.ts` 的 `chatFixture()`。默认等会话就绪，只需设备信息时传 `'online'`。账户测试的 `accountFixture()` 逆序还原模拟 DOM。视图、语音和跟读的 Chrome 脚本共用 `tests/chat-browser-runner.ts`，各自保留输入节奏、失败诊断和启动参数。图片、音频和视频的属性只在 `src/components/media-spec.ts` 定义，`tests/lazy.test.ts` 检查播放器和注册表的一致性。

切换 agent 后继续同一会话（`dc626b3`）由 `chat-hub.test.ts` 的 `another agent` 和 `chat-history.test.ts` 的 `from the device record` 检查，覆盖按序重放各段和侧栏合并。提案审批（`bc82ab2`）在 GenUI 只涉及 0.3–0.7 设备。`a legacy guide proposal waits for the person` 检查用户决定前不回复，批准或拒绝均不替用户发起一轮对话。设备上的 agent 如何执行规则不在此测试范围内。

| 命令 | 内容 | 需要 |
| --- | --- | --- |
| `bun test` | 56 个文件、1 029 个测试（2026-12-12）：程序密钥（`program-keys`、`program-secret`、`headless`、`headless-cli`）、协议、文档、状态、动作、运行时、多文档、差量、calc/数学解析、配置与示例、存储、signal、主题、WebACP 线路层、sub3（假 sub3）、聊天引擎（假 relay + 假设备 + 脚本 agent，进程内：账号、终端、生命周期、记录、启动、上下文、历史）、语音（对齐、排序、朗读进度、控制器）、二维码编解码、扫码静态图、Lumen、沙箱库（已发布向量）、站点渲染、guide 体积与充分性、懒加载、线程的折叠规则（`chat-fold`） | Bun |
| `bun run typecheck` | `tsc --noEmit -p .`，范围 `src/`、`site/` 与 `headless/`（不含 `tests/` 和根目录脚本） | — |
| `bun run test:browser [area…]` | 构建每个 `tests/browser*.html`（core、rich、figures、widget、codes、chat、chat-ui、csp、lazy、algo 及 `browser.html`），在 48600–48699 的空闲端口上提供，无头 Chrome 逐页等待 `#result`，打印 PASS/FAIL。`--serve` 只提供页面；`--shot <doc> --out x.png` 截图；`--ports a-b` 换端口范围 | Chrome |
| `bun run e2e` | 构建示例站点，启动假 relay + 假设备 + 脚本 agent、假 sub3：登录 → 配对 → 加密连接 → 富回复 → 块里的提交只由补丁回答（线程不变）→ `speak` 朗读（不加条目、不发给 agent）→ 需要新内容的操作（一行来源 + 内容）→ 权限卡片 → 排队 → 刷新接回同一 agent → 离线副本 → 两个浏览器（记录重建）→ 账号连接与两个 sub3 环境 → 两个终端同一 agent（新设备模式）→ 订阅门槛与结账；全程检查无 CSP 违规、未捕获异常和控制台错误。WebACP 0.8 设备上的语音消息与语音对话说明、设置里没有朗读来源行和 relay 行、没有 goals / speak / speech/warm 帧；第二个浏览器重建同样的折叠；`agent.relays` 构建（CSP、设置、拒绝其他 relay 的邀请链接）。端口 48420–48434，临时文件在 `$E2E_TMP` | Chrome |
| `bun tests/browser-widget-run.ts` | widget 沙箱的完整逃逸矩阵（第 8 节）。端口 48740–48759 | Chrome |
| `bun tests/views-run.ts [--shots dir] [--only word]` | 用真实 CDP 输入（按下 → 若干帧 → 抬起）检查文件夹选择器、图片查看器、设备卡片、语音条、Lumen 对话框、更新与安装卡片、块里的朗读控件（朗读中、回复流式输出时按下 → 若干帧 → 抬起；再按停止；自然结束）、390/320 px 手机布局。端口 48870/48871 | Chrome（假摄像头、麦克风） |
| `bun tests/programs-run.ts [--shots dir]` | 程序密钥的界面，真实 CDP 输入：设置 → 程序 → 对话框；键盘填表（有效期用方向键）；“生成”在点击之内打开 sub3 窗口（替身）；密钥只显示一次、可选中、复制、警告，“完成”和关闭对话框都把它从页面清掉；列表；本进程里的 headless 客户端（无 Origin）与页面看到同样的对话；吊销（含确认，取消不吊销）后程序立即被断开；已到期显示“移除”；深色与中文。端口 48876（页面）、48877（DevTools）、48878（假 relay） | Chrome |
| `bun tests/voice-run.ts [--shots dir]` | 输入框语音条、语音消息（真实录音路径、WAV 到达设备、麦克风释放）、语音对话条。端口 48860/48861 | Chrome（假麦克风） |
| `bun tests/vad-run.ts` | Silero VAD 在真实 Chrome 里：应用的 CSP 下加载 worklet 和权重、每 32 ms 一个结果、推理耗时、说话 / 安静 / 键盘敲击各段的判断（假麦克风播放 `tests/fixtures/silero-ref.json` 的音频）。端口 48870/48871 | Chrome |
| `sh tools/vad-eval/fetch.sh <dir>`，再 `bun tools/vad-eval/{features,sim,barge}.ts <dir>` | 语音判断的评测（docs/voice-interruption.md §4.7）：真人录音、慢速带停顿的中英文、35 类真实噪声，逐帧重放控制器，统计丢字、开头漏判、噪声误发、打断漏判 / 误打断。语料下载到 `<dir>`（约 130 MB，ESC-50 仅限评测，不进仓库） | curl、ffmpeg；慢速语音要 macOS |
| `bun tools/vad-eval/room.ts <dir>` | 在本机扬声器和麦克风上闭环测插话：网页跑应用的麦克风、人声判断和打断检测，AI 声音被压低或停下；`afplay` 在 Chrome 之外播放 12 段插话的人声（正常和轻声开口）。统计成功率、从开口到 AI 停下的时间、误打断。会出声，约 2 分钟。`VOLUME=0.5` 让 AI 声音小一半 | macOS、Chrome |
| `bun tools/vad-eval/call-room.ts <dir> <webacp> <webacp 源码> <语音模型目录>` | 真机测通话（../docs/notes/voice-call.md）：网页只当话筒和喇叭，打了通话补丁的 webacp 判断、识别，再把一个替身 agent 的长回复从本机扬声器念出来；`afplay` 先问一句，然后在每个回复念到几秒时插话。统计插话后多久停下、识别出的话，以及只有电脑在念时有没有被误压低、误打断、误判成有人说话。会出声，约 3 分钟。需要本地 relay | macOS、Chrome、打过补丁的 webacp |
| `bun tests/voice-read-run.ts [--shots dir]` | 朗读：逐词高亮与音频时间一致、暂停、上一句 / 下一句、循环、倍速、跟随滚动、流式时朗读；浏览器声音路径（真实声音列表 + 替身 `speechSynthesis`）。端口 48865/48866 | Chrome |
| `bun tests/site-run.ts [--og]` | 四个示例的落地页：在真实 CSP 下把首屏卡片从头玩到尾，中英、桌面与手机；`--og` 用真实页面重画 `examples/*/og.<lang>.png` | Chrome |
| `bun tests/perf-thread.ts [--cpu 4] [--json]` | 长对话性能（第 9 节）。端口 48880–48899 | Chrome |
| `bun tests/loading-shots.ts --out dir` | 加载状态截图（浅色 / 深色、桌面 / 手机） | Chrome |
| `bun tests/context-budget.ts` | GenUI 放进 agent 上下文的字符数，新旧格式对比（无浏览器） | Bun |
| `bun tests/assets/make-assets.ts`、`make-glb.ts` | 重新生成媒体夹具（需要 ffmpeg）和测试用 .glb | — |

- Chrome 路径默认 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，用环境变量 `CHROME` 覆盖。每个运行器用全新的配置目录启动 Chrome。
- **规则**：脚本只停止自己启动的进程（Chrome 按自己记录的 PID），删除自己的临时目录；**永远不要按端口或进程名杀进程**。
- `bun test` 的 `voice-align` 测试会打印合成片段上的对齐误差。

## 12. 已验证与未验证

仓库里**没有记录**所有者的任何人工确认（没有测试日志、截图记录或检查表）；下表只按仓库里的证据区分。

| 内容 | 验证方式 | 说明 |
| --- | --- | --- |
| 协议校验、补丁原子性、表达式、calc、差量、限制 | 单元测试 | — |
| 组件渲染、富文本、图形、码、懒加载、CSP 下的 Mermaid | 真实无头 Chrome（`test:browser`） | 只有 Chrome |
| widget 沙箱隔离与加固 | 真实无头 Chrome + 本地网络探针（`browser-widget-run.ts`） | 自动只跑 Chrome；WebKit 和 Firefox 在 2026-12-22 手工跑过同一矩阵（`security.md` 第 8 节） |
| 聊天引擎（配对、加密、会话、排队、记录重建、多终端、账号、吊销、生命周期） | 单元测试 + e2e，对手是 `tests/fake-relay.ts` 的假 relay 和假设备 | 假设备按作者对 WebACP 协议的理解编写 |
| sub3 登录、方案、结账、门槛 | 单元测试 + e2e，对手是 `tests/fake-sub3.ts`（真实 EdDSA 令牌） | 不涉及钱包、链和资金 |
| 语音录制、朗读高亮、真实指针交互 | 真实 Chrome 的假摄像头 / 假麦克风 / 生成的音频 | — |
| 二维码编码 | 每个版本与 ecc 与 jsQR 往返 | — |
| Lumen Code | 发送 → 渲染为 RGBA →（退化）→ 接收的进程内往返 | 没有摄像头 |
| 程序密钥（生成、列表、吊销、密钥字符串、headless 客户端与 CLI、程序频道） | 单元测试（`program-keys`、`program-secret`、`headless`、`headless-cli`、`sub3` 里的 program grant）+ `tests/programs-run.ts`（真实 Chrome、真实 WebSocket，程序一侧是 Bun 的 WebSocket） | 对手是假 relay / 假设备 / sub3 替身，按本仓库对合约的理解编写；CLI 另在 Node 22.22.3 上对假 relay 跑过 `whoami`、`info`、`new`、`list --json`（一次性脚本，不在测试里） |
| 应用包（清单、安装、升级、索引） | 单元测试（`package`，含一次示例构建） | 对手是假设备的 `workspace/write` 和 `file/read`；真实设备没有试过 |
| 定时任务与通知（任务的增删改、三种通知、agent 的三个工具、推送订阅与密钥、通知文字） | 单元测试（`tasks`）；手工在真实 Chrome 里对着 `preview --fake-agent` 走过一遍：应用提供的任务 → 确认 → 现在运行 → 结果提示与列表标记；Service Worker 在页面的 CSP 下注册并激活 | 对手是假设备；浏览器的推送订阅没有试成（自动化的 Chrome 拒绝通知权限） |
| 应用包安装、定时任务、三种通知，在**真实设备**上 | 2026-12-15 手工跑了一遍：打了补丁的 webacp（独立的设置目录）+ 本地 relay + 生产构建的页面 + 真实的 Claude Code；过程和结果见 `../docs/notes/tasks-push.md` 第 8 节；设备补丁加上“关住”之后又跑了一个任务确认它（第 9 节）；关页推送用授予了通知权限的 Chrome 真实送达过：测试消息和一次任务结果（第 10 节） | 只有 Claude Code、macOS、一次性任务和“现在运行”；推送只试了 Chrome |

**未验证**（仓库里没有证据）：

- 真实 relay、真实 WebACP 设备和真实 agent（Claude Code、Codex、goose…）组成的完整链路；
- 真实 sub3 登录、结账与 `/v1/access`；用真实钱包的账号连接；智能合约钱包（ERC-6492 / ERC-1271）登录与授权；
- 真实的 WebACP 0.8.0 / 0.9.0 设备：语音消息存成文件后 agent 的转写、目标方法的 -32601、`_webacp/update` 到 0.9.0、`workspace/setup` 的规矩怎样到达 agent、0.9 的分段读文件和对存着密钥的文件的拒绝（假设备按协议文本和源码模拟，见第 13.2 节）；
- 多个终端连同一 agent、设备端队列、设备保存标题、带词时间的朗读——0.11.0 起设备提供（第 13.3 节），没有和真实设备连起来测过；
- 真实麦克风、摄像头、手机；真实语音引擎的词时间精度；声音质量（没有人耳评估）；
- Android；桌面版 Safari 这个应用本身；真 iPhone。自动测试只用 Chrome。2026-12-22 用现有测试的副本手工跑过一遍别的引擎（一次性，不在测试里）：
  - Playwright 的 WebKit 27.2 和 Firefox 159：组件页、落地页（各 322 项）、e2e（Firefox 53/53；WebKit 46/47，差的是没有假麦克风的语音消息）；
  - Firefox 155 应用本身：死循环的 widget 和重新打开；
  - iOS 26.2 模拟器里的 Safari：Readback 对着脚本 agent 从配对到答卡片、每个面板、刷新后恢复；
  - 没有试：这些浏览器里的通话、麦克风、摄像头、扫码、推送通知；
- 屏幕到摄像头的 Lumen Code 实际传输与速率；
- 在真实静态托管上部署（`preview` 只模拟）；
- `tests/perf-thread.ts` 的数字（本文未收录）；
- **关页通知没有覆盖到的**：只在 Chrome（FCM）上真实送达过（`../docs/notes/tasks-push.md` 第 10 节）；Firefox、Safari、iOS 主屏幕应用、Edge 没有试；通知被点击后打开对话只在代码和单元测试里；页面在后台时的系统通知也只在单元测试里；
- **定时任务在真实设备上没有覆盖到的**：每日任务按时间触发、间隔任务、补跑、电脑睡眠；Claude Code 以外的 agent；Windows 和 Linux（`../docs/notes/tasks-push.md` 第 8 节末尾）；
- **应用包**：在真实设备上只装过一次（macOS），升级（只写变化的文件）和 Windows 路径只有单元测试；
- **程序密钥的一切真实环节**：真实设备上的 `_webacp/account/keys/add`、程序频道、首次使用的通知（设备 0.11.0 起，见 `../docs/notes/program-keys.md`；它自己的单元测试通过，但没有和本仓库的页面、程序连起来跑过）；真实 sub3 的 `use=program-<设备 id>` 登录消息（已在 sub3 仓库的工作区里实现，未部署；本仓库只有替身，`tests/programs-run.ts` 里的“sub3 弹窗”是一个空白窗口加测试钱包签名，`../clients/ts/sub3.ts` 的弹窗处理只在单元测试里用假窗口验证过）；真实 relay 对没有 Origin 的程序配对的登记、设备签名的注销和对带 Origin 连接的拒绝（假 relay 按 webacp-relay 源码写成，没对照运行中的 relay）；可选的 relay 改动（电脑离线时被吊销的钥匙）不存在；Safari / Firefox 的弹窗拦截与 Ed25519 可导出密钥；Node 只验证了 22.22.3（需 `--experimental-transform-types`），没有验证 Node 的其他版本、Deno 或其他 WebSocket 库是否发送 `Origin`；Windows 上密钥文件的权限不检查。

## 13. 需要 WebACP 配合的部分

页面按 **WebACP 0.9.0** 编写（2026-12-11 发布，标签 `v0.9.0` = `a22fbb4`；0.9.0 只改了 `_webacp/file/read`，见 13.1；其余部分 0.8.0 = `311ec6a` 起没有变，代码注释中的 `§` 指 0.8.0 / 0.9.0 的 `docs/PROTOCOL.md`）。设备会自己更新（启动 1 分钟后、之后每 6 小时，§3.10）；此外，页面连上一台低于 0.9.0、能自更新（≥ 0.1.2）的设备时，在空闲时请它立即更新一次（`LATEST`，`src/chat/conversation.ts`；`_webacp/update` 安装最新发布版，别的页面的 agent 在运行时设备回答 -32001，页面不提示，等设备自己更新）。

### 13.1 在已发布的 0.9.0 设备上可用的

| 功能 | 协议 |
| --- | --- |
| 配对码、二维码邀请、账号连接（`/v1/devices`、令牌、e2e offer 中的授权、吊销、4003/4005、`_webacp/account`） | §2.2–§2.8（账号自 0.4） |
| 端到端加密 | §2.5 |
| 启动 agent、会话、提示、取消、权限请求、页面工具 | §3.2–§3.6 |
| 刷新后接回本标签页的 agent（`_webacp/resume`，保留 5 分钟） | §3.7 |
| 共享目录、浏览、新建目录 | §3.9 |
| 应用自己的目录、对话记录（列表在连接时读取一次）、`session/load` 或从记录重建 | §3.11 |
| 应用的领域说明作为应用目录的规矩（`_webacp/workspace/setup`，0.3.13 起；见下） | §3.11 |
| 打开 agent 提到的文件（`_webacp/file/read`）；0.9 起大文件分段读、存着密码或钥匙的文件被拒（见下） | §3.12 |
| 请设备自更新（`_webacp/update`） | §3.10 |
| 语音消息：页面把录音作为 `audio` 块发出；agent 不收音频时设备把它存成文件，请 agent 用电脑上的工具转写（没有就装一个）。气泡下显示“由 agent 在你的电脑上转写”，没有“正在转写…” | §3.4、§3.8 |
| 朗读：只用浏览器的 `speechSynthesis` | §3.8 |

**打开 agent 提到的文件**（`src/chat/file-open.ts`，一个单独的块，第一次点击时加载）。先整个读（`preview`，≤ 2 MB）：小图片和文本显示在对话里，音频和视频在对话里播放（`blob:`，应用的 CSP 的 `media-src` 允许），其他下载。设备的每种拒绝各有一句话（中英文）：没有这个方法（-32601，请更新 webacp）；**可能存着密码或钥匙的文件**（0.9 起 -32001：`.env`、SSH 钥匙、`*.pem`、`credentials.json` 等，名单见 0.9.0 的 §3.12；说明电脑从不发送这类文件，不重试）；不在共享文件夹里、没有这个文件、是文件夹（都是 -32602，按设备的英文原因区分）；太大。**太大**时：0.9+ 的设备先问一次大小（`length: 0`），再按 1 MiB 一段读（`offset`），对话里一张卡片显示进度和“取消”；每段到了就并进同一个 Blob 再丢掉，不保留两份；读完音频视频在卡片里播放（可保存），其他下载；读的途中文件的大小或修改时间变了就停下并说明。超过 256 MiB 不读，卡片说明在这个页面里放不下、请在电脑上打开。0.9 以前的设备不认识 `offset`（会当成整个读），所以照旧拒绝，只是说明换成“更新到 0.9 可以打开更大的文件”。卡片只在这个页面打开期间有效（`blob:` 地址），刷新后不保留。

**领域说明交给电脑**（`src/chat/instructions.ts` `deviceRules`，`conversation.ts` `#register`）。设备的做法（0.8.0 源码核对过：`workspace/app.rs`、`workspace/mod.rs`、`channel.rs` `session_setup`、`run.rs` `send_from_page`、`mcp.rs` `initialize`）：

- 规矩存在应用目录的 `.webacp/setup.json`，这台电脑上同一 origin 的所有浏览器共用，后调用的覆盖先调用的；没有读回它的方法（`_webacp/file/read` 能读应用目录里的这个文件，但那不是为此设的接口，页面不用）。每次调用整体替换 `rules` 和 `upkeep`（不传就清空）；有一项不合要求时什么都不写（-32602）；`rules` ≤ 16 000 个码点。
- 设备在每个会话**建立时**（`session/new`、`session/load`、`session/resume`、`session/fork`）读一次规矩：会话的 `cwd`（解析后）在应用目录里时，把目录的基本规矩加上 `The app's own rules for this folder:` 和 `rules` 放进这个会话**下一条**提示的最前面（`<webacp-context>`，不进记录），同时作为 `webacp` MCP 服务说明的开头（agent 连上 MCP 服务时读取，后面接页面注册的说明）；在别的目录时只说应用的数据放在哪里，不带 `rules`。
- 所以：`session/load` 接回的旧对话在下一条提示里会再收到**当前**的规矩；规矩改了以后，已经在进行的会话不会收到新的，下次建立会话（新建或接回）才会；`_webacp/resume` 接回停着的 agent 不建立会话，不注入；换 agent 接着聊（`continues`）是一个新会话，照样注入，交接的旧对话放在它后面。读 MCP 说明的 agent（Claude Code）因此在 MCP 说明和第一条提示里各看到一次规矩，这是设备自己的做法；Codex 不读 MCP 说明，只看到第一条提示里的一次。后台的记忆整理不收到 `rules`（只有 `upkeep`）。

页面的做法：

- 每次开会话（新建、`session/load`、接回、attach）之前、注册工具之前，问一次这台电脑：版本 ≥ 0.3.13 才调用，只传 `rules`（页面没有 `upkeep` 和 `files`；不传 `upkeep` 会把它清空，这对这些应用正好）。这个浏览器上次交给这台电脑的就是同样的文字时不再发送（按电脑记一个指纹，在本地偏好里）；电脑还没有应用目录时重新发送。回答 -32601 时记下，这台电脑在版本不变时不再询问。说明超过 16 000 个码点时不调用（构建时 `configWarnings` 也会提示；现在 `agent.instructions` 本身限 8000 字符，所以不会出现）。每次页面加载、每台电脑每个版本最多问一次。
- **只有**这台电脑持有这份文字，**并且**会话的 `cwd` 与 `_webacp/info` 的 `workspace` 完全相同时，页面在注册的 `instructions` 和第一条提示的 `<genui-guide>` 里都不带领域说明（`ConversationImpl.domainOnDevice`）。应用目录的子目录、别的目录、更早的设备、调用失败都照旧由页面带（子目录里设备其实也会带，此时 agent 收到两份）。GenUI 指南和工具说明总是由页面带。
- 注册的说明可以按会话决定：聊天页每个对话有自己的连接和 agent 进程，每次建立会话之前都在同一连接上先注册；设备在 agent 连上 MCP 服务时才组合说明（页面注册的 + 设备的目录规矩），所以注册时的选择正好对应随后建立的那个会话。工具开关改变时，每个对话按自己的选择重新注册。
- 不能防的：同一 origin 的另一个浏览器（例如旧版本的页面）在这之后送了别的规矩，或 agent 改了 `.webacp/setup.json`，页面不知道，仍以为电脑上是自己的文字。

### 13.2 0.5–0.9 删除或改变的，以及页面怎么做

| 版本 | 变化 | 页面 |
| --- | --- | --- |
| 0.7 | 设备不再有语音：`_webacp/info` 的 `speech.engine` 总是 `null`；`_webacp/speak` 回答 -32002；`_webacp/speech/warm` 回答 `{warming: false}`；`_webacp/voice/transcript` 不再发送 | 朗读只用浏览器的声音，设置里没有“电脑的语音”（只对 0.7 以前、有引擎的设备显示这个选择）；不再预热；设备意外回答 -32002 时安静地改用浏览器的声音（`src/chat/device-voice.ts`、`conversation.ts` `tuneSpeaker`） |
| 0.7 | 没有转写，所以**语音对话不可用**：每一轮都要等 agent 运行（必要时安装）转写程序，而语音对话会替人“允许一次”权限请求 | 点语音对话时不开始，对话里说明原因（“需要语音识别，而 {电脑} 上的 WebACP 从 0.7 起不再提供；语音消息仍可使用”）。agent 自己收音频（`promptCapabilities.audio`）时照常可用 |
| 0.8 | 内置目标循环删除：`_webacp/goals`、`_webacp/proposals`、`_webacp/proposals/answer` 回答 -32601；设备不再建 `goals/`、`business/`、`proposals/`，不再注入那套规矩 | 侧栏的目标与提案只对 0.3–0.7 的设备读取；0.8 设备上不调用、不显示、不报错；意外得到 -32601 时对那台电脑不再调用 |
| 0.8 | 新增 `_webacp/workspace/write`（应用写自己目录里的文本文件） | 未使用 |
| 0.9 | `_webacp/file/read` 可以分段读任意大小的文件（`offset`、`length` ≤ 1 MiB，`length: 0` 只问大小），结果多了 `modified`；存着密码或钥匙的文件一律回答 -32001 | 大文件在 0.9+ 上分段读（进度、取消、≤ 256 MiB）；拒绝各有说明（13.1） |
| 0.5 / 0.6 | `_webacp/manage/*`（装 agent、登录、Key、终端、重启）只给官方控制台 `https://webacp.dev`；`_webacp/info` 多了 `manage` | 未使用；别的 origin 调用得到 -32001 |
| 0.6 | 不再内置 Cursor；OpenCode、goose 像 Codex 一样从会询问的权限模式开始 | 去掉了 Cursor 的安装说明（`src/chat/agents.ts`）；权限卡片照常 |

`tests/fake-relay.ts` 的设备默认就是 0.9.0（单元测试和 `--fake-agent`）；`chatAgent(world, {version})` 可以模拟更早的版本（语音在 0.7 以前、目标循环在 0.3–0.7、`workspace/write` 从 0.8 起、分段读文件和拒绝存着密钥的文件从 0.9 起）。假设备按作者对协议文本的理解编写，没有对照过真实设备；其中 `workspace/setup`（校验、按应用目录保存）和会话建立时的 `<webacp-context>` / MCP 说明（`ChatAgentState.seen`、`instructions`）照 0.8.0 的源码写成，同样没有对照运行中的设备；`file/read`（分段、`modified`、错误码和原因文字、`holdsSecrets` 名单）照 0.9.0 的 `channel.rs` 写成。

### 13.3 0.11.0 起才有的

以下功能从 WebACP 0.11.0 起才有（说明见 `../docs/notes/`）。页面靠 `_webacp/info.features` 含 `"terminals"` 检测，更早的设备上走右列的行为：

| 功能 | 在发布版（0.9.0）上 |
| --- | --- |
| 多个终端连同一 agent（`_webacp/attach`、`_webacp/terminals`、`_webacp/tools/called` 镜像、`_webacp/detached`、`_webacp/turn_started` / `turn_ended` / `answered`、`x-webacp-person` 让 `ui_ask` 发给每一端） | 每个浏览器启动自己的 agent；打开别处的对话用 `session/load` 或从记录重建 |
| 设备端队列（`_webacp/queue`、`queue/send_now`、`queue/remove`） | 队列在页面里，各浏览器各自 |
| 标题保存在设备上（`_webacp/conversations/rename`） | 调用一次得到 -32601 后不再调用；标题从记录推导，每个浏览器各自缓存 |
| 列表变化通知（`_webacp/conversations` 带 `watch: true`，`_webacp/conversations/changed`） | 连接时读取一次 |
| 更长的保留时间（`limits.parkSeconds`、`terminals`、`queued`） | 默认 300 秒 |
| 上下文标记（提示块的 `_meta.webacp.context = true`：设备不用它们命名、记忆、交接） | 页面照样加上；0.8.0 不认识它，原样转给 agent；页面读记录时仍按标记和文字剥离 |

朗读的词时间（`_webacp/speak` 返回 `words`）原本也在这份补丁里；0.7 起设备不再朗读，它已没有意义。

移植到 0.9.0 的版本新加或明确了几件事，页面相应处理：没有加密的页面接不上有过端到端加密页面的 agent（`_webacp/attach` 回 -32004），页面当作“没有 agent 可接”，自己 `session/load`，不报错；`_webacp/resume` 带上和 attach 一样的 `label`；别的浏览器那一轮失败时（`turn_ended.error`）这里像自己的失败一样显示错误；别的浏览器发的语音消息（设备换成了“saved at …”的说明）显示为语音行和“由 agent 在你的电脑上转写”，从不显示那段说明。正在载入的对话 attach 得到 -32001（“being loaded”）时稍后再试。在这种设备上，忙时写的消息进设备的队列，一条一条各自成为一轮（不合并），`send` 在它那一轮结束时才完成；页面工具由设备按各页面注册的工具分派，agent 取消的调用由设备回答。`tests/chat.test.ts` 和 `chat-items.test.ts` 中只针对页面自己队列、页面自己回答工具调用的几个测试固定在发布版设备上（`setup({released: true})`），补丁一侧的行为在 `tests/chat-terminals.test.ts`。假设备的 0.4 模式现在也会发 `_webacp/detached`（`FakeRun.detach`）、回 -32001“being loaded”和 -32004，并按上下文标记取标题、转给 agent 时去掉标记（记录里保留）。

### 13.4 从页面一侧看到的、需要 WebACP 澄清或改进的地方

1. 旧 relay 对 `/v1/devices` 回 404 时不带 CORS 头，浏览器只看到网络错误；页面先发 `OPTIONS` 判断 relay 是否在线，再重试一次才认定“不支持账号”（`clients/ts/accounts.ts` `ownedDevices`）。
2. 账号被拒绝时页面靠匹配原因文字区分（`/revoked|revocation/`、`/sign in/`，`hub.ts` `accountRefused`）；没有机器可读的原因码。
3. relay 的 4005（需要会员）与页面自己的 e2e 失败码靠来源区分：4005 只来自 `_webacp/closed`（`clients/ts/rpc.ts` 注释）。
4. 设备记录只能从头按页读取（`offset` 递增）；打开很长的对话必须读完整个记录才能显示最近部分。
5. 浏览器的授权在 e2e offer 里明文经过 relay（offer 帧本身不加密）。
6. `_webacp/info` 没有能力标志，页面只能按版本号推断设备会做什么（语音、目标循环、`workspace/write`）；0.11.0 起有 `features`，更早的设备仍然如此。
7. `_webacp/speak` 的 -32002 与“没有可用的 agent”是同一个码，页面靠调用的方法区分。
8. 0.8.0 的 `docs/PROTOCOL.md` 第 6 节第 5 条仍写“设备转写成文字”，与 §3.8 和代码（只存文件、请 agent 转写）不一致。
9. 设备把语音消息换成一段说明后才记进记录，所以从记录重建的对话里没有录音本身：页面把它显示为一个“未保留”的语音行，并说明由 agent 在电脑上转写（`src/chat/record.ts` `voiceRow`）。


### 13.5 程序密钥（设备 0.11.0 + sub3 的新登录消息）

按 2026-12-11/12 定下的合约实现（页面一侧和程序一侧都在本仓库；设备一侧已随 0.11.0 发布，说明见 `../docs/notes/program-keys.md`；sub3 一侧是“带用途标签的钥匙”登录消息，已在 sub3 仓库的工作区里实现，未部署。三边对同一条消息做过核对：sub3 网站代码写出的消息与本仓库测试替身写出的逐字相同，设备补丁的解析器能读它）。页面用到的：`_webacp/info.programKeys: true`（没有就说“WebACP 太旧”）；`_webacp/account/keys/add {name, grant: {message, signature}}` → `{key, name, origin, issued, expires}`；`_webacp/account` 的每项多了 `kind`（`browser` / `program`）和程序的 `name`（设备报告 `kind` 后，“已登录的浏览器”只列浏览器；没有 `kind` 的仍当浏览器）；`_webacp/account/revoke {key}` 也吊销程序密钥。sub3：`/login?key=ed25519:<pub>&use=program-<设备 id>&days=30|90|365`，回答多了 `keyUse`；陈述为 `Sign in to {audience} with sub3, and let its "program-<设备 id>" key, which may be used outside this browser, act for you there until {until}.`，三个资源 `{audience}`、`urn:sub3:key:ed25519:<pub>`、`urn:sub3:key-use:program-<设备 id>`。页面在交给电脑之前核对标签、钥匙、站点、到期（与所选天数相差 ≤ 10 分钟）；没有第三个资源或没有 `keyUse` 是“这个 sub3 还不能生成程序密钥”。生成之前页面先 `_webacp/workspace/setup` 一次（13.1），让程序的会话得到同样的规矩。`tests/fake-relay.ts` 的 `programKeys` 选项按合约模拟设备（含 `keys/add` 的每一种拒绝、标签必须是 `program-<它自己的 id>`）和 relay（`/v1/pair` 无 Origin、`/v1/pair/approve` 与 `/v1/revoke` 的设备签名）；默认的 0.9.0 设备没有程序密钥。电脑离线时被吊销的程序密钥：见 `docs/security.md` 第 5 节（没有可选的 relay 改动时，电脑重新上线后它仍可用，页面不会自动重发吊销）。

### 13.6 定时任务与推送（设备 0.11.0）

页面一侧在 `genui/`（5.7）；设备一侧在 `crates/webacp-cli`，已随 0.11.0 发布，说明、合约和它自己的测试结果见 `../docs/notes/tasks-push.md`，协议正文在仓库的 `docs/PROTOCOL.md` §3.14、§3.15。relay 不需要改动。页面用到的：

| 用途 | 方法 / 字段 |
| --- | --- |
| 检测 | `_webacp/info.features` 含 `"tasks"`、`"push"` |
| 任务 | `_webacp/tasks`、`_webacp/tasks/put`、`_webacp/tasks/remove`、`_webacp/tasks/run`、`_webacp/tasks/seen`；通知 `_webacp/tasks/changed` |
| 运行记录 | `_webacp/conversations` 的列表项带 `"task": "<任务 id>"`，标题是任务的标题 |
| 推送 | `_webacp/push/subscribe`、`_webacp/push/unsubscribe`、`_webacp/push/test` |

页面的自动测试对手是按同一份合约写的假设备。2026-12-15 在真实设备上手工连起来跑过一遍（`../docs/notes/tasks-push.md` 第 8 节）：任务的登记、运行、按时间触发、拒绝、三种通知都通了（关页推送只试了 Chrome）。

## 14. 已知问题与后续

- **0.7–0.9 旧设备上无本机语音通话**（第 13.2 节）：0.10+ 设备已通过 `webacp-speech` 恢复本机语音识别、流式朗读与语音通话；0.7–0.9 旧设备升级后即可使用。
- **领域说明出现两次**：在 WebACP ≥ 0.3.13 的电脑上、会话开在应用目录里时，页面不再自己带它，改由设备带（第 13.1 节）；但设备本身也放两处（MCP 说明和第一条提示的 `<webacp-context>`），所以读 MCP 说明的 agent 仍看到两份，agent 实际读到的字数几乎不变（语言示例：第一条提示里页面的 `<genui-guide>` 从 8 837 降到 5 952 字符，设备的 `<webacp-context>` 从约 1 480 升到约 4 400）；省下的是页面自己的部分和对话记录（`<webacp-context>` 不进记录）。其他情况（更早的设备、别的目录）照旧是注册的 instructions 和 `<genui-guide>` 各一份。页面记的是“这个浏览器交过什么”，同一 origin 的别的浏览器或 agent 改了设备上的规矩时页面不知道。
- **打开大文件**（第 13.1 节）：0.9 以前的设备上超过 2 MB 的文件仍打不开（页面说明要更新）；0.9+ 上超过 256 MiB 不读。分段读的文件只在页面打开期间可用（`blob:`），刷新后卡片不在；途中断线就失败，要重新打开（不从断点续读）。音视频是整个读完再播放，不边读边播。设备的 -32602 有好几种原因，页面靠匹配设备的英文原因文字区分（与第 13.4 节第 2 条同类问题）。
- **记录分页从最旧开始**（第 13.4 节第 4 条）。
- **应用包里删掉的文件留在电脑上**（第 4.5 节）：WebACP 没有给应用的删除方法；它们不在清单和索引里，agent 不会被指向它们。
- **定时任务的权限只有一档**（第 5.7 节）：无人值守的运行里只有读写应用文件夹会被允许；需要联网或运行命令的任务做不成，人打开那段对话后在场时再继续。没有“预先批准某条命令”的办法。
- **只有 Claude Code 的运行是被关住的**（第 5.7 节）：其他 agent 的任务照样运行，但用的是它们自己的规则，电脑只能拒绝它们来问的请求；页面在结果下面写明。Claude Code 上，目录外读写的拦截没有在真实设备上触发过（`../docs/notes/tasks-push.md` 第 9 节）。
- **关页通知**（第 5.7 节）：关闭时这个人的其他电脑要等推送服务回答“已失效”才删除订阅；iOS 要先添加到主屏幕，manifest 的图标是 `brand.logo`（SVG 时 iOS 不用它）；通知的图标是浏览器默认的。
- **e2e 曾有两步偶发失败**：2026-12-15 上午连跑四次，一次 53 步全过，另外三次各有一步失败（两次是 `agent.relays: … Settings offers both`，一次是 `0.4 terminals: … joins the same agent`，后者报 `attaches: 2`）。第一步的原因已确认并修掉：设置对话框里单独加载的“程序”一节在对话框出现之后才冒出来（慢网络下晚 200–400 毫秒），把下面的内容推下去约 70 像素，“高级”正好被挤走；真实用户也会碰到。现在对话框等这些部分到齐再出现（最多等 400 毫秒，`src/chat-ui/settings.ts`），实测出现之后内容不再跳动。修完后 e2e 连跑三次都是 53 步全过，`test:browser` 通过。`attaches: 2` 那一次没有再出现，原因没有查到。
- **jsQR version 23**（第 7.4 节）：构建已通过 `scripts/build.ts` 的 `jsqrFix` 插件（及 `web/vite.config.ts`）修补。
- **Safari / Firefox 没有自动测试**：手工试过什么见第 12 节“未验证”。Safari 里画 Mermaid 图时控制台会报很多条 `style-src-attr` 被拒（它在离屏文档里也执行这条策略）；图的颜色、字体、尺寸和不带策略时逐个元素比过，相同。
- **配对校验码**只是一行提示，没有“不一致”按钮（不一致时用设置里的“忘记这台电脑”）。
- **遗留**：`$message` / `$start` 事件名仍保留在协议里，但聊天页不再发送（输入框的文字直接作为提示发出）。
- **开发服务器的 `/app/` 没有 CSP**：Bun 的热更新往页面里插入一段内联脚本，并用 `blob:` 脚本应用更新，应用的 CSP（`script-src 'self'`）都会拒绝；关掉热更新（`development: { hmr: false }`）时 Bun 只提供同源的块，可以加上同样的策略，但开发时就没有热更新了。要在 CSP 下检查用 `bun scripts/preview.ts`。
- `scopeOf` 只用钱包地址的 32 位区分本地数据（不是安全边界，见 5.5）。
- **能力返回的 `state`、`document` 不更新“agent 已知状态”**（之后的事件差量会多带这些变化，不会少）。能力返回 id 不同的 `document` 时整份拒绝并显示原因（`src/core/runtime.ts` `foreignDocument`）。
