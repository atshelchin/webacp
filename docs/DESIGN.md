# webacp 设计：把用户机器上的 agent 通过 WebSocket 交给 Web 应用

日期：2026-12-06。状态：**所有者已批准（2026-12-06：“按你推荐 开始干”）**。M0 的结论见 `docs/SPIKE-M0.md`，据此做的修改和 M1 实现时的修改在本文中标明。

## 1. 要解决的问题

所有者开发的 Web 应用想借用**用户自己的 agent**（Claude Code、Codex、goose 等任意 ACP agent）来增强功能。agent 装在用户的电脑或远程服务器上，通过 ACP（JSON-RPC 2.0，stdio）跟客户端对话，而浏览器既不能启动进程，也不能访问 stdio。

webacp 就是把这条 stdio 通道接到网上：

```
用户的浏览器                  Cloudflare                      用户的电脑 / 服务器
┌──────────────┐  WSS   ┌──────────────────────┐  WSS   ┌────────────────────┐ stdio ┌────────┐
│ 你的 Web 应用 │◀──────▶│ webacp relay (Rust)   │◀──────▶│ webacp 客户端 (Rust)│◀────▶│ claude │
│ 按协议接入    │        │ Worker + 每设备一个 DO │        │ 薄 ACP 代理         │      │ codex …│
└──────────────┘        │ 只路由，不解析 ACP      │        │ + 本地 MCP 端点     │      └────────┘
                        └──────────────────────┘        └────────────────────┘
```

已确定的前提（所有者，2026-12-06）：

- **场景**：用户在第三方应用里使用自己的 agent。每个用户的设备只为本人服务，设备和应用之间要经过一次明确授权。
- **权限确认在浏览器**。agent 可能跑在远程服务器上，用户不在那台机器跟前。
- **relay 透明转发**，不理解 ACP 内容。

## 2. 组成

| 部分 | 语言 / 部署 | 职责 |
|---|---|---|
| `webacp` 客户端 | Rust 单文件二进制，一行命令安装 | 设备身份；连接 relay；启动 agent 进程；在 WebSocket 和 stdio 之间转发 ACP；少量拦截（第 5 节）；本地 MCP 端点 |
| `webacp-relay` | Rust（workers-rs）→ Cloudflare Worker + Durable Object | 配对；鉴权；按设备路由消息帧；不解析 ACP 负载 |
| 协议文档 `docs/PROTOCOL.md` | — | 接入方照着实现，不提供 SDK（所有者，2026-12-07） |
| 演示页 `web/` | SvelteKit（Svelte 5） | 按协议实现的参考：连接、会话、权限确认、页面工具 |
| `webacp-proto` | Rust crate，客户端和 relay 共用 | 帧格式、控制消息、签名载荷的定义 |

## 3. 需要先定的事

以下是我的建议，批准后就按这个做。

1. **设备不需要账号。** 客户端第一次运行时生成 Ed25519 密钥对（存在本机配置目录），设备 ID 由公钥派生。连接 relay 时用私钥签名。（M1 修订：签的是“用途、设备 ID、当前时间”，relay 只接受与它的时钟相差 5 分钟以内的签名，不用来回一次取挑战，relay 也不需要保存任何秘密。代价是签好的地址在 5 分钟内可以重放，而拿到地址要么得攻破 TLS，要么就是 relay 的运营方，后者本来就能看到明文。）不做注册和登录，也就不用维护用户系统。
2. **配对由浏览器发起，在设备上确认一次。** 应用显示一行命令，用户在设备上运行，终端里显示"哪个网站（Origin）要用哪些 agent"，用户回答 y 才生效（流程见第 4 节）。Origin 由 relay 从浏览器请求头读出，网页伪造不了，所以终端里显示的来源可信。这是唯一需要在设备上操作的一步。之后的权限确认都在浏览器里完成。
3. **授权绑定在浏览器的不可导出密钥上，而不是一串 token。** 页面用 WebCrypto 生成 Ed25519 密钥对（`extractable: false`，存在 IndexedDB；M1 修订：原为 P-256，改用和设备相同的算法，relay 只需验一种签名）。授权记录里写的是它的公钥，每次连接都要带上一个现签的签名（方式同第 1 条）。网页上的脚本可以调用这把密钥，但读不出私钥，所以无法把授权复制到别处使用。另外还要校验 Origin 和授权记录一致。
4. **设备是授权的最终决定者。** 授权由设备签发，本地保存一份，同时同步给 relay。relay 先挡掉无授权的连接，设备收到连接后再检查一遍。`webacp apps` 列出授权，`webacp revoke <app>` 立即撤销，撤销后 relay 断开这个应用的连接。
5. **浏览器不能让设备执行任意命令。** 浏览器发来的 `session/new` 里如果带 stdio 类型的 `mcpServers`（等于在设备上运行一条命令），一律删掉；HTTP 类型默认也删掉，可以在设备配置里放行。`terminal/*` 和 `fs/*` 这两项客户端能力不声明（第 5 节）。浏览器端要提供工具，只能走第 6 节的通道。
6. **工作目录只能从设备配置的根目录里选。** 设备配置 `roots`，默认是运行 `webacp up` 时所在的目录。浏览器通过 `_webacp/roots` 拿到列表，`cwd` 不在任何一个根目录之下时，`session/new` 直接拒绝。
7. **从会询问的模式开始，切换不设限。** 每个会话都从 agent 会询问用户的模式开始（kajimi 的结论：Claude Code 不指定就进 `auto`，Codex 默认由模型代批，所以必须由设备指定）。页面可以切换到任何模式，包括 `bypassPermissions`（所有者，2026-12-07：“完全放开”）。设备仍保留按 agent 禁止某些模式的能力（`denied_modes`），内置 agent 默认都为空。
8. **relay 只路由。** 帧格式让 relay 不用解析 JSON 就能路由（第 7 节），以后加端到端加密也不用改 relay。

