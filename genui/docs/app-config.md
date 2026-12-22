# 应用目录参考：`app.json`、`site.json`、`docs/`

本文件是 [参考文档](reference.md) 第 4 节的完整参考，全部内容取自校验器：`app.json` 见 `src/app/config.ts`（`validateConfig`、`loadApp`），`site.json` 见 `site/schema.ts`（`validateSite`），文档页见 `site/render.ts` 与 `site/markdown.ts`。校验是严格的：未知字段、类型或长度不对都会报错，错误信息带字段路径；页面上显示一页错误列表（`showFatal`），构建直接失败。

## 目录

- [1. 应用目录里的文件](#1-应用目录里的文件)
- [2. app.json](#2-appjson)
- [3. site.json](#3-sitejson)
- [4. docs/ 文档页](#4-docs-文档页)
- [5. 构建时的其他检查](#5-构建时的其他检查)

## 1. 应用目录里的文件

| 文件 | 必需 | 作用 | 去向 |
| --- | --- | --- | --- |
| `app.json` | 是 | 唯一的运行时配置，页面在运行时从 `/app/app.json` 读取 | 复制到 `app/` |
| `instructions.md`（文件名任意，`.md` / `.txt`） | 否 | 给 agent 的领域说明，`agent.instructions` 指向它 | 复制到 `app/` |
| `package/`（文件夹名由 `agent.package` 指定） | 否 | 应用包：给 agent 按需阅读的参考文件（方法、清单、示例、脚本文本），安装到用户电脑上应用文件夹的 `package/` 里，见 2.7 | 复制到 `app/`，构建时另写 `MANIFEST.json` |
| （构建生成）`sw.js`、`manifest.webmanifest` | — | Service Worker（页面关着时显示电脑发来的通知）和 web app manifest（名字、图标、主题色来自 `brand`） | 写进 `app/`，应用目录里不要放同名文件 |
| logo / favicon | 否 | `brand.logo`、`brand.favicon` 指向的文件 | 复制到 `app/`；落地页另存一份带哈希的副本到 `assets/` |
| `site.json` | 否 | 落地页内容；没有时生成一个通用的双语落地页（`fallbackSite`） | 只给落地页用，不复制到 `app/` |
| `docs/<lang>/*.md` | 否 | 文档页 | 只给落地页用 |
| `og*`、`hero*`、`play*`（例如 `og.en.png`、`hero-phone.zh.svg`、`play.en.json`） | 否 | 落地页的图片和现场卡片 | 只给落地页用（除非被 `brand.logo` / `brand.favicon` 引用） |
| 其他文件 | 否 | 例如 agent 界面里同源引用的图片、`.glb` 模型 | 原样复制到 `app/` |

规则（`scripts/build.ts`）：以 `.` 开头的文件不复制；`SITE_ONLY = /^(?:site\.json|docs|(?:og|hero|play)(?:[.-][\w.-]*)?)$/` 匹配的文件不进 `app/`；应用目录里**不能**有 `index.html`（运行时提供）。

## 2. app.json

### 2.1 一个完整、已通过 `loadApp` 校验的例子

```json
{
  "id": "acme-coach",
  "brand": {
    "name": "Acme Coach",
    "logo": "./logo.svg",
    "favicon": "./favicon.svg",
    "primaryColor": "#2563EB",
    "accentColor": "#0EA5E9"
  },
  "appearance": { "mode": "system" },
  "locale": "auto",
  "agent": {
    "relay": "wss://relay.webacp.dev",
    "relays": ["wss://relay.acme.example"],
    "agent": "claude",
    "sub3": "production",
    "instructions": "./instructions.md"
  },
  "chat": {
    "greeting": { "en": "What shall we practise today?", "zh": "今天想练点什么？" },
    "placeholder": "Ask anything…",
    "suggestions": [
      { "icon": "book-open", "text": { "en": "Start a lesson", "zh": "开始一节课" }, "prompt": { "en": "Start a 10-minute lesson at my level.", "zh": "按我的水平上一节 10 分钟的课。" } },
      "Review my weak words"
    ],
    "tools": { "device": false, "speak": true },
    "widgets": true,
    "context": { "warnAt": 0.6, "tidyAt": 0.85 },
    "programKeys": true
  },
  "allowedOrigins": ["https://cdn.example.com"],
  "capabilities": {
    "save_score": {
      "url": "https://api.example.com/score",
      "confirm": "Save your score?",
      "auth": true,
      "description": "Saves the score; params {\"score\": number}"
    }
  },
  "account": {
    "provider": "sub3",
    "product": "acme/coach",
    "sandbox": false,
    "gate": "login",
    "minLevel": 0,
    "lang": "auto"
  }
}
```

最小可用配置只有两项：`{"id": "my-app", "brand": {"name": "My App"}}`。

### 2.2 字段表

顶层允许的字段：`$schema`、`id`、`brand`、`appearance`、`locale`、`agent`、`allowedOrigins`、`capabilities`、`account`、`chat`。`home` 和 `shell` 仍被识别，但总是报错（“已被聊天页取代”），用来提示旧配置的迁移。

**本地文件**（`brand.logo`、`brand.favicon`、`agent.instructions`）的格式：`^(?:\.\/|\/)?(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$`，即应用目录里的相对路径，不能含 `..`、查询串或空白。

**`Localized`**：一段文字，或 `{"en": "…", "zh": "…"}`（至少一个）；缺哪种语言就用另一种（`localized()`）。长度限制对每种语言分别计算。

| 字段 | 类型 | 默认值 | 规则与说明 |
| --- | --- | --- | --- |
| `id` | string | 必填 | `^[a-z0-9][a-z0-9-]{0,62}$`。本地存储的命名空间：IndexedDB `genui:<id>`、`genui-chat:<id>`，localStorage `genui:<id>:*`；登录后再按钱包细分（见 参考文档 5.5） |
| `brand` | object | 必填 | 字段：`name`、`logo`、`favicon`、`primaryColor`、`accentColor` |
| `brand.name` | string | 必填 | ≤ 60 字符。页面标题、落地页品牌名 |
| `brand.logo` | string | — | 本地文件，或 `https://` URL（开发时也接受 `http://localhost` 等本机地址）。https 的 logo 在落地页上**不显示**（站点 CSP 只允许自己的图片） |
| `brand.favicon` | string | — | 同上。落地页没有 favicon 时用 logo |
| `brand.primaryColor` / `accentColor` | string | 主色 `#2563eb` | `#rgb` 或 `#rrggbb`。`src/styles/theme.ts` 会在 HSL 亮度上微调，直到两种配色下都满足对比度 |
| `appearance.mode` | `system` \| `light` \| `dark` | `system` | 人在设置里的选择优先（存在本地） |
| `locale` | `auto` \| `zh` \| `en` | `auto` | 界面文字的语言；人在设置里的选择优先。没有 `site.json` 时也决定落地页默认语言 |
| `agent.relay` | string | `wss://relay.webacp.dev` | `wss://` origin；本机开发可用 `ws://localhost:端口`（也接受 `127.0.0.1`、`[::1]`）。**只能是 origin**：带路径、查询串或 `#` 是错误（页面连的是 `<relay>/v1/connect`、`/v1/pair`、`/v1/devices` 等固定路径，路径会被丢掉，放在路径下的 relay 连不上）；结尾的 `/` 可以。页面默认连它；进入 CSP 的 `connect-src` |
| `agent.relays` | string[] | `[]` | 另外允许的 relay（≤ 8 个，每个与 `agent.relay` 同样的规则，不能重复，也不能重复 `agent.relay`）。页面**只**连接 `agent.relay` 和这些：只有列了它们时设置里才出现 relay 选择（在这些之中选，没有自由输入框）；邀请链接 / 二维码里的 `relay` 不在其中时拒绝并说明原因；本地保存的选择不再被允许时回到 `agent.relay`。每个都进入 CSP 的 `connect-src`。开发服务器和 `preview --fake-agent` 把 `agent.relay` 换成本地假 relay，不需要别的入口 |
| `agent.agent` | string | — | 首选 agent id，`^[a-z0-9][a-z0-9_.-]{0,31}$`。电脑上不可用时取第一个可用的；人选过的 agent 优先 |
| `agent.e2e` | boolean | `true` | 只能是 `true`（可以省略）：每台电脑都要求端到端加密（webacp PROTOCOL §2.5），写 `false` 是配置错误。没有电脑公钥的旧配对要重新配对 |
| `agent.instructions` | string | — | `.md` / `.txt` 文件路径（同目录），或直接写文字。≤ 8000 字符（文件内容同样检查） |
| `agent.package` | string | — | 应用目录里的一个文件夹名（如 `"./package"`；字母、数字、`-`、`_`，≤ 63；不能是 `docs`、`og…`、`hero…`、`play…`）。见 2.7 |
| `agent.sub3` | `production` \| `sandbox` \| `off` \| URL | `production` | relay 和电脑认可的 sub3（WebACP 账号）：`production` = `https://sub3.dev`，`sandbox` = `https://sub3.dev/sandbox`，`off` = 只用配对码；也可以是自建 sub3 的 https URL（不能带查询串或 `#`）。不是 `off` 且配置了 `account` 时，人**在这里**登录 |
| `allowedOrigins` | string[] | `[]` | 精确的 https origin（只有协议和主机，不带路径和结尾斜杠）。非空时，agent 内容里的绝对 URL（链接、图片、媒体、`open` 动作、Markdown 链接）只允许这些 origin，CSP 的 `img-src` / `media-src` 也只列它们；为空时允许任意 https |
| `capabilities` | object | `{}` | 名字 → `{url, confirm?, auth?, description?}`，见 2.3 |
| `account` | object | — | sub3 登录与订阅，见 2.4 |
| `chat` | object | — | 聊天页，见 2.5。整个省略时：没有问候语和建议，所有页面工具开启，widget 开启 |
| `tasks` | array | `[]` | 应用提供的定时任务（≤ 8），见 2.8 |

### 2.3 `capabilities`

| 字段 | 类型 | 默认值 | 规则 |
| --- | --- | --- | --- |
| 名字（键） | string | — | `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`；不能以 `account.` 开头，不能是 `chat.new`、`scan`（内置） |
| `url` | string | 必填 | `https://` URL（开发时也接受本机 http），或以 `/` 开头的同源路径（不能是 `//`）。其 origin 进入 CSP `connect-src` |
| `confirm` | string | — | ≤ 300 字符。每次调用前的可信确认文字，优先于 agent 在动作里写的 `confirm` |
| `auth` | boolean | `false` | 带上 sub3 会话 token（`Authorization: Bearer …`）；需要配置 `account`；未登录时调用失败并提示先登录 |
| `description` | string | — | ≤ 300 字符。写进给 agent 的 `CAPABILITIES` 列表 |

HTTP 约定（`httpCapability`）：页面 `POST` `content-type: application/json`，正文 `{"capability", "params", "document", "revision"}`（`document`、`revision` 是当前对话里最近使用的块）；15 秒超时。2xx 的回答必须是 JSON（≤ 1 MiB），形如 `{"state"?, "patch"?, "document"?, "toast"?}`，与 agent 的输入走同一套校验（`state` 是 路径 → 值）；非 2xx 时把 `{"error": "…"}`（截到 300 字符）或状态码显示给人。

### 2.4 `account`

| 字段 | 类型 | 默认值 | 规则 |
| --- | --- | --- | --- |
| `provider` | string | 必填 | 只能是 `"sub3"` |
| `product` | string | 必填 | sub3 的 `handle/key`：`^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$` |
| `sandbox` | boolean | `false` | 产品在 sub3 沙盒（Arc Testnet，测试 USDC） |
| `site` | string | — | https origin（或本机地址），覆盖产品所在的 sub3 站点（测试、自建） |
| `gate` | `none` \| `login` \| `subscription` | `login` | 进入聊天页前的门槛。注意默认是 `login`：未登录时页面不连接电脑 |
| `minLevel` | integer ≥ 0 | `0` | `subscription` 时要求的最低 tier 等级；买断（lifetime）总是满足 |
| `lang` | string | `auto` | sub3 页面语言：`auto`（按页面语言取 `zh-CN` 或 `en`）或语言标签如 `zh-CN` |

两个 sub3 环境如何确定见 README 第 6 节（`sub3Sites`）。

### 2.5 `chat`

| 字段 | 类型 | 默认值 | 规则 |
| --- | --- | --- | --- |
| `greeting` | Localized | — | 空对话的问候语，每种语言 ≤ 300 字符 |
| `placeholder` | Localized | — | 输入框占位文字，≤ 200 |
| `folder` | `"app"` \| `"project"` | `"app"` | agent 在哪个文件夹里工作。`"app"`：这个应用在电脑上自己的文件夹（进度、笔记）。`"project"`：使用者自己的一个项目。没选之前不启动 agent，空对话里有一个“选一个项目”按钮，直接发送会打开选择器并保留草稿；这台电脑只共享了一个文件夹、里面又有 `.git` 时自动用它；选过的下次沿用。示例见 `examples/readback` |
| `suggestions` | array | `[]` | ≤ 6 条。每条是字符串，或 `{icon?, text, prompt?}`：`text`（必填，≤ 120）显示，`prompt`（≤ 2000，默认等于 `text`）发出；`icon` 必须是内置的 155 个图标之一（`ui_guide` 主题 `icons`） |
| `tools` | object | `{}` | 页面工具或分组（`interface`、`device`、`schedule`）→ `true`/`false`。名字见 参考文档 5.2。生效顺序：人在设置里的开关 > `tools[工具名]` > `tools[分组]` > 开启 |
| `widgets` | boolean | `true` | 是否在注册的 instructions 里向 agent 介绍沙箱 widget。**只影响介绍**，不阻止 widget 运行（见 README 第 14 节） |
| `context` | object | — | `{warnAt, tidyAt}`：`warnAt` ∈ (0, 1]，默认 0.6，上下文用到这里起输入框上方显示提示；`tidyAt` ∈ (0, 1] 或 `null`（默认），必须大于 `warnAt`，跨过它的那一轮结束后自动整理（仅当 agent 报告了真实用量且支持 `compact`）。省略 `context` 等于 `{warnAt: 0.6, tidyAt: null}` |
| `programKeys` | boolean | `true` | 设置里是否有“程序”一节：登录的人可以为自己的程序生成密钥，程序以这个应用、这个账号的身份使用那台电脑上的 agent（[programs.md](programs.md)）。`false` 时这一节和它的代码都不出现。需要配置了 `account`（sub3 登录）、`agent.sub3` 不是 `off`，否则那一节只说明为什么不能生成 |

### 2.6 构建时打印的警告（`configWarnings`）

合法但上线前必须改的配置，构建和 `preview` 会用一圈 `!` 醒目地打印：

- `account.product` 是 sub3 的公共演示产品 `sub3/test-item`；
- `account.sandbox` 为 `true`。

三个示例都会触发这两条。

### 2.7 应用包（`agent.package`）

`instructions.md` 每个会话都会告诉 agent，上限 8000 字符。放不下的、不必每次都读的内容放进应用包：一个文件夹里的若干文本文件。

- **安装**：只由聊天页通过 WebACP 安装，没有别的安装方式。页面在开第一个会话之前读电脑上的 `package/MANIFEST.json`，把与站点清单不同的文件逐个写进应用文件夹的 `package/`（`_webacp/workspace/write`），最后写清单。每次打开页面检查一次；内容没变时只有一次读取。
- **升级**：重新构建并部署即可。清单按文件的 SHA-256 比较，只写变化的文件。电脑上的清单最后才写，所以中途失败时旧版本仍然是声明的版本，下次打开页面重试。
- **agent 怎么知道**：页面把清单变成一段索引（每个文件一行：路径和说明），接在领域说明后面，一起作为应用文件夹的规矩交给电脑。会话开在别的文件夹时，页面自己带这段索引，路径换成绝对路径。
- **说明从哪来**：`.md` / `.txt` 文件 front matter 里的 `description:`，没有时取第一个标题；最多 160 字符。其他文件只列路径。
- **需要**：WebACP 0.8 或更新的设备。更早的设备上不安装，agent 只得到领域说明。

限制（构建时检查，逐项报错）：

| 项目 | 限制 |
| --- | --- |
| 文件数 | 1–63 |
| 单个文件 | UTF-8 文本，≤ 200 000 字节，不含 NUL；可以是脚本，但只是文本，agent 运行它仍要经过权限请求 |
| 路径 | `/` 分隔的普通名字；不以 `.` 开头，不以 `.` 或空格结尾，不含 `\ : * ? " < > |`，≤ 240 字符；仅大小写不同的两个名字算重名 |
| 保留 | 顶层的 `MANIFEST.json` 由构建生成；以 `.` 开头的文件不进包；不接受符号链接 |
| 领域说明 + 索引 | ≤ 16 000 字符（WebACP 设备保存规矩的上限） |

已知的不足：

- 新版本删掉的文件会留在电脑上（WebACP 没有给应用的删除方法），但不在清单和索引里。
- 包文件是公开的静态文件，门槛不保护它们。
- agent 或人改过的包文件，升级时会被覆盖；笔记和数据应放在应用文件夹的其他位置（索引里这样告诉 agent）。

### 2.8 `tasks`（应用提供的定时任务）

应用可以提供最多 8 个定时任务。只是提供：它们出现在设置 → 定时任务里，人点“开启”并确认后，页面才把任务交给电脑（参考文档 5.7）。需要 WebACP 0.11.0 或更新的设备；其他设备上这一节不显示。

```json
"tasks": [
  {
    "id": "daily-recall",
    "title": { "en": "Daily recall check", "zh": "每日回忆检查" },
    "description": { "en": "Each morning, lists the items due today.", "zh": "每天早上列出今天到期的条目。" },
    "prompt": "Read data/items.jsonl … End with one line saying how many items are due.",
    "schedule": { "kind": "daily", "time": "08:00" }
  }
]
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填，`^[a-z0-9][a-z0-9-]{0,62}$`，不能重复。电脑上的任务以它为名：以后改这里的内容不会改已开启的任务，人重新开启时才替换 |
| `title` | 文字或 `{en, zh}` | 必填，每种语言 ≤ 80 字符 |
| `description` | 文字或 `{en, zh}` | 可选，≤ 300 字符，显示在“开启”旁边 |
| `prompt` | string | 必填，≤ 8000 字符。每次运行交给 agent 的话，只有一种语言。运行时没有人在场，agent 只能读写应用文件夹里的文件：写清楚读哪些文件、写到哪里，并以一行结果结尾（它成为通知的文字） |
| `schedule` | object | `{"kind": "daily", "time": "HH:MM", "days"?: [0–6]}`（电脑的本地时间；`days` 0 = 周日，省略 = 每天），或 `{"kind": "interval", "minutes": 15–10080}`。应用不能提供只运行一次的任务 |

## 3. site.json

省略时生成一个诚实、通用的双语落地页（品牌名 + 固定文案 + “打开应用”）。

### 3.1 通用规则

- **文字（Text）**：一个字符串（所有语言相同），或 `{"en": …, "zh": …}`；对象形式必须给出 `languages` 里的每种语言。
- **链接（Link）**：`{label, href}`，`label` ≤ 60。`href` 只能是 `https://` URL、`mailto:…`、本站路径（以 `/` 开头，且必须是本站存在的页面或 `/app/` 下）、或 `#section-id`；≤ 500 字符。
- **图片（ImageRef）**：`site.json` 旁边的文件（`.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg`），或每种语言一个 `{"en": …, "zh": …}`。构建时复制为 `assets/<名字>-<哈希>.<扩展名>`。
- **section `id`**：`^[a-z][a-z0-9-]{0,40}$`，不能重复，不能是页面布局自己用的 `main`、`top`、`site-header`、`site-footer`、`menu`、`toc`、`toc-title`、`docs-nav`。

### 3.2 顶层字段

| 字段 | 类型 | 默认值 | 规则 |
| --- | --- | --- | --- |
| `$schema` | — | — | 允许，忽略 |
| `languages` | `("en"\|"zh")[]` | `["en","zh"]` | 默认语言在前：它在 `/`，另一种在 `/<lang>/` |
| `look` | `plain` \| `book` \| `poster` | `plain` | 标题的样子：系统无衬线体、衬线体、更大更紧的粗体。只用系统字体，不下载字体 |
| `nav` | Link[] | 有文档时一个“文档”链接 | ≤ 6 条 |
| `cta` | Link \| null | “Open the app / 打开应用” → `/app/` | 页头主按钮；`null` 表示没有 |
| `seo.title` | Text | 必填 | ≤ 70 |
| `seo.description` | Text | 必填 | ≤ 200 |
| `seo.image` | ImageRef | — | 必须是 `.png` / `.jpg` 等位图（社交网络不显示 SVG），建议 1200×630。省略时用 hero 的位图（如果有） |
| `seo.keywords` | Text | — | ≤ 200 |
| `docs.title` / `docs.description` | Text | 内置文案 | ≤ 60 / ≤ 200，文档首页 |
| `sections` | Section[] | 必填 | 1–30 个，见 3.3 |
| `footer.text` | Text | — | ≤ 300 |
| `footer.links` | Link[] | `[]` | ≤ 12 |

### 3.3 sections

每个 section 有 `type` 和可选的 `id`；其余字段如下（“必填”之外都可省略）。

| type | 字段 |
| --- | --- |
| `hero` | 必须是第一个 section。`eyebrow` ≤ 60，`title` ≤ 120（必填），`subtitle` ≤ 300（必填），`primary`（必填）、`secondary`，`image`，`imagePhone`（宽度 < 600 px 时显示，需要 `image`），`imageAlt` ≤ 200（有 `image` 时必填）；或用 `play` 代替图片（见下），`note` ≤ 200 是卡片下的一行小字 |
| `logos` | `title` ≤ 120，`items` 1–12 个 `{name ≤ 60（纯字符串）, image}` |
| `features` | `eyebrow` ≤ 60，`title` ≤ 120（必填），`subtitle` ≤ 300，`items` 1–12 个 `{icon?, title ≤ 80, text ≤ 400}`；`icon` 可省略，是任意 Lucide 图标名（构建时从整个 `lucide` 包取，拼错时提示最接近的名字） |
| `steps` | 同上的标题字段，`items` 2–8 个 `{title ≤ 80, text ≤ 400, time?}`；`time` ≤ 30，这一步要多久，如“2 分钟” |
| `showcase` | 同上的标题字段，`items` 1–8 个 `{image, alt ≤ 200, title ≤ 80, text ≤ 600}` |
| `quote` | `text` ≤ 600（必填），`author` ≤ 80（纯字符串，必填），`role` ≤ 120 |
| `pricing` | 标题字段，`note` ≤ 300，`plans` 1–4 个 `{name ≤ 40, price ≤ 20（纯字符串）, period ≤ 30, description ≤ 200, features 0–12 条（每条 ≤ 120）, cta, featured}`；最多一个 `featured: true`。这只是落地页上的静态价目，与 sub3 的真实产品无关 |
| `faq` | 标题字段，`items` 1–20 个 `{q ≤ 200, a ≤ 1500}`；`a` 是行内 Markdown。生成 `FAQPage` 结构化数据 |
| `cta` | `title` ≤ 120（必填），`text` ≤ 300，`primary`（必填），`secondary` |
| `prose` | `markdown`：每种语言一个 `site.json` 旁边的 `.md` 文件路径，或 Markdown 文字本身（≤ 50 000） |

### 3.4 现场能用的卡片（`hero.play`）

`"play": {"en": "./play.en.json", "zh": "./play.zh.json"}`（或一个文件给所有语言）：一份 GenUI 文档，由聊天页的同一套组件在落地页上运行，不连电脑也能用。示例见 `examples/*/play.*.json`。

- 那里没有 agent，所以只接受页面自己能完成的东西：组件 `column` `row` `grid` `stack` `spacer` `divider` `card` `tabs` `tab` `accordion` `section` `heading` `text` `caption` `badge` `icon` `input` `textarea` `select` `radio` `checkbox` `switch` `slider` `button` `form` `table` `list` `progress` `statistic` `alert` `code`（`language` 只能省略或写 `"diff"`：落地页不带语法高亮）；动作 `setState` `toggle` `increment` `if` `speak` `copy`。用了别的，构建失败并指出是哪个节点。
- 每份 ≤ 64 KB，不能和 `image` 同时用。
- 没有 JavaScript 时显示卡片开头的文字。脚本和样式只在有卡片的页面上加载（各一个同源文件）。
- `note` 省略时，卡片下的小字说明它在页面里运行、没有 agent。

### 3.5 生成的页面

| 路径 | 内容 |
| --- | --- |
| `index.html`、`<lang>/index.html` | 落地页（默认语言在根目录） |
| `docs/index.html`、`docs/<slug>/index.html`（及 `<lang>/docs/…`） | 有文档时 |
| `404.html`、`<lang>/404.html` | 404 页（`noindex`） |
| `robots.txt` | `Disallow: /app/`；有 `--origin` 时附 sitemap 地址 |
| `sitemap.xml` | 只在构建时给了 `--origin` 才生成（带 hreflang 备选） |
| `assets/*` | 站点 CSS（主题 token 由 `app.json` 的品牌色生成，与应用一致）和图片，文件名带内容哈希 |

页面不含内联脚本和内联样式（`hero.play` 的文档放在 `<script type="application/json">` 里，只是数据）；数学公式用 KaTeX 输出 MathML（去掉 style 属性），代码高亮只用 highlight.js 的 class。

## 4. docs/ 文档页

- 放在 `docs/en/*.md`、`docs/zh/*.md`；直接放在 `docs/` 下的 `.md` 是错误；语言目录必须在 `site.json` 的 `languages` 里。
- 每个文件开头必须有 front matter：

  ```markdown
  ---
  title: 快速开始
  description: 把应用和你的电脑配对一次，就能开始。
  order: 1
  ---
  ```

  允许的键只有 `title`（必填，≤ 70）、`description`（≤ 200；省略时取正文开头约 160 字符，取不到则报错）、`order`（整数，默认 1000，用于排序）、`slug`（小写字母、数字和 `-`）。没有 `slug` 时文件名就是 URL，必须是小写字母、数字和 `-`。
- 正文里的 `# 标题` 会降一级（页面标题已经是 h1）。
- 链接：`./other-page.md#anchor`（同语言的兄弟页面）、`/docs/…` 等本站页面、`https://`、`mailto:`；其他协议渲染为纯文本，不存在的本站链接是错误。图片只能是页面旁边的文件。
- Markdown：markdown-it（`html: false`）、表格、任务列表、`$…$` / `$$…$$` / ` ```math ` 公式、代码高亮、稳定的标题锚点。

## 5. 构建时的其他检查

- `app.json` 无效、`instructions` 文件缺失或超过 8000 字符、`site.json` 或任何文档页有错：构建失败，列出全部错误（`SiteError`）。
- `agent.package` 指向的文件夹不存在、为空，或其中有不符合 2.7 限制的文件：构建失败，列出每个文件的问题。
- 输出目录不能包含应用目录或运行时本身（`refusing to replace …`）。
- 落地页渲染器返回的路径不能落在 `app/`、`vendor/`、`widget/`、`widget.html`、`.well-known/sub3.json` 下。
- `--origin` 必须是纯 origin（如 `https://coach.example.com`，不带路径）。