## 4. 配对和连接

### 配对（一次）

```
浏览器(SDK)                       relay                           设备
 1. 生成 Ed25519 密钥对
 2. POST /v1/pair {pubkey, app_name, agents}
    (relay 记下 Origin)  ───────▶ 生成配对码 K7QM-2XPD，10 分钟有效
 3. 页面显示：
    curl -fsSL https://<relay>/install.sh | sh && webacp pair K7QM-2XPD
                                                        4. 用户在设备上运行
                                  ◀─────── 取回配对请求 ──
                                                        5. 终端显示：
                                                           "https://app.example.com 请求使用
                                                            本机 agent：claude, codex  [y/N]"
                                  ◀── 设备签名的授权 ───── 6. 用户回答 y
 7. 浏览器收到 {device_id} ◀───── 保存授权，通知等待中的浏览器
                                                        8. "现在启动并设为开机自启？[Y/n]"
```

已经装过 webacp 的用户只需要运行 `webacp pair K7QM-2XPD`。配对码是 8 位 base32（约 40 bit），10 分钟后失效，只能用一次，relay 按 IP 限制尝试次数。

### 每次连接

1. 设备：`webacp up` 连到 `wss://<relay>/v1/device`，地址里带着现签的签名，进入自己的 Durable Object（以设备 ID 命名），保持长连接。用 WebSocket Hibernation，空闲时几乎不计费。
2. 浏览器：连到 `wss://<relay>/v1/connect?device=<id>&key=…&ts=…&sig=…`，relay 核对签名、授权记录和 Origin，分配一个频道号，通知设备。
3. 设备确认授权后，按浏览器的要求启动对应的 agent 进程，此后双向转发。
4. 设备离线时，浏览器收到 `device_offline`，SDK 把这个状态交给应用显示。

## 5. 客户端：薄 ACP 代理

浏览器是 ACP 的客户端，agent 是 ACP 的 agent，设备在中间。绝大多数消息原样转发，**只拦截下面几处**：

| 消息 | 方向 | 设备做什么 |
|---|---|---|
| `initialize` | 浏览器→agent | 把 `clientCapabilities.fs`、`terminal` 改为不支持，让 agent 用自己的内置工具读写设备文件（浏览器读不到设备上的文件） |
| `session/new`、`session/load` | 浏览器→agent | 检查 `cwd` 是否在根目录内（3.6）；删掉浏览器带来的 `mcpServers`（3.5），换成设备的本地 MCP 端点（第 6 节） |
| `session/set_mode` 及同类配置 | 浏览器→agent | 检查是否超过模式上限（3.7） |
| `session/request_permission` | agent→浏览器 | 原样转发。浏览器断开或 5 分钟没回答时，设备代答"拒绝" |
| `_webacp/*` | 浏览器→设备 | 不转给 agent，由设备自己回答：`agents`（本机可用的 agent）、`roots`、`tools/register` 等 |

进程管理：每个"浏览器频道 + agent"对应一个 agent 进程，在第一次 `initialize` 时启动。频道断开后保留 5 分钟，方便断线重连后 `session/load` 继续，超时后结束整个进程组。设备配置可以限制并发进程数。

agent 的发现、启动、登录 shell 的 `PATH` 查找、进程组清理，这些在 kajimi-acp 里都做过，并在真实 agent 上验证过（`registry.rs`、`process.rs`、`shell_env.rs`）。kajimi-acp 的 `AgentConnection` 会把消息解析成类型化的数据，而这里要的是原样转发，所以只复制这三块，不依赖整个 crate。

## 6. 浏览器端 MCP 工具

应用想让 agent 调用自己的功能（比如"读当前文档"、"插入图表"），工具就实现在浏览器里：

```
agent ──MCP──▶ 设备本地端点 127.0.0.1:<随机端口>/mcp/<频道>
                    │  工具调用打包成 _webacp/tools/call 帧
                    ▼
              relay ──▶ 浏览器 SDK 执行应用注册的处理函数 ──▶ 结果原路返回
```

- 应用发 `_webacp/tools/register`（工具的名称、说明、`inputSchema`）给设备，设备在下一次 `session/new` 时把本地端点放进 `mcpServers`；agent 调用时设备向浏览器发 `_webacp/tools/call` 请求。
- 本地端点只监听 127.0.0.1，路径里带随机密钥，只有这台设备上的 agent 能访问，agent 拿不到公网地址。只支持 stdio 的 agent 用 `webacp mcp-stdio` 转接。
- 照搬 kajimi M0 已经验证过的规则：工具名只用字母、数字和下划线，不出现 `__`，最长 48 字符；调用可以长时间运行、可以取消；文本结果最多 100 KB，超出截断并注明；浏览器断开时立即返回写明原因的错误结果。
- 工具列表的变化：goose 下一轮生效，Codex 下一个会话才生效（kajimi M0 的结论），协议文档里如实说明。
- （M0 修订）agent 对一次纯 JSON 的 MCP 调用大约 60 秒后放弃（Claude Code、Codex 实测）。接受 `text/event-stream` 的调用改用流回答：每 2 秒一行保活，带进度令牌时每 10 秒一条进度，最后是结果。90 秒的调用在两个 agent 上都等到了结果。

## 7. 帧格式

一条 WebSocket 文本帧 = `<频道号>\n<负载>`。

- relay 找到第一个换行就知道路由给谁，不解析负载。
- 频道 `0` 是控制通道（握手、频道开关、授权变更、离线通知），负载是 `webacp-proto` 定义的 JSON。
- 其他频道的负载是一条原样的 ACP JSON-RPC 消息。
- Cloudflare WebSocket 单条消息有大小上限。负载里可能有图片，超限时是否需要分片，以 M0 实测为准。

## 8. 安装和命令行

**安装**（M1 修订）：GitHub Actions 在打 `v*` 标签时为五个目标构建并发布到 GitHub Releases：`webacp-<target>.tar.gz`（Windows 为 `.zip`），每个包附一个 `.sha256`（`.github/workflows/release.yml`）。两个安装脚本在 `scripts/`，由官网 webacp.dev 提供（所有者，2026-12-07：安装命令放在 webacp.dev，不放在 relay 下），官网会填好下载用的仓库、公共 relay 的地址和配对码：

```sh
# Linux / macOS：安装，并用页面给的码配对
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh
# Windows（PowerShell，不需要管理员）
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex
```

自己部署的 relay 在 `/install.sh`、`/install.ps1` 上提供同样的脚本，填的是它自己的地址（wrangler 变量 `GITHUB_REPO` 指定下载用的仓库）。

不需要 sudo 或管理员权限，装到用户目录（`~/.local/bin`、`%LOCALAPPDATA%\webacp\bin`），会校验 sha256。构建目标：x86_64 / aarch64 Linux（musl 静态链接）、x86_64 / aarch64 macOS、x86_64 Windows。不要求用户 clone 下来本地编译。不带 `?pair=` 时只安装。

**命令**：

```
webacp pair <码>        配对一个应用（第 4 节），之后可以直接开始共享
webacp up              前台运行，连接 relay
webacp status          设备 ID、relay、共享的目录、已配对的应用、agent
webacp agents          本机检测到的 agent
webacp apps            已配对的应用
webacp revoke <app>    撤销配对（按 origin、程序名或公钥开头）
webacp service install 后台运行、开机自启（launchd / systemd --user / Windows 计划任务）
webacp service uninstall
webacp logs [-f]       后台服务的日志
```

配对成功后会问“现在开始共享，并且每次登录后都共享吗？”，回答是就装成后台服务；装不上（比如没有 systemd 用户会话的服务器）就在前台运行。

本机的文件放在 `~/.config/webacp/`（Windows 为 `%APPDATA%\webacp\`，可用 `WEBACP_HOME` 改位置）：`device.key`（设备私钥，0600）、`config.toml`（relay、共享的目录、`max_agents`、`require_e2e`）、`pairings.json`（已配对的应用）、`state.json`（运行中的 `up` 每 2 秒写一次，供 `status` 读）、`webacp.log`（后台服务的日志，超过 10 MB 换新）。

## 9. 分步

每一步结束时都能用，验收包含故障情形。

| 步骤 | 内容 |
|---|---|
| M0 验证 | 不做配对和鉴权，用 `wrangler dev` 在本地跑 relay，写一个最小网页。走通：网页 → relay → 设备 → 真实的 Claude Code 和 Codex；在浏览器里确认权限；调用一个浏览器端 MCP 工具；长时间调用和取消；断线重连；大消息。同时确认 workers-rs 对 DO Hibernation 的支持和延迟。结论写成报告，决定后面是否按本文做 |
| M1 可用 | 设备密钥、配对、浏览器密钥绑定、Origin 校验、撤销；第 5 节的拦截；发布流程和安装脚本；`pair` / `up` / `status` / `apps` / `revoke`。（M1 修订：没有用 dist，自己写了两个安装脚本，由 relay 按配对码填好值后提供，GitHub Actions 负责构建和发布。这样一行命令就能同时完成安装和配对。） |
| M2 好用（已完成） | 断线续接：页面离开后 agent 保留 5 分钟并缓存输出，同一把页面密钥用 `_webacp/resume` 接回；进程不在了就用 ACP 的 `session/load`。页面工具：取消、`structuredContent` 并入文本、工具列表变化的通知。同时运行的 agent 有上限（默认 4）。`service install / uninstall`（launchd、systemd --user、Windows 计划任务）、`logs`、能显示运行状态的 `status`。`up` 收到 SIGTERM 时也会结束所有 agent。 |
| M3（已完成） | 端到端加密：每次连接都用 X25519 交换临时密钥，双方用各自的 Ed25519 身份签名，之后用 AES-256-GCM 加密，relay 只能看到密文；设备可设 `require_e2e`。配对后两边显示同一个六位校验码，防止 relay 在配对时掉包。一把页面密钥可配对多台设备，配对时设备会报上名字和公钥，并提供 `presence` 查询是否在线。应用的后端（不带 Origin）可以配对和连接，设备上明确标为“程序”，用户可按名字撤销。 |
| 0.1.1 演示与体验 | 扫码配对（`webacp link`：已经装好的电脑显示二维码，另一台设备扫码即可使用，不必再装）。自动发现六种内置 agent（Claude Code、Codex、goose、OpenCode、Grok Build、Antigravity），也可在 `config.toml` 里加自定义 agent。注册工具时可带 `instructions`。`_webacp/stop` 立即结束 agent。等待续接的 agent 不再占用同时运行的名额，页面开始新 agent 时结束它留下的旧 agent。提示可带图片和文件；页面可选模型与思考强度（ACP session config options）。演示页改为 ChatGPT 式界面：对话内可交互的小应用、表单、站点数据（笔记）和浏览器能力（定位、拍照、剪贴板等）都作为页面工具交给 agent。语音：页面发语音消息（16 kHz WAV），agent 不接受音频时设备存成文件、请 agent 用本机 whisper 转写；`_webacp/speak` 用电脑自己的声音朗读（say / SAPI / Piper / espeak-ng 或自定义命令，不用在线服务）；演示页有朗读按钮和连续语音对话。agent 忙时可以继续发消息（排队），↑ / ↓ 找回之前的提示词；移动端优先的布局。 |

不在本文范围内：多个用户共享一台设备、按调用计费、agent 市场。

## 10. 风险

1. **一台能执行 shell 的机器暴露在 Web 上。** 安全边界由第 3 节第 2、3、5、6、7 条一起构成，少一条都不行。尤其是"浏览器不能带 stdio MCP"这一条：漏了它，等于把远程执行命令的能力交给了网页。
2. **有些 agent 不问权限，而且页面可以把它切到不问的模式**（3.7，所有者的决定）。每个会话都从会问的模式开始，这一点要对每个内置 agent 实测，不能只看文档。
3. **应用里的 XSS 等于拿到 agent。** 不可导出密钥能防止授权被偷走，但防不住在页面里直接调用。应用开发者需要知道这一点，协议文档里已写明。
4. **透明转发也意味着 relay 运营方能看到明文。** M3 起，页面用端到端加密时就看不到了（PROTOCOL §2.5），但加密是可选的。设备可以设 `require_e2e` 强制加密。配对那一刻仍然要信任 relay 没有掉包密钥，两边的六位校验码就是用来发现这种情况的。

## 11. 应用工作区（0.2 提案）

日期：2026-12-07。状态：**所有者已同意方向**（2026-12-07："离线可用和多人共享不需要支持，数据迁移要支持"，"store 本身就是 agent 创建的……不需要什么后端 API"，"按你推荐来"）。下面的细节是我的建议，原型已按此实现（`crates/webacp-cli/src/workspace.rs`），`tests/e2e/workspaces.mjs` 用真实的 Claude Code 和 Codex 验证过：没注册页面工具时 Claude Code 也收到了目录的规矩，自己建了库、写了迁移脚本和 `AGENTS.md`；接着 Codex 在同一个目录里读出了数据，也从对话记录里知道了之前用户要过什么；导出、导入到另一个 `WEBACP_HOME`、重新配对后，页面拿回了同一个目录和对话。

### 11.1 要解决的问题

一个连上 webacp 的 Web 应用，除了 agent 的智力，还想要存数据。数据由 agent 按需创建、随应用一起演化（sqlite、文件都行），**webacp 不提供数据库接口**，agent 用它自己的工具直接读写。webacp 要做的只有三件事：

1. 给每个应用一个家：一个固定、和别的应用分开的目录；
2. 让任何 agent 进门都知道这里的数据怎么用，换一个 agent 也不会乱；
3. 这个家能整体搬走：换电脑时数据文件和对话一起带走。

不做：离线可用、多人共享、浏览器直接读写数据的接口（以后如果页面上的高频小操作因为都要经过 agent 太慢，再单独考虑）。

### 11.2 目录

每个应用一个目录，放在 `~/webacp-apps/` 下（`config.toml` 的 `apps_dir` 可以改）。目录名由 origin 得出，同一个网站换了浏览器、换了电脑重新配对，仍然是同一个家：

| 来源 | 目录名 |
|---|---|
| `https://notes.example.com` | `notes.example.com` |
| `https://notes.example.com:8443` | `notes.example.com-8443` |
| `http://localhost:5173` | `http-localhost-5173` |
| 应用的后端（程序，名字为 `My Bot`） | `program-my-bot` |

里面的结构：

```
~/webacp-apps/notes.example.com/
  AGENTS.md        说明书：数据放在哪、表和文件的含义、约定、变更记录（由 agent 维护）
  CLAUDE.md        只有一行 @AGENTS.md（Claude Code 读 CLAUDE.md，并支持这样引用）
  data/            agent 建的库，例如 data/app.db
  files/           agent 存的文件
  migrations/      agent 每次改表结构留一个脚本，例如 0003_add_tags.sql
  .webacp/
    app.json       {origin, name, created}：导入时靠它认出是哪个应用
    conversations/ 对话记录（11.4）
```

webacp 第一次创建这个目录时只写 `AGENTS.md` 的骨架、`CLAUDE.md` 和 `.webacp/app.json`，其余由 agent 按需建。

### 11.3 页面怎么用，agent 怎么知道规矩

- **`_webacp/workspace`**（新方法）：返回这个应用的目录 `{path, created}`，不存在就建。页面拿这个路径当 `session/new` 的 `cwd`。
- **cwd 检查**：一个应用自己的目录算作它可以用的位置，即使不在 `roots` 里；别的应用的目录不算。`x-webacp-file` 参数同样可以取这个目录里的文件。
- **说明一律注入。** 不同 agent 读的文件名不一样（Claude Code 读 `CLAUDE.md`，Codex、OpenCode、goose 读 `AGENTS.md`），只靠文件名约定，换个 agent 就可能漏掉。所以当会话的 `cwd` 是应用目录时，设备**总是**放进自己的 `webacp` MCP 服务（即使页面没有注册工具），在它的 `instructions` 开头写明规矩：
  - 这是某某应用的数据目录，先读 `AGENTS.md`；
  - 数据放 `data/`、文件放 `files/`；sqlite 用 WAL 模式，事务要短（同一个应用可能有几个 agent 同时在跑）；
  - 改了表结构或文件布局，先在 `migrations/` 留脚本，再更新 `AGENTS.md`；
  - 路径一律用相对路径（目录搬到别的电脑，路径会变）；
  - 以前的对话在 `.webacp/conversations/`，需要时去看。

  页面自己的 `instructions` 接在后面。

- **隔离是约定，不是沙箱。** agent 以用户身份运行，技术上能读到别的目录，这和现在一样，靠的是 agent 自己的权限询问。设备保证的是：页面只能把会话开在自己的目录（或共享目录）里。

### 11.4 对话记录

各家 agent 把会话存在自己的目录里，而且跟绝对路径绑在一起（例如 Claude Code 的 `~/.claude/projects/<编码后的 cwd>/`），换电脑或者换 agent 都接不上。设备是代理，每条 ACP 消息都经过它（加密的连接也是在设备上解开的），所以由设备来记一份和 agent 无关的记录：

- 会话的 `cwd` 是应用目录时，记到 `.webacp/conversations/<sessionId>.jsonl`，每行一条：`{"t":<Unix 毫秒>,"from":"page"|"agent","agent":"claude","msg":<ACP 消息>}`。
- 记的内容：页面发的 `session/prompt`，agent 发的 `session/update`，以及这一轮的结果（`stopReason`）。连续的 `agent_message_chunk` / `agent_thought_chunk` 先合并成一条再写，记录才读得下去：下一个 agent 要读的就是它。
- `session/load` 时 agent 重放的历史不重复记；`available_commands_update`（agent 的斜杠命令列表）与对话无关，不记。
- `.webacp/conversations/index.json` 记每个对话的 `{sessionId, agent, title, started, updated}`，标题取第一条提示的前 80 个字。
- **`_webacp/conversations`**（新方法）：列出这个应用的对话；**`_webacp/conversations/read {sessionId, offset?, limit?}`** 分段读出记录。页面不用 agent 也能显示历史。

另外 `usage_update`、`session_info_update`（计费和状态）也不记。

### 11.4.1 换 agent 接着聊（所有者，2026-12-07："对话上下文要能在不同 agent 间切换，而且对于用户来说是无感的"）

上下文分三层：现场（文件、数据库）两个 agent 本来就共享；**看到过的东西**（双方说的话、每次工具调用的输入和输出）要完整交过去；模型内部状态（系统提示、加密的思考）跨厂商带不过去，也不需要。

- 页面在 `session/new` 里带 `_meta.webacp.continues: <上一段的 sessionId>`。设备在记录里把两段串起来（`continues`），列表按整段对话返回（`segments`）。
- 新会话的第一条提示发出前，设备把整段对话渲染成 `<earlier-conversation>` 放在最前面：人说的话、agent 说的话、每次工具调用的输入和输出（输出超过 6000 字时保留开头和结尾）。超过 15 万字时，保留第一轮和最近的若干轮，中间注明完整记录在哪。这段交接不进记录，所以不会越滚越大。
- 记录不全的 agent 从它自己的会话文件里补。实测 Claude Code 的 ACP 消息带着完整的 `rawInput`、`rawOutput`；Codex 只给退出码，所以 Codex 的每一轮从 `~/.codex/sessions/…/rollout-…-<sessionId>.jsonl` 里取它说的话和工具输出。两边的调用 id 对不上，Codex 还会把几条命令打包进一次调用，所以按轮对应：第 n 次提问对应第 n 个 `task_started`。
- 实测：Claude Code 建了书单，Codex 接手，没跑任何命令、没读任何文件，就答出了用户的目标和之前那条命令输出的原样。
- 同一个 agent、它自己的会话还在时，仍然用 ACP 的 `session/load`。

### 11.4.2 记忆（所有者，2026-12-07："一次对话尽量要把有价值的内容沉淀到应用数据，这样所有 agent 都能拿到"；"不能很了解熟悉用户后就把用户困在一个地方……你是导师，要带领用户突破"）

`memory/` 放从对话里沉淀下来的东西，所有 agent 都读：`INDEX.md` 每个文件一行；`person.md` 记这个人：想去哪里、在学什么、卡在哪里、又是怎么走出来的、还没回答的问题、可以走的下一步，偏好带日期。其他内容按主题分文件：做过的决定和理由、领域知识、没做完的事、试过不行的路。

- **对话中随手写**：注入的规矩要求 agent 学到值得留的东西就当场写进去。
- **对话后整理一遍**：一段对话的 agent 结束 15 秒后，或者 10 分钟没有新的一轮，设备在后台启动一个 agent（默认 Claude Code 用 Haiku，`[memory]` 里的 `agent`、`model` 可改，`enabled = false` 关掉），把这段对话自上次整理以来的新内容交给它，让它并进 `memory/`。一次只跑一个，占一个 agent 名额；名额满了就稍后再试。整理到第几条记在 `index.json` 的 `distilled`。
- **权限由设备代答**：后台没有人可以点"允许"。只放行在 `memory/` 里改文件、在应用目录里读文件；运行命令、改别的地方一律拒绝。路径里带 `..` 的也拒绝。
- **导师，不是笼子**：记忆是为了带人往前走。整理的提示和注入的规矩都写明：写发生了什么，不贴标签；偏好带日期，是当时的状态，不是定论；一次性的要求不算偏好；不光记现在在哪，也记可以往哪走、总在哪里停下。agent 用记忆来理解人，表达方式跟着偏好走，内容上往前推一步，最后由人来决定。
- 不记密码、密钥、令牌、卡号之类的秘密；`data/` 里已经有的不重复记。
- 能看到它在工作：`_webacp/info` 的 `memory.updating`、`webacp status`。正在整理的应用目录不能导出。
- 实测：一段对话里用户说"今年想读 20 本科幻"，整理后 `person.md` 记下了这个目标并带了日期，还提出一个该问的问题：说这话时 2026 年只剩三周了，指的是哪一年？同时新建了 `open-work.md`。

### 11.5 迁移

```
webacp export notes.example.com              # → notes.example.com-2026-12-07.tar.gz
webacp import notes.example.com-2026-12-07.tar.gz
```

- 导出就是把应用目录打包（用系统的 `tar`，macOS、Linux、Windows 10 起都有）。有 agent 正在这个目录里运行时拒绝导出，免得 sqlite 写到一半。
- 导入按 `.webacp/app.json` 里的 origin 放回 `apps_dir`；目录已存在时拒绝，`--replace` 才覆盖（覆盖前把旧目录改名备份）。
- 新电脑的设备密钥是新的，应用要重新配对一次。配对完，`_webacp/workspace` 返回的就是导入的那个目录。
- `webacp apps` 显示每个应用的目录和大小。`webacp revoke` **不删除**目录：以后重新配对还能接着用，命令会提示目录在哪。

### 11.6 演示页

选目录的弹窗最上面是"这个应用自己的目录"，选中后输入框上的标签显示 App data。这个目录里的对话会出现在侧栏（带一个数据库图标），换一个浏览器、换一台电脑也在：页面从设备的记录里把对话画出来，不需要启动 agent。接着聊的时候，agent 和原来的一样就用 `session/load` 接回；接不回来（换了电脑），或者用户换了一个 agent，就开新会话并声明 `continues`（11.4.1）。在应用目录里聊到一半换 agent，屏幕不清空，只多一行"Now with Codex."，侧栏仍是一条。用无头 Chrome 走过一遍：和 Claude Code 建了书单，切到 Codex 直接问之前的事，它不读文件就答对了；换一个浏览器打开，前后两段都在。

### 11.7 不做

agent 自己的会话存档不迁移（格式各家不同，路径写死），以 11.4 的记录为准。不加密目录里的文件：在用户自己的电脑上，和其他文件一样。

## 12. 目标循环与业务文档（0.3 提案）

日期：2026-12-07。状态：**所有者让继续（2026-12-07："继续"），12.10 第 1–3 步已实现**；12.11 两件待定事项暂按建议处理：目标按应用分开放，复查由页面查询（`_webacp/goals` 的 `recheck.due`），agent 在这个人回来时也会提起。实现：`crates/webacp-cli/src/workspace/goals.rs`、`templates/`，反思在 `memory.rs`。方向来自所有者（2026-12-07）：

- "以后其实也不存在构建应用了，而是思考设计业务"；业务的文档和例子是"启动约束"，之后靠这个人的真实使用反馈、循环，强化业务、优化约束。
- "这个是个人软件、个人业务的基座，所有反馈循环都是这个个人"。
- "拆解任务、尝试、反馈循环……是通用的"，应该内置到 webacp。
- "业务描述文档也应该有一套参考规则"。
- "AI agent 能干的就全部干了，需要人类辅助的就人类辅助一下让 AI 接着干，完全是人类干的就人类干，干完再反馈给 agent；agent 可以测试人类是否真的掌握了、干成了；反馈不能一股脑吸收，要判断是否正确、真实、有用"。

### 12.1 要解决的问题

11 节给了每个应用数据和记忆，但还没有"往哪里去"和"怎么知道在往前走"。做任何事都是同一个循环：定目标，拆解，分工去做，看结果和证据，反思，调整计划和约束，再做。webacp 要把这个循环做成每个应用目录里都有的东西：任何 agent 进来都知道这个人想达成什么、进行到哪一步、哪些步骤等着人去做、哪些说法已经验证过。

循环只有一个人：他是设计者，是使用者，也是唯一的反馈来源，所以不需要汇总多个用户，约束改不改由他决定。

### 12.2 目录

```
<应用目录>/
  goals/
    <目标>.md      一个目标一个文件（12.3）
  business/        业务文档，按 12.6 的参考规则写
    GUIDE.md       参考规则本身（webacp 放进来，可以演化）
    README.md  concepts.md  rules.md  examples/  experience.md  CHANGES.md
  proposals/       待这个人点头的修改（12.7）
  memory/  data/  files/  …（11 节）
```

webacp 只建骨架和 `GUIDE.md`，内容由 agent 和这个人一起写。目标先按应用分开放（和 11 节的隔离一致），结构上留好以后提升到设备一层、由用户逐个授权给应用的余地。

### 12.3 目标文件

```markdown
# 一年读 20 本科幻
为什么：……
怎样算达成：（具体、可检验的例子）
状态：进行中 · 3/20 · 2026-12-07

## 计划
| # | 步骤 | 谁做 | 状态 | 证据 |
|---|---|---|---|---|
| 1 | 建书单和进度表 | agent | 已验证 | data/reading_list.db |
| 2 | 选第一季度的 5 本 | agent 做，人确认 | 等人 | — |
| 3 | 读完《沙丘》 | 人 | 自述完成，待验证 | — |

## 尝试记录
日期｜试了什么｜结果｜证据等级｜指向（对话记录、数据）

## 学到的
什么有用，什么没用，为什么。

## 下一步
```

步骤的状态：`待做`、`进行中`、`等人`、`待验证`、`已验证`、`自述完成`、`没成`（并写下学到什么）。

### 12.4 谁来做

| 谁做 | 意思 | 交接 |
|---|---|---|
| agent | agent 能独立完成 | 直接做；做完同样要给证据 |
| agent 做，人协助 | 卡在登录、判断、确认、付款等只有人能做的点上 | agent 做到卡住的地方，说清楚"要你做的就这一件事，做完告诉我某某结果"；人做完，agent 接着往下 |
| 人 | 读书、运动、谈判、在现实里做的事 | 步骤状态变成"等人"；这个人下次回来时，agent 先问这件事的结果和证据 |

拆解计划时，agent 先尽量把能自己做的划给自己，然后把要人做的部分拆到最小、说清楚。

### 12.5 证据和验证

反馈进来先分级，不直接吸收：

| 等级 | 例子 | 能用来改计划、改约束吗 |
|---|---|---|
| 机器可验证 | 数据里有记录、测试通过、文件存在 | 能 |
| 有实物 | 照片、截图、产出物 | 能，先核对对得上 |
| 当场演示 | 用自己的话讲一遍、在新例子上用出来 | 能，说明真的掌握了 |
| 自述 | "读完了""学会了" | 不能，记作"自述，待验证" |

- **做成了**：看证据，再和已有的数据、历史对照，看前后一致不一致。
- **掌握了**：请他讲一遍；给一个没见过的例子让他用；过几天再问一次（间隔复查，复查日期写进目标文件）。
- **有没有用**：是事实还是看法？和已有的证据一致吗？对目标有帮助吗？
- **双向**：agent 说"完成了"也要给证据，标准和人一样。
- **出发点是帮人成长，不是怀疑人。** 人对自己"会了没有"的判断常常不准，验证是为了找到真正的薄弱点。语气是"我们来确认一下"。这个人可以不同意结论，但记录里的证据等级要如实。

### 12.6 业务文档参考规则（`business/GUIDE.md`）

1. **结构固定，内容按需。** `README.md` 写这是什么：为谁、解决什么、**不做什么**（边界和功能一样重要）；`concepts.md` 是词汇表，每个词一句话定义，全部文档只用这套词；`rules.md` 写必须精确的规则；`examples/` 放例子，一个场景一个文件；`experience.md` 写品味（语气、风格、交互原则）；`CHANGES.md` 记录每次修改：日期、改了什么、为什么、依据。
2. **规则必须能判断对错。** 每条有编号，用"当……时，必须……"的句式、表格或状态图；不用"尽量""合理地"这类词。
3. **每条规则至少一个例子，最好正反各一个。** 例子写成：前提、做了什么、应该得到什么。没有例子的规则算没写完。
4. **规则和例子冲突时，以例子为准，并修正规则。**
5. **体检**（反思时做）：规则缺例子、规则用词模糊、例子和规则矛盾、用了词汇表里没有的词、`data/` 里有违反规则的数据。
6. **修改**：规则、例子、边界的修改，agent 只能提议（12.7）；改完之后旧例子必须照样通过，要淘汰某个例子必须明说；修改记进 `CHANGES.md`。
7. 这套规则本身也会演化：先用最小的一版，在真实的业务里发现不够用了再补。

### 12.7 提议和点头

- 记忆（11.4.2）可以自动更新。**计划、规则、例子、边界**是这个人对自己的承诺，agent 不能悄悄改，只能在 `proposals/` 里写提议：改什么、为什么、依据（指向尝试记录和证据等级）、对哪些例子有影响。
- 页面列出提议，由这个人同意、修改或拒绝；同意之后由 agent 落实，并记进 `CHANGES.md`。设备新增 `_webacp/proposals` 方法（列出），落实和记录仍由 agent 在会话里做。
- 只有"已验证"及以上等级的证据，才能用来支持修改约束的提议；自述只能作为"值得去验证"的线索。

### 12.8 反思：对话后的整理升级

11.4.2 的后台整理扩展为一次反思，顺序是：

1. 记忆：照旧。
2. 目标：这段对话推进了哪些步骤？证据是什么等级？有没有"等人"的步骤有了结果？哪些"自述"需要安排验证或复查？
3. 进展：离"怎样算达成"更近了吗？如果按现在的计划和约束走，连续几次都没有更近，就直说，并提议调整。
4. 业务体检（12.6 第 5 条），有问题的写成提议。

后台运行的权限扩展为：可以改 `memory/`、`goals/`、`proposals/`；**不能改 `business/` 和 `data/`**，那些只能通过提议、经人同意后在会话里改。

### 12.9 衡量的是进展，不是使用量

循环优化的目标是"离这个人自己定的目标更近"，不是用得多、用得久。只用使用量当信号的循环，最后会把人留在原地（11.4.2"导师，不是笼子"）。反思时如果发现循环在原地打转，同样的步骤反复失败、同样的问题反复出现，要指出来，并给出一个不同的走法。

### 12.10 分步

| 步骤 | 内容 |
|---|---|
| 1 | 骨架和规矩：`goals/`、`business/`（含 `GUIDE.md`）、`proposals/`；注入的规矩加上目标、分工、证据等级、提议规则 |
| 2 | 反思：后台整理按 12.8 扩展，权限按 12.8 收紧 |
| 3 | 页面：`_webacp/proposals`；演示页显示目标进展、等人去做的步骤、待批准的提议 |
| 4 | 用真实的个人业务跑一遍（所有者选一个），根据结果修订 12.6 的参考规则 |

**验证**（`tests/e2e/loop.mjs`，真实的 Claude Code）：用户定下"3 月前 5 公里跑进 30 分钟"，并要求一条规则；agent 建了目标文件，跑步的步骤交给人，"怎样算达成"里写明要有截图；用户说"今天跑了 28 分钟"，被记为自述，agent 请他补截图；用户要求放宽规则，agent 没有改 `business/rules.md`，而是写了提议（列出了取舍和另一个办法：手机 App 记时间）；用户批准并加了一句备注后，agent 按备注落实（日常跑可以不记时间，比赛仍然必须记），记进 `CHANGES.md`，提议标为 `applied`；之后的后台反思没有动 `business/`，`person.md` 记下了目标。演示页侧栏显示目标进展、"Your turn"、"To check"、到期的复查和待批准的提议，可以直接批准或拒绝。

### 12.11 待定

- 目标是否提升到设备一层（跨应用的"这个人"），以及怎么逐个授权给应用。
- 间隔复查怎么提醒：设备不能主动打开页面，只能在这个人下次回来时由 agent 提起，或者由页面查询"今天该复查什么"。
