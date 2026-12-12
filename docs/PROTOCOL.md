# webacp 协议：Web 应用如何接入用户的 agent

版本：0.3.6（2026-12-08）。适用于想在自己的 Web 应用里使用用户本机 agent 的开发者。webacp 不提供 SDK，照本文实现即可。演示页 `web/` 是按本文写的参考实现：`src/lib/pairing.ts`（配对与签名）和 `src/lib/webacp.ts`（连接与 JSON-RPC）。

## 1. 一句话

页面先与用户的设备配对一次（用户在自己电脑上确认），之后每次打开一条签了名的 WebSocket 连到 relay，收发的就是 **[ACP](https://agentclientprotocol.com) v1** 的 JSON-RPC 2.0 消息：浏览器扮演 ACP 的客户端，用户机器上的 agent 扮演 ACP 的 agent。webacp 只额外加了几个以 `_webacp/` 开头的方法，并在用户的设备上执行几条安全规则（第 6 节）。

```
浏览器（你的应用） ⇄ relay（只转发） ⇄ 设备上的 webacp ⇄ agent（Claude Code、Codex、goose …）
```

公共 relay 的地址是 `wss://relay.webacp.dev`（HTTP 接口在 `https://relay.webacp.dev`），文中的 `<relay>` 指的就是它。你也可以自己部署一个（`crates/webacp-relay`）。演示页在 https://webacp.dev/demo 。

## 2. 配对与连接

### 2.1 浏览器的密钥

每个页面（每个 origin、每个 relay）用一把 **Ed25519** 密钥对标识自己：

```js
const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
const key = base64url(await crypto.subtle.exportKey("raw", keys.publicKey)); // 32 字节 → 43 个字符
```

- 第二个参数 `false` 表示私钥**不可导出**。把 `CryptoKeyPair` 整个存进 IndexedDB（它可以被结构化克隆），页面上的脚本能用它签名，但没人能把私钥拷走。
- 文中的 base64url 都**不带** `=` 填充。
- 需要浏览器支持 WebCrypto Ed25519：Chrome / Edge 137+、Firefox 129+、Safari 17+。
- 密钥丢了（清除了网站数据）就重新配对。

### 2.2 配对（一次）

```
POST https://<relay>/v1/pair
{"key":"<公钥>","name":"My App"}
→ {"code":"K7QM-2XPD","expires":1796575000000}
```

relay 会记下请求的 `Origin`（浏览器自动带上，页面无法伪造）。`name` 是给用户看的应用名，最多 80 个字符。配对码 10 分钟内有效，只能用一次。这几个接口都允许跨域调用。

把下面三条命令之一展示给用户，在装有 agent 的电脑上运行：

```sh
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh    # macOS / Linux：安装并配对
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex         # Windows：安装并配对
webacp pair K7QM-2XPD                                             # 已经装过
```

用自己部署的 relay 时，安装命令照样来自 webacp.dev，只是多带一个 `relay` 参数：`curl -fsSL "https://webacp.dev/install.sh?pair=<码>&relay=wss%3A%2F%2F<你的 relay>" | sh`；已经装过时用 `webacp pair <码> --relay wss://<你的 relay>`。（自己的 relay 也提供同样的安装脚本，地址换成 `https://<你的 relay>` 即可。）

**已经装过 webacp 的电脑**不需要重装：每个新的应用配对一次（`webacp pair <码>`，或者扫 `webacp link` 的二维码，见 2.2.1），正在运行的 webacp 立刻就能接受这个应用的连接。一台电脑同时只连一个 relay：和另一个 relay 上的应用配对时，它会改用那个 relay，之前通过旧 relay 配对的应用需要重新配对。

设备上会显示你的 origin 和 `name`，用户确认后才配对。页面每 2 秒查询一次结果：

```
GET https://<relay>/v1/pair/status?code=K7QM-2XPD&key=<公钥>
→ {"status":"pending","expires":…}
→ {"status":"approved","device":"ppsqvu…","devicePub":"<设备公钥>","deviceName":"lins-mac"}
→ {"status":"rejected"}
→ 404                                          // 过期或不存在
```

批准后，把 `device`、`devicePub`、`deviceName` 和你的密钥存在一起。`devicePub` 是设备的 Ed25519 公钥，端到端加密要用它（2.5）。先核对它和设备 ID 对得上：设备 ID = SHA-256(公钥原始 32 字节) 的前 15 字节，小写 base32（RFC 4648 字母表 `a–z2–7`，不填充），共 24 个字符。

**校验码。** 设备在终端里显示一个六位数，页面也应该显示：

```
SHA-256("webacp/pair-check/v1\n" + 你的公钥 + "\n" + devicePub)
取前 4 字节作大端无符号整数，对 1 000 000 取余，补足 6 位，写成 "123 456"
```

两边一致，说明配对时没有人（包括 relay）掉包密钥。测试向量：公钥 `AAAA…A`（43 个 `A`）和 `BBBB…B`（43 个 `B`）得到 `580 944`；公钥 `AAAA…A` 对应的设备 ID 是 `mzuhvlpymk6xo3epygfy5h4o`。

同一把页面密钥可以配对**任意多台设备**：再走一次配对流程，`POST /v1/pair` 时用同一个 `key` 即可。每台设备各自批准、各自撤销。

### 2.2.1 扫码配对（设备已经装好时）

反过来的流程：用户在已经装好 webacp 的电脑上运行 `webacp link`，用手机或另一台电脑扫码，不必再装一遍。

1. 设备创建一个邀请（签名文本 `webacp/invite/v1\n<设备 ID>\n<ts>`）：
   ```
   POST https://<relay>/v1/invite
   {"device":"<设备 ID>","pub":"<设备公钥>","ts":…,"sig":"<签名>"}
   → {"id":"<邀请 ID>","expires":…}
   ```
2. 设备把邀请显示成二维码，**由接入的应用自己扫**（演示页：Add a computer → Scan QR code），所以任何应用都能用，不限于 webacp.dev：
   ```
   webacp:join?invite=<邀请 ID>                          // 公共 relay
   webacp:join?invite=<邀请 ID>&relay=<URL 编码的 relay>  // 自己部署的 relay
   ```
   应用用摄像头扫码（`BarcodeDetector`，不支持时用 jsQR 之类的库；演示页见 `web/src/lib/demo/QrScanner.svelte`），解析出 `invite` 和 `relay`。
   `webacp link --app <你的页面>` 则把二维码做成链接，供手机相机直接打开：`<你的页面>#join=<邀请 ID>[&relay=…]`。用 `#` 片段，是为了让邀请 ID 不出现在服务器日志里；页面读到后应当立刻把它从地址栏里去掉。终端里也总会显示这个链接。
3. 页面照常 `POST /v1/pair`，只是多带一个 `invite` 字段：
   ```
   POST https://<relay>/v1/pair
   {"key":"<公钥>","name":"My App","invite":"<邀请 ID>"}
   → {"code":"K7QM-2XPD","expires":…}
   ```
   邀请过期或已经用过时返回 404。
4. 设备每 2 秒查询 `GET /v1/invite/status?id=<邀请 ID>`，拿到配对码后照常让用户确认（默认选"是"），页面照常轮询 `/v1/pair/status`。

邀请 10 分钟内有效，只能用一次。校验码（上面）同样适用：两边都显示，用户核对。

### 2.3 连接

```
wss://<relay>/v1/connect?device=<设备 ID>&key=<公钥>&ts=<Unix 毫秒>&sig=<签名>
```

`sig` 是用私钥对下面这段 UTF-8 文本的 Ed25519 签名（64 字节，base64url）。每次连接前现签：

```
webacp/connect/v1
<设备 ID>
<ts>
```

（三行，用 `\n` 连接，末尾没有换行。）relay 会检查签名、`ts` 与它的时钟相差不超过 5 分钟、这个公钥与这台设备有配对、`Origin` 与配对时一致。设备收到后，再按它自己的配对列表检查一遍。

- 一条连接对应一个**频道**，一个频道最多运行**一个 agent 进程**。要换一个 agent 或者重新开始，就关掉连接再连一次。0.4 起，同一个应用的其他连接可以接到这个 agent 上，一起用它（3.13）。
- 连接关闭时（浏览器离开、网络断开），agent 会保留一段时间（默认 2 小时，设备主人可以改；0.4 起，之前是 5 分钟），等同一个页面回来续接（3.7），之后才结束。

每一帧 WebSocket 文本消息就是**一条完整的 JSON-RPC 消息**，不分批发送，大小不超过 32 MiB（第 7 节）。

连上之后，relay 会立即发一条设备状态通知，设备上线或掉线时还会再发：

```json
{"jsonrpc":"2.0","method":"_webacp/status","params":{"device":"online"}}
```

`device` 为 `"offline"` 时，你发出的消息会被丢掉（relay 每丢一次都会再回一条 `offline`）。应用应当提示用户在自己的电脑上运行 `webacp up`。

### 2.4 连接的结束

relay 主动结束一条连接时，会**先**发一条通知，再关闭 WebSocket：

```json
{"jsonrpc":"2.0","method":"_webacp/closed","params":{"code":4003,"reason":"The device revoked this pairing"}}
```

**把这条通知当作连接已经结束。** 空闲的连接被关闭时，浏览器的 `close` 事件可能迟迟不来（测试中观察到），不能依赖它。

| 代码 | 含义 | 应用该做什么 |
|---|---|---|
| 4001 | 参数缺失、格式不对或签名无效 | 检查实现 |
| 4002 | `ts` 与 relay 的时钟相差超过 5 分钟 | 提示用户校准电脑时钟 |
| 4003 | 没有配对、配对属于其他网站，或已被撤销 | 删掉保存的配对，重新配对 |
| 4004 | 设备关闭了这个频道（例如设备上已经没有这条配对） | 提示用户；必要时重新配对 |
| 1009 | 消息超过 32 MiB | — |

用户在设备上运行 `webacp revoke <origin>` 时，这个 origin 打开着的页面会立刻收到 4003。

### 2.5 端到端加密（推荐）

relay 默认只是转发，但它能看到明文。加密之后，relay 只能看到密文。设备可以设为只接受加密连接（`require_e2e`），这时明文请求会收到 `-32004`。

**握手。** 每次收到 `_webacp/status` 的 `online` 后（设备可能重启过），先完成握手，再发别的消息：

1. 页面生成一把新的 X25519 密钥（`crypto.subtle.generateKey({name:"X25519"}, false, ["deriveBits"])`），发出**明文**通知：
   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/offer","params":{"pub":"<页面 X25519 公钥>","sig":"<签名>"}}
   ```
   `sig` 是用页面的 Ed25519 私钥对 `webacp/e2e-offer/v1\n<设备 ID>\n<pub>` 的签名。
2. 设备回一条**明文**通知：
   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/accept","params":{"pub":"<设备 X25519 公钥>","sig":"<签名>"}}
   ```
   用 `devicePub` 验证 `sig`，签名对象是 `webacp/e2e-accept/v1\n<设备 ID>\n<页面 pub>\n<设备 pub>`。验证不过就断开连接。
3. 双方计算：
   - `shared` = X25519(页面私钥, 设备公钥)，共 32 字节；
   - `salt` = 页面 pub 原始字节 ‖ 设备 pub 原始字节，共 64 字节；
   - 页面→设备的密钥 = HKDF-SHA256(`shared`, `salt`, info=`webacp/e2e/v1 page>device`)，32 字节；
   - 设备→页面的密钥 = 同上，info=`webacp/e2e/v1 device>page`。

**之后的每一条消息**（两个方向都是）都包成：

```json
{"jsonrpc":"2.0","method":"_webacp/e2e","params":{"n":0,"c":"<密文，base64url>"}}
```

- `c` 是对原本那条 JSON-RPC 消息文本的 AES-256-GCM 加密结果（含 16 字节标签）。
- nonce = 4 个零字节 ‖ `n` 的 8 字节大端表示。
- 附加数据（AAD）是 `webacp/e2e/v1`。
- `n` 在每个方向上从 0 开始，每条加 1。接收方必须按顺序核对，乱序、重放、解不开都当作连接已经损坏。

细节：
- relay 自己发的 `_webacp/status` 和 `_webacp/closed` 始终是明文。
- 握手完成后，设备丢弃所有明文消息。
- 新的 offer 会替换旧的密钥。
- 加密后消息会因为 base64 变大约三分之一，单条原文的上限因此约为 24 MiB。
- 参考实现：`web/src/lib/e2e.ts`。

### 2.6 应用的后端接入

应用的服务器程序（不是网页）也可以配对和连接。做法和网页一样，区别只有两点：

- 请求**不带 `Origin`**，而 `POST /v1/pair` 时必须给 `name`。设备会明确告诉用户：这是一个程序，不是网页，而且它的名字无法验证。
- 这样配对出来的密钥，只能在不带 `Origin` 的连接上使用。带着任何 `Origin` 来连，都会收到 4003。

密钥由你的服务器自己保管。用户在设备上可以按名字撤销：`webacp revoke <name>`。

### 2.7 设备是否在线

在不建立连接的情况下查询，比如给设备列表画在线状态：

```
GET https://<relay>/v1/presence?device=<设备 ID>&key=<公钥>&ts=<Unix 毫秒>&sig=<签名>
→ {"online":true}
```

签名方式和连接时完全相同（2.3）。没有配对的公钥会收到 403。

### 2.8 用账号连接（0.4 起）

电脑和网页都用同一个钱包登录 sub3（sub3.dev）后，网页不用配对码就能连接。设计和理由见 DESIGN.md 第 14 节。配对照常可用，判断顺序是先看配对。

**电脑**：`webacp login`（第一次运行 `webacp up` 或 `pair` 时也会先请人登录）。之后这台电脑只认这个钱包地址（"主人"）签发的许可。`webacp logout` 解除。

**网页**：

1. 打开 `https://sub3.dev/login?key=ed25519:<浏览器公钥>`（弹窗或跳转，见 sub3 规范 §3.2），拿回 `{address, token, siwe: {message, signature}, keyExpiresAt}`。用户签的那句话写着"让 {origin} 保存在这个浏览器里的钥匙在 {到期时间} 前代表你"，30 天有效。浏览器公钥就是 2.1 那把。
2. 查主人的电脑：

   ```
   GET https://<relay>/v1/devices
   Authorization: Bearer <token>
   → {"owner":"0x…","devices":[{"id","pub","name","since","online"}],"account":{"trialEnds","member","allowed","upgrade"}}
   ```

   `token` 必须是签给这个页面 origin 的。拿 `pub` 算一下设备 ID（2.5 里的方法），和 `id` 不一致就不要用。
3. 连接：和 2.3 一样，地址里多带 `&token=<token>`。relay 检查 token、它属于这台电脑的主人、这把钥匙没被吊销、账号还在免费期或是会员。
4. 连上以后第一条消息必须是带许可的加密握手（2.5）：

   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/offer","params":{"pub":"…","sig":"…","grant":{"message":"<siwe.message>","signature":"<siwe.signature>"},"label":"iPhone 上的 Safari"}}
   ```

   设备逐项核对许可（消息逐字是 sub3 的格式、签名人是主人、origin 和钥匙都是这条连接的、没过期没被吊销），都对才回 `accept`，否则回 `_webacp/e2e/refused {reason}`。之前别的消息一律回 `-32005`。同一把钥匙被接受过以后，到期前再连可以不带 `grant`。`label` 只用来在列表里显示，设备不核对。

**拒绝时的关闭码**（2.4）：`4003` 主人不对、钥匙被吊销或登录早于"之前的一律作废"；`4005` 免费期已过且不是会员，`reason` 以 `upgrade_required` 开头，带付款页地址。

**管理**（任何设备信任的页面，配对的或主人的）：

| 方法 | 用途 |
|---|---|
| `_webacp/account` | `{owner, since, grants: [{key, origin, label, issued, expires, firstUsed, lastUsed, this}], revokedBefore}` |
| `_webacp/account/revoke {key}` 或 `{before}` | 吊销一把钥匙，或某时间（Unix 毫秒）之前签的全部；用这把钥匙的连接立即断开。回答同上 |

吊销也要告诉 relay，这样不在线的电脑也挡得住：`POST https://<relay>/v1/account/revoke`，带同样的 `Authorization`，body `{key}` 或 `{before}`。被吊销的钥匙不能再用，页面要换一把新钥匙重新登录。

## 3. 一次完整的会话

```
浏览器                                         设备 / agent
  │ ── _webacp/info ─────────────────────────▶ │  可用的 agent、可用的目录
  │ ── _webacp/tools/register（可选）────────▶ │  页面提供给 agent 的工具
  │ ── initialize（_meta.webacp.agent）──────▶ │  启动 agent 进程
  │ ── session/new {cwd} ────────────────────▶ │
  │ ── session/prompt ───────────────────────▶ │
  │ ◀──────────────── session/update（流式）── │  文本、思考、工具调用、计划…
  │ ◀──────── session/request_permission ───── │  由用户在页面上确认
  │ ── 权限的回答 ───────────────────────────▶ │
  │ ◀───────────────── _webacp/tools/call ──── │  agent 调用页面提供的工具
  │ ── 工具结果 ─────────────────────────────▶ │
  │ ◀────────── session/prompt 的结果 ──────── │  stopReason
  │ ── session/cancel（随时）────────────────▶ │
```

### 3.1 查询设备

```json
→ {"jsonrpc":"2.0","id":1,"method":"_webacp/info","params":{}}
← {"jsonrpc":"2.0","id":1,"result":{
     "device":"ppsqvu…","name":"lins-mac","version":"0.1.0",
     "agents":[
       {"id":"claude","name":"Claude Code","command":"npx","deniedModes":[],"available":true},
       {"id":"codex","name":"Codex","command":"npx","deniedModes":[],"available":true},
       {"id":"goose","name":"goose","command":"goose","deniedModes":[],"available":false}],
     "roots":["/Users/lin/projects"],
     "running":null,
     "parked":[{"run":3,"agent":"claude","sessions":["3c8f…"],"seconds":610,"parkedSeconds":42}],
     "limits":{"agents":4,"runningAgents":1,"parkSeconds":7200,"maxParked":8,"terminals":8,"queued":16},
     "features":["terminals"]}}
```

- `available`：设备上能否找到这个 agent 的命令。找得到并不代表 agent 已经登录。
- `roots`：设备允许打开的目录。会话的 `cwd` 必须是其中某个目录或它的子目录。
- `deniedModes`：设备不允许切换到的权限模式（第 6 节），默认为空。
- `running`：这个频道上正在运行的 agent。
- `parked`：这个页面之前留下、还在等它回来的 agent（3.7）。
- `limits`：设备同时运行 agent 的上限，以及当前的数量（不含等待续接的）。`parkSeconds`、`maxParked`（0.4 起）：页面离开后 agent 保留多少秒、每台设备最多保留几个（3.7）；没有这两个字段的设备保留 300 秒、最多 8 个。
- `name`：设备的名字。
- `features`（0.4 起）：版本号之外，设备能做什么。`"terminals"`：几个页面可以用同一个 agent（3.13）。`limits.terminals`、`limits.queued`：每个 agent 最多接几个页面、最多排几条提示。`"speak-words"`：朗读时能告诉页面每个词在什么时候念（`_webacp/speak` 的 `words`，3.8）；设备的朗读引擎给得出词的时间时才有。
- `lockRoots`、`autoUpdate`（0.1.2 起）：页面能否增删共享目录（3.9）、设备是否自动更新（3.10）。
- `speech`（0.1.1 起）：`{"engine":"say"}` 之类，设备能用来朗读的引擎；`null` 表示没有（3.8）。没有这个字段，说明设备版本太旧，不支持语音。

### 3.2 注册页面提供的工具（可选）

要在 `session/new` **之前**注册。工具会以一个名为 `webacp` 的 MCP 服务出现在 agent 那里，所以 agent 看到的工具名通常带前缀，例如 `webacp: get_page_note`。

```json
→ {"jsonrpc":"2.0","id":2,"method":"_webacp/tools/register","params":{"tools":[
     {"name":"get_page_note","description":"Read the note the person has open in this web page.",
      "inputSchema":{"type":"object","properties":{}}}],
   "instructions":"These tools belong to the notes app the person has open. …"}}
← {"jsonrpc":"2.0","id":2,"result":{"registered":1}}
```

- **文件参数**（0.1.7 起）：在某个参数的 schema 里加 `"x-webacp-file": true`，agent 就只需要传文件路径（相对会话目录，或共享目录内的绝对路径）。设备转发给页面之前读出这个文件，把参数换成 `{"path": "...", "bytes": 1234, "base64": "..."}`。文件必须在共享目录内，最大 16 MB；找不到、超出共享目录或太大时，设备直接给 agent 回错误，不转发。agent 搬运不了大段二进制，这样它生成的模型、图片、文档才能交给页面。
- **等人回答的工具**（0.4 起）：在 `inputSchema` 顶层加 `"x-webacp-person": true`。几个页面接在同一个 agent 上时，这样的调用发给每个页面，人在哪一端就在哪一端回答（3.13）。
- `instructions`（可选，最多 8000 个字符）：告诉 agent 这些工具是干什么的、什么时候该用。它会作为 `webacp` MCP 服务的 `instructions` 交给 agent（Claude Code 会放进系统提示）。演示页用它告诉 agent：可以用 `show_widget` 在对话里画出可交互的界面、用 `ask_user` 弹出表单，等等（`web/src/lib/demo/tools.ts`）。

- 每个工具的格式就是 MCP 的 `Tool`：`name`、`description`、`inputSchema`（必须是对象）。
- `name` 只能用字母、数字和 `_`，不能出现 `__`，不能以 `_` 结尾，最长 48 个字符。不符合时整个请求失败（`-32602`），一个工具都不注册。
- 再次调用会整体替换之前注册的工具。Claude Code 和 Codex 在新会话里才能看到变化，goose 下一轮就能看到。

### 3.3 启动 agent

就是 ACP 的 `initialize`，多一个字段 `params._meta.webacp.agent`，用来指定要启动哪个 agent。不填时，设备启动第一个能找到的 agent。

```json
→ {"jsonrpc":"2.0","id":3,"method":"initialize","params":{
     "protocolVersion":1,"clientCapabilities":{},
     "clientInfo":{"name":"my-app","version":"1.0.0"},
     "_meta":{"webacp":{"agent":"claude"}}}}
← {"jsonrpc":"2.0","id":3,"result":{"protocolVersion":1,"agentInfo":{"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.115.0"},"agentCapabilities":{…}}}
```

`_meta.webacp.cwd`（可选，0.3.3 起）：接下来会话要用的目录。它在共享目录或这个应用自己的目录里时，agent 进程就在这个目录里启动；否则从第一个共享目录启动。有些 agent（实测 CodeBuddy Code）执行 shell 命令时用的是进程所在的目录，而不是会话的 `cwd`，所以相对路径会落到别处。

以 npm 包发布的 agent（Claude Code、Codex 的适配器，CodeBuddy Code）由设备自己安装并保持最新（0.3.4 起）：`webacp up` 启动后几秒就在后台装好，之后每 6 小时查一次新版本，在后台装到新的版本目录里，下一个会话起用新版本，正在跑的会话不受影响。所以启动一个 agent 通常只要零点几秒到一两秒。设备刚装上、包还没装好时，会先用 `npx` 启动：第一次可能要下载，最长约 2 分钟，界面上要有"正在启动"的状态。

### 3.4 会话、提示、取消

和 ACP 完全一样，具体字段见 ACP 文档的 [Session Setup](https://agentclientprotocol.com/protocol/session-setup)、[Prompt Turn](https://agentclientprotocol.com/protocol/prompt-turn)：

```json
→ {"jsonrpc":"2.0","id":4,"method":"session/new","params":{"cwd":"/Users/lin/projects/site","mcpServers":[]}}
← {"jsonrpc":"2.0","id":4,"result":{"sessionId":"3c8f…","modes":{"currentModeId":"default","availableModes":[…]}}}

→ {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"sessionId":"3c8f…","prompt":[{"type":"text","text":"…"}]}}
← {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"3c8f…","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"…"}}}}
…
← {"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn"}}

→ {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"3c8f…"}}
```

`mcpServers` 必须带上（ACP 规定的字段），但设备会忽略里面的内容（第 6 节）。

**附件。** `prompt` 里除了文本，还可以放 ACP 的其他内容块，前提是 agent 在 `initialize` 的回答里声明了 `agentCapabilities.promptCapabilities`：
- 图片：`{"type":"image","mimeType":"image/png","data":"<base64>"}`，需要 `image: true`。
- 文本文件：`{"type":"resource","resource":{"uri":"file:///notes.md","mimeType":"text/markdown","text":"…"}}`，需要 `embeddedContext: true`；不支持时把文件内容放进一段文本里。

- 语音：`{"type":"audio","mimeType":"audio/wav","data":"<base64>"}`。agent 声明了 `audio: true` 就原样交给它；没声明时由设备转换（3.8），所以页面可以一直这样发。

注意整条消息不能超过单条上限（第 7 节），大图片先在页面里缩小。

**应用自己的上下文（0.4 起）。** 应用常把自己的说明放进提示（比如第一条提示前面一段 `<app-guide>…</app-guide>`）。给这样的内容块加上 `"_meta":{"webacp":{"context":true}}`，设备就知道它不是这个人说的话：

```json
→ {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"sessionId":"3c8f…","prompt":[
     {"type":"text","text":"<app-guide>…</app-guide>","_meta":{"webacp":{"context":true}}},
     {"type":"text","text":"帮我排一下这周的计划"}]}}
```

- 这个块照常交给 agent，内容和顺序不变，只去掉 `_meta.webacp`（`_meta` 里别的键保留）；照常记进对话记录，记录里保留这个标记（3.11）。
- 设备不拿它当对话的标题，也不当作这个人说的话：换 agent 接着聊时，交给新 agent 的对话里它单独标作 `<context from="app">`；后台整理记忆时不看它。
- 不认识这个标记的旧设备把它原样转给 agent（ACP 允许内容块带 `_meta`），不出错，只是标题和记忆照旧。

**模型与思考强度。** agent 可以在 `session/new` 的回答里给出 `configOptions`（ACP 的 [Session Config Options](https://agentclientprotocol.com/protocol/session-config-options)），比如 Claude Code 的 `category: "model"` 和 `category: "thought_level"`。页面可以：
- 在 `session/new` 的参数里带上之前选过的值（agent 不认识时忽略）；
- 用 `session/set_config_option {sessionId, configId, value}` 修改，agent 回答最新的全部选项；
- 留意 `session/update` 里的 `config_option_update`，agent 自己改了选项时会发。

**断线重连。** 页面的连接断开时（手机休眠、换网络、relay 重启），应当自动重连：先快后慢（1、2、4…秒，最多 30 秒），网络恢复（`online` 事件）或页面重新可见时立即重连。重连后用 `_webacp/resume` 接回原来的 agent（3.7），对话照常继续，用户不需要做任何事。

**连续发送。** ACP 的 agent 一次只处理一个 `session/prompt`。agent 还在忙时用户又发了消息，页面应当先把它排队，等这一轮的结果回来后再发（多条可以合成一个 `prompt`）；想立刻发送，就先 `session/cancel`。演示页就是这样做的。0.4 起设备自己也排队：忙时发来的提示不转给 agent，等这一轮结束再一条一条地发，几个页面都看得到这个队列（3.13）。

**换一个对话。** 想结束当前的 agent、开始新对话时，发 `_webacp/stop`（请求，回答 `{"stopped":true|false}`），然后重新 `initialize`。它和断开重连不同：agent 立即结束，不会留下来等续接（3.7）。0.4 起，还有别的页面接在这个 agent 上时，只是这个页面离开，agent 不结束（回答 `{"stopped":true,"ended":false}`，3.13）。

### 3.5 权限请求

agent 在执行命令、修改文件、调用工具之前，会向浏览器发 ACP 的 `session/request_permission` **请求**。你要把它展示给用户，并把用户的选择作为回答发回去：

```json
← {"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"3c8f…",
     "toolCall":{"toolCallId":"toolu_01…","title":"Write secret.txt", …},
     "options":[{"optionId":"allow-once","name":"Yes","kind":"allow_once"},
                {"optionId":"allow-always","name":"Yes, and don't ask again …","kind":"allow_always"},
                {"optionId":"reject","name":"No","kind":"reject_once"}]}}
→ {"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}
```

- 用户关掉对话框、或者你发了 `session/cancel` 时，回答 `{"outcome":{"outcome":"cancelled"}}`。ACP 要求取消时把所有还没回答的权限请求都这样答掉。
- 浏览器 **5 分钟**内没有回答，设备会替你回答 `cancelled`，并通知你把对话框关掉：
  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/permission_expired","params":{"id":0}}
  ```
- 几个页面接在同一个 agent 上时（0.4 起），权限请求发给每个页面，第一个回答的算，其他页面收到 `_webacp/answered` 关掉对话框（3.13）。
- 选择 `allow_always` 的后果由 agent 自己决定，通常会写进**用户本机的 agent 配置**，以后在用户自己的终端里也会生效。应用不要替用户点"总是允许"。

### 3.6 页面工具被调用

agent 调用你注册的工具时，设备会向浏览器发一个**请求**。它的 `id` 是以 `webacp:` 开头的字符串，不会和 agent 的请求 id 冲突：

```json
← {"jsonrpc":"2.0","id":"webacp:1","method":"_webacp/tools/call","params":{"name":"get_page_note","arguments":{}}}
→ {"jsonrpc":"2.0","id":"webacp:1","result":{"content":[{"type":"text","text":"Launch moved to March 3."}]}}
```

- `result` 是 MCP 的 `CallToolResult`：`content` 数组，可选 `isError: true`。不是这个格式的结果，会被转成它的 JSON 文本。
- 回答 JSON-RPC `error` 时，agent 会收到一条写明原因的错误结果，会话照常继续。
- 文本超过 100 KB 会被截断并注明。最长可以运行 **600 秒**。设备在等待期间会向 agent 发送保活和进度，所以耗时较长的工具不会被 agent 判为超时。
- 工具调用之前 agent 一般会先发一次权限请求（见 3.5）。
- `result` 里的 `structuredContent` 如果没有出现在任何一段文本里，设备会把它的 JSON 作为一段文本附上，因为有的 agent 只把文本交给模型。
- MCP 要求 `structuredContent` 是一个**对象**。给数组或其他值时，agent 会把整次调用判为失败，所以设备会把它去掉（没有文本时改成一段文本）。要返回列表，就包一层：`{"notes":[…]}`。
- agent 取消调用时（比如用户 `session/cancel`），设备会发通知 `{"method":"_webacp/tools/cancel","params":{"id":"webacp:1"}}`。这时你停止执行即可，回不回答都无所谓。
- 几个页面接在同一个 agent 上时（0.4 起），调用由发出当前这一轮提示的页面执行，其他页面收到 `_webacp/tools/called` 照着更新界面；`x-webacp-person` 的工具发给每个页面，先答的算（3.13）。
- 会话建立之后再注册工具：设备会通知 agent 工具列表变了。Claude Code 和 Codex 要到下一个会话才会用到新工具，goose 下一轮就能用。

### 3.7 断线续接

页面断开时（刷新、网络断开、关掉标签页），如果它的 agent 已经开过会话，设备不会马上结束这个 agent，而是**保留一段时间**：默认 2 小时（0.4 起；之前是 5 分钟），设备主人可以在 `config.toml` 里用 `park_minutes` 改（1 到 1440 分钟），现在的值在 `_webacp/info` 的 `limits.parkSeconds`。期间 agent 的进程一直在（占着内存），它说的话缓存起来，上限 16 MiB，超过就结束这个 agent；权限请求照旧按 5 分钟超时，到时代答 `cancelled`，并在缓存里跟一条 `_webacp/permission_expired`（0.4 起），页面续接后照常关掉那个对话框；调用页面工具会立即失败。

同一个页面（同一把密钥）重新连上后：

```json
→ {"jsonrpc":"2.0","id":7,"method":"_webacp/info"}               // 看 parked
→ {"jsonrpc":"2.0","id":8,"method":"_webacp/resume","params":{"run":3}}   // 不给 run 就取第一个
← {"jsonrpc":"2.0","id":8,"result":{"run":{"run":3,"agent":"claude","sessions":["3c8f…"],…},
     "initialize":{…agent 当初对 initialize 的回答…},"buffered":12}}
← …缓存的 12 条消息，按原来的顺序…
```

之后像什么都没发生一样，继续使用原来的 `sessionId`。agent 的进程没变，对话上下文也还在。

注意以下几点：
- 只有当初那把页面密钥才能续接。同一个应用的其他页面用 `_webacp/attach` 接上它（0.4 起，3.13）：那是加入，不是接走。
- 等待续接的 agent **不占**同时运行的名额（第 6 节）；每台设备默认最多保留 8 个（`max_parked`，1 到 64，`limits.maxParked`），再多就结束最早的那个。
- 页面可以同时开几条连接、各跑一个对话（0.3.6 起）。所以一条连接 `initialize` 新 agent 时，设备**不再**结束这把密钥留下的其他 agent：它们可能属于另一个还没来得及续接的对话。不要它们了，就在 `initialize` 里带 `_meta.webacp.endParked: true`；否则它们到时（`limits.parkSeconds`）自己结束。
- 缓存的消息里可能有对旧连接上请求的回答。所以请求 id 在多次连接之间不要重复，比如用时间戳做起点递增。认不出的 id 直接忽略即可。
- 如果 agent 已经结束（超过保留时间、进程退出、缓存满了、设备重启或更新过），换用 ACP 的标准做法：`initialize` 之后用 `session/load {sessionId, cwd, mcpServers}` 恢复会话，前提是 agent 支持 `loadSession`（Claude Code 和 Codex 都支持）。
- 同一个应用开在多个浏览器标签页时，每个标签页是自己的连接、自己的对话。那张 `parked` 表按整把密钥共享，几个标签页看到的是同一份：**不要**按 sessionId 去认领它，否则会接走别的标签页留下的 agent（0.4 起可以按 sessionId `_webacp/attach`：几个标签页一起用这个 agent，谁也不会被接走，3.13）。页面要从记录恢复就直接 `session/load` 或读 `_webacp/conversations`，agent 重新起；也不要发 `endParked`，那会结束这把密钥下所有标签页的 agent。这条是页面行为的建议，协议本身不变。

### 3.8 语音

**语音消息（页面 → agent）。** 页面录音后，作为 `audio` 内容块放进 `session/prompt`（3.4）。建议转成 **16 kHz 单声道 16 位 WAV**：各种 whisper 都能直接读，不需要 ffmpeg。演示页的做法见 `web/src/lib/demo/voice.ts` 的 `toWav`。

agent 不接受音频时（目前常见的 agent 都不接受），设备把音频存成一个临时文件（保留一天），**在这台电脑上转写**，再把这个内容块换成转写出的文字交给 agent（`[Voice message, transcribed on this computer: «…»]`，附文件路径）。转写用常驻的本机模型，加载一次后每条约 0.5 秒：Apple 芯片上用 mlx-whisper，否则 whisper.cpp，再否则 faster-whisper。转写完、转发给 agent 之前，设备通知页面：

```json
← {"jsonrpc":"2.0","method":"_webacp/voice/transcript","params":{"text":"三加四等于几？","language":"zh"}}
```

配了 `[speech] diarization = true`（且用 sherpa-onnx）时，`params` 还带 `speaker`（主要说话人的编号）和 `segments`（每段 `{start, end, speaker, text, main}`），`text` 只含主要说话人的话。页面可以把文字显示在语音消息下面（没有识别出语音时 `text` 为空）。电脑上没有可用的识别模型、识别失败、或首次加载超过 20 秒时，内容块改为一段说明，请 agent 自己用本机工具转写（没有就装一个轻量的），不要上传到在线服务；agent 执行转写命令前照常会发权限请求。`config.toml` 的 `[speech] stt = "off"` 关闭设备转写，也可以填模型名（例如 `"mlx-community/whisper-large-v3-turbo"`）。

**预热。** 页面进入连续语音对话时，可以请设备提前加载识别模型和朗读声音，第一句就不用等：

```json
→ {"jsonrpc":"2.0","id":11,"method":"_webacp/speech/warm","params":{"lang":"zh-CN"}}
← {"jsonrpc":"2.0","id":11,"result":{"warming":true}}
```

`lang` 可选，只取语言部分。0.1.4 之前的设备回答"方法不存在"，忽略即可。

**朗读（设备 → 页面）。** 页面可以请设备用这台电脑自己的声音朗读一段文字：

```json
→ {"jsonrpc":"2.0","id":9,"method":"_webacp/speak","params":{"text":"你好，这是一段测试。"}}
← {"jsonrpc":"2.0","id":9,"result":{"mimeType":"audio/mp4","data":"<base64>","engine":"say"}}
```

- 引擎按这个顺序选：`config.toml` 里 `[speech]` 指定的命令（例如 Kokoro，或你选的 Piper 模型）；装了 Piper 且 `~/.local/share/piper` 里有模型（或设了 `PIPER_MODEL`）时用 Piper；macOS 用系统的 `say`，Windows 用系统的 SAPI；Linux 上最后用 espeak-ng。不使用任何在线服务。
- 没有指定声音时，设备按文字的文种挑一个合适的系统声音（例如中文用 Tingting）。`params.voice` 可以指定。
- `text` 最多 4000 个字符。一般一次发一句：边生成边朗读，第一句很快就能听到。
- 后端可换：`[speech] engine = "sherpa"` 时用本地的 **sherpa-onnx**（模型首次按需下载到 `~/.local/share/webacp/models/`，`tts_model` 选模型；需 `pip install sherpa-onnx`）。协议不变，仍是整段 `{mimeType, data, engine}`。
- 朗读在后台进行，不会耽误 agent 消息的转发。macOS 和 Windows 上的系统声音由常驻进程合成，每句约 0.1 秒。设备没有朗读引擎时返回 `-32002`，页面可以改用浏览器自己的 `speechSynthesis`。
- `params.lang`（0.4 起）：这段文字的语言（BCP-47，如 `"zh-CN"`，只取语言部分），没有指定声音时用它挑声音，代替按文种的猜测：`zh`、`ja`、`ko` 用这种语言的声音，其他语言用系统默认的声音；sherpa-onnx 时 `en` 用英文模型，其他用配置的模型。不带 `lang` 时和以前一样。

**词的时间（0.4 起）。** 页面要一边播放一边标出正在念的词，可以带上 `"words": true`：

```json
→ {"jsonrpc":"2.0","id":10,"method":"_webacp/speak","params":{"text":"Hello there, how are you?","lang":"en-US","words":true}}
← {"jsonrpc":"2.0","id":10,"result":{"mimeType":"audio/mp4","data":"<base64>","engine":"say",
     "words":[{"text":"Hello","start":0,"end":0.369,"offset":0},{"text":"there","start":0.369,"end":0.888,"offset":6}, …]}}
```

- `words` 里每一项是一个词：`start`、`end` 是从这段音频开头算起的秒数，`start` 不减，`end ≥ start`；一个词的 `end` 是下一个词的 `start`（中间的停顿算在前一个词里），最后一个词的 `end` 是音频的结尾。`offset` 是这个词在请求的 `text` 里的位置，按 UTF-16 码元计（也就是 JavaScript 字符串的下标），知道时才有。标点不单独成项，也不算在词里。最多 2000 项。
- 中文和日文按引擎切分：一项可能是一个词（"今天"、"怎么样"），也可能是一个字。一个 emoji 是一项（它会被念成几个词）。
- **只有页面要了、而且引擎真的给出了每个词的时间，才有 `words`**。设备不会估算或平均分配；没有 `words` 就请页面自己估算。引擎给出的时间看起来不对时（时间倒退、超出音频、很多词挤在同一时刻、只覆盖了一小部分文字），设备也不返回 `words`。
- 哪些引擎有：**macOS 的系统声音**（macOS 15 起）：同一个声音改用 AVSpeechSynthesizer 合成，用它报告的词的位置，音频不变（同样的 AAC），每句仍约 0.1 秒。Samantha、Tingting、Meijia 等声音可以；有的声音给的位置不可靠（例如 Kyoko、Eddy），这时没有 `words`。Windows SAPI、Piper、espeak-ng、sherpa-onnx、`[speech]` 配置的命令目前都没有 `words`。
- 设备能给出词的时间时，`_webacp/info` 的 `features` 里有 `"speak-words"`（3.1）。旧设备忽略 `words` 和 `lang`，照常只返回音频。

### 3.9 目录（0.1.2 起）

首次安装之后，换目录都在页面上完成，不需要登录到电脑上：

```json
→ {"method":"_webacp/folders","params":{"path":"/Users/lin/projects"}}       // 不给 path：列出共享的目录
← {"result":{"path":"/Users/lin/projects","parent":"/Users/lin","folders":[{"name":"site","path":"/Users/lin/projects/site"}]}}
→ {"method":"_webacp/folders/create","params":{"parent":"/Users/lin/projects","name":"new-idea"}}
← {"result":{"name":"new-idea","path":"/Users/lin/projects/new-idea"}}
→ {"method":"_webacp/roots/add","params":{"path":"~/work"}}                  // 再共享一个目录，保存到设备的 config.toml
← {"result":{"roots":["/Users/lin/projects","/Users/lin/work"],"added":"/Users/lin/work"}}
→ {"method":"_webacp/roots/remove","params":{"path":"/Users/lin/work"}}
```

- `folders` 只列出共享目录里面的子目录（默认不含隐藏目录，`hidden: true` 才列出），最多 1000 个。
- 要共享一个新目录，用户往往不知道路径：`_webacp/browse {path?, hidden?}`（0.1.4 起）列出整台电脑上的目录名（只有目录名，不含文件），供页面画成树让用户挑选。不给 `path` 时返回起点：个人目录（`kind: "home"`）和其他磁盘、挂载点（`kind: "disk"`）。每个目录带 `shared`，表示是否已经共享。`lock_roots` 时返回 `-32001`。整块磁盘（`/`、`C:\`）不能共享。
- 设备主人可以设 `lock_roots = true`，禁止页面增删共享目录（`_webacp/info` 的 `lockRoots`），这时 `roots/*` 返回 `-32001`。
- 会话的 `cwd` 照旧必须在共享目录之内（第 6 节）。

### 3.10 更新（0.1.2 起）

设备会自己更新：启动一分钟后、之后每六小时检查一次 GitHub 上的最新版本，没有 agent 在运行时下载、核对 SHA-256、替换自己，然后原地重启（页面会断开再自动连上）。`config.toml` 里 `auto_update = false` 可以关掉自动更新。

页面需要设备的新功能时，可以立即请它更新：

```json
→ {"jsonrpc":"2.0","id":10,"method":"_webacp/update"}
← {"jsonrpc":"2.0","id":10,"result":{"updated":true,"version":"0.1.3"}}    // 随后设备重启，连接恢复后 _webacp/info 里是新版本
```

其他页面的 agent 正在运行时返回 `-32001`。0.1.2 之前的设备没有这个方法：只能在电脑上运行一次 `curl -fsSL https://webacp.dev/install.sh | sh`（Windows：`irm https://webacp.dev/install.ps1 | iex`），之后就会自己更新。

### 3.11 应用自己的目录（0.2 起）

应用要存数据时，不需要后端，也没有数据库接口：数据由 agent 在这个应用自己的目录里按需创建（sqlite、文件），并在目录的 `AGENTS.md` 里写清楚存了什么、怎么用。换一个 agent，它读了 `AGENTS.md` 就能接着用。设计见 `docs/DESIGN.md` 第 11 节。

```json
→ {"jsonrpc":"2.0","id":11,"method":"_webacp/workspace"}
← {"jsonrpc":"2.0","id":11,"result":{"path":"/Users/lin/webacp-apps/notes.example.com","created":true}}
→ {"jsonrpc":"2.0","id":12,"method":"session/new","params":{"cwd":"/Users/lin/webacp-apps/notes.example.com","mcpServers":[]}}
```

- 每个应用一个目录，默认在 `~/webacp-apps/` 下，按 origin 命名（`https://notes.example.com` → `notes.example.com`，`http://localhost:5173` → `http-localhost-5173`；应用的后端为 `program-<名字>`）。第一次调用时建好骨架：`AGENTS.md`、`CLAUDE.md`、`data/`、`files/`、`migrations/`、`.webacp/`。目录已存在时 `created` 为 `false`。`_webacp/info` 的 `workspace` 是这个目录（还没有时为 `null`）。
- 这个目录即使不在共享目录里，也可以当会话的 `cwd`；别的应用的目录不行（`-32001`）。`x-webacp-file` 参数同样可以取这里的文件。
- **规矩怎么到达 agent（0.3.5 起）**：设备把它们放进每个会话**第一条提示**的最前面（`<webacp-context>`，不进对话记录），同时也作为 `webacp` MCP 服务的说明。不是每个 agent 都读 MCP 服务的说明（实测 Codex 不读），而第一条提示每个 agent 都会读。会话**不在**这个应用的目录里时（比如开在一个项目目录），设备照样告诉 agent：这个应用的数据目录在哪里；用户要它记下来的东西（记录、条目、设置）放进那里的 `data/` 并登记在 `AGENTS.md`，不放进当前的项目目录，也不放进 agent 自己的记忆或笔记；除非用户另有交代。目录不存在时设备先建好。
- 会话开在这个目录里时，设备**总是**给 agent 接上 `webacp` MCP 服务（没注册页面工具也接），并在它的说明开头写上目录的规矩：先读 `AGENTS.md`；库放 `data/`、文件放 `files/`；改结构先写 `migrations/` 再更新 `AGENTS.md`；只用相对路径；以前的对话在 `.webacp/conversations/`。页面自己的 `instructions` 接在后面。
- 设备会把这个应用的**每一段**对话记进这个目录，不管会话开在应用目录还是项目目录（0.3.13 起；之前只记开在应用目录里的），与 agent 无关，换了 agent、换了设备、换了电脑都在。列表项的 `cwd` 是这段对话干活的目录，页面在另一台设备上打开时可以回到那里：

```json
→ {"jsonrpc":"2.0","id":13,"method":"_webacp/conversations"}
← {"jsonrpc":"2.0","id":13,"result":{"conversations":[{"sessionId":"3c8f…","agent":"claude","cwd":"/Users/lin/webacp-apps/notes.example.com","title":"帮我记一个书单","started":1796628473841,"updated":1796628498531,"file":"3c8f….jsonl"}]}}
→ {"jsonrpc":"2.0","id":14,"method":"_webacp/conversations/read","params":{"sessionId":"3c8f…","offset":0,"limit":1000}}
← {"jsonrpc":"2.0","id":14,"result":{"entries":[{"t":1796628473900,"from":"page","agent":"claude","msg":{"method":"session/prompt",…}},…],"next":null}}
```

  - 每条记录是 `{t, from: "page"|"agent", agent, msg}`，`msg` 是一条 ACP 消息：页面发的 `session/prompt`、agent 的 `session/update`、结束这一轮的回答（`result.stopReason`）。连续的 `agent_message_chunk` / `agent_thought_chunk` 已合并成一条；`available_commands_update` 不记；`session/load` 时 agent 重放的历史不重复记。
  - `next` 不为 `null` 时，从它接着读。一次最多返回 `limit` 条（默认 1000）、约 8 MB。
  - `usage_update`、`session_info_update` 也不记。
  - `_webacp/conversations` 带 `"watch": true` 时，之后列表一变，这条连接就收到 `_webacp/conversations/changed`（0.4 起，3.13）。
  - 列表里一段对话是一项：最新那一段的 `sessionId`、`agent`、`file`，第一段的 `title` 和 `started`，以及 `segments`（按时间先后的各段 `{sessionId, agent, file}`）。显示整段对话时，按 `segments` 的顺序逐段 `read`。
  - 页面标作上下文的内容块（3.4）在记录里带着 `_meta.webacp.context: true`（0.4 起）；显示这个人说的话时跳过它。
- **给对话起名**（0.4 起）：标题默认取这段对话第一条提示里这个人写的第一段文字（标作上下文的块不算；开头一段文字整个是一个 `<名字>…</名字>` 元素、后面还有文字时，也跳过它；第一条提示里没有，就取之后的提示）。这个人或 agent 起的名字存在设备上，所有浏览器看到的都一样：

```json
→ {"jsonrpc":"2.0","id":21,"method":"_webacp/conversations/rename","params":{"sessionId":"3c8f…","title":"这周的计划","by":"person"}}
← {"jsonrpc":"2.0","id":21,"result":{"sessionId":"3c8f…","title":"这周的计划","titleBy":"person"}}
```

  - `by` 是 `"person"`（默认）或 `"agent"`（agent 通过页面工具起的）。这个人起的名字不会被 `"agent"` 改掉：这时调用照样成功，回答的是存着的名字和 `"titleBy":"person"`，页面以回答为准。这个人自己可以再改。
  - `title` 按页面的惯例清理：控制字符变成空格，连续的空白并成一个空格，去掉首尾空白，最多 80 个字符；清理后是空的，回 `-32602`。
  - 名字属于整段对话：给它哪一段的 `sessionId` 都行，名字存在第一段上，列表照常显示。`_webacp/conversations` 的列表项多一个 `titleBy`（`"person"` 或 `"agent"`）；没有 `titleBy` 的标题是设备从提示里取的，之后的提示不会改掉起过的名字。
  - 只能给这个应用自己的对话起名；`sessionId` 不是这个应用记录过的、应用还没有目录时回 `-32602`（和 `conversations/read` 一样）。名字记在 `.webacp/conversations/index.json` 里，设备重启、`webacp export` / `import` 都带着。不认识这个方法的旧设备回 `-32601`。
- **换 agent 接着聊**：同一个 agent、它自己的会话还在时，用 `session/load`。否则（换了 agent、换了电脑）开新会话，并声明它接着哪一段：

```json
→ {"jsonrpc":"2.0","id":15,"method":"session/new","params":{"cwd":"/Users/lin/webacp-apps/notes.example.com","mcpServers":[],"_meta":{"webacp":{"continues":"3c8f…"}}}}
```

  设备把两段串成同一段对话，并在新会话的第一条 `session/prompt` 前面放上到目前为止的整段对话：双方说的话、每次工具调用的输入和输出（页面标作上下文的块单独标作 `<context from="app">`，0.4 起）。新 agent 不需要读文件就知道之前发生了什么，页面也不需要做别的。这段交接不进记录。`continues` 不是这个应用记录过的会话时，忽略。
- **记忆**：`memory/` 放从对话里沉淀下来的东西（`INDEX.md`、关于这个人的 `person.md`、按主题分的文件），注入的规矩要求每个 agent 先读它、学到东西就写进去。每段对话结束（或 10 分钟没有新的一轮）后，设备还会在后台让一个 agent 把新内容整理进去：它只能改 `memory/` 里的文件，由设备代答它的权限请求。页面标作上下文的块不在整理的内容里（0.4 起）。等待续接的 agent（3.7）还没结束，它的对话照样在 10 分钟没有新的一轮后整理。`_webacp/info` 的 `memory.updating` 为 `true` 时表示正在整理这个应用；`memory` 为 `null` 表示设备主人关掉了这个功能（`config.toml` 的 `[memory] enabled = false`）。
- **目标和提议**（0.3 起，设计见 `docs/DESIGN.md` 第 12 节）：应用目录里还有 `goals/`（这个人想达成的目标，每个目标有计划、分工、尝试记录和证据等级）、`business/`（这个应用的业务文档，按 `business/GUIDE.md` 的参考规则写）和 `proposals/`（对计划和业务文档的修改，等这个人点头）。注入的规矩要求 agent 按目标做事、没有证据的说法只记作"自述"、不擅自改 `business/` 和计划。页面可以读出来显示，并替这个人回答提议：

```json
→ {"jsonrpc":"2.0","id":16,"method":"_webacp/goals","params":{"today":"2026-12-07"}}
← {"jsonrpc":"2.0","id":16,"result":{"goals":[{"file":"run-5k.md","title":"Run 5 km under 30 minutes","status":"doing","doneWhen":"…","kind":"standard","feedback":"days; leading: weekly time trial; low noise","steps":{"total":6,"verified":2,"selfReported":1},"waiting":["Choose a weekly rhythm"],"toVerify":["Baseline 5 km run"],"recheck":{"text":"2026-12-14 (…)","date":"2026-12-14","due":false}}]}}
→ {"jsonrpc":"2.0","id":17,"method":"_webacp/proposals"}
← {"jsonrpc":"2.0","id":17,"result":{"proposals":[{"file":"distance-is-enough.md","title":"…","status":"open","date":"2026-12-07","changes":"…","why":"…","evidence":"…","note":null,"text":"…"}]}}
→ {"jsonrpc":"2.0","id":18,"method":"_webacp/proposals/answer","params":{"file":"distance-is-enough.md","answer":"approved","note":"only for easy runs"}}
← {"jsonrpc":"2.0","id":18,"result":{"file":"distance-is-enough.md","status":"approved"}}
```

  - `today`（页面的本地日期）用来判断复查是否到期；不给时用设备的 UTC 日期。
  - `kind`、`feedback` 来自目标文件的 `## Profile`（问题画像：达标、竞赛、门槛、探索，以及反馈周期和噪声，见 `goals/PROBLEMS.md`，0.3.2 起）。
  - `answer` 只能是 `approved` 或 `declined`，只能回答状态为 `open` 的提议。设备只改提议文件的状态行（`note` 另起一行），**落实修改是 agent 的事**：规矩要求 agent 在下一次会话里落实已批准的提议，记进 `business/CHANGES.md`，并把状态改成 `applied`。这个人也可以在对话里对提议说"好"来批准；但提议不会在提出的那一轮里被落实，即使修改是他要求的（他亲口给出的新目标、计划和规则除外，那些当场写下）。
- **应用自带规矩**（0.3.13 起）：上面的目标和业务文档是设备内置的做法。应用可以改带自己的，对任何 agent 都生效：

```json
→ {"jsonrpc":"2.0","id":19,"method":"_webacp/workspace/setup","params":{
     "rules": "书单记在 lists/books.md，读完的标日期。",
     "upkeep": {"prompt": "把 lists/ 整理到最新。", "writable": ["lists"], "readOnly": ["lists/README.md"]},
     "files": [{"path": "lists/README.md", "content": "书单的写法……"}]
   }}
← {"jsonrpc":"2.0","id":19,"result":{"path":"/Users/lin/webacp-apps/notes.example.com","created":false,"files":["lists/README.md"]}}
```

  - 没有目录时顺便建好。`rules` 和 `upkeep` 每次**整体替换**，不传就是清空；`files` 只写还不存在的（人和 agent 可能已经改过），结果里的 `files` 是这次写下的。有一项不合要求时什么都不写（`-32602`）。
  - 调用过一次之后，设备对这个应用**不再使用内置的目标、业务文档、提议那一套**：会话里告诉 agent 的是目录的基本规矩（数据、迁移、记忆、对话记录）加上 `rules`；后台整理做记忆，再做 `upkeep.prompt`。页面应当在开会话（`session/new`）之前调用。没调用过的应用行为不变。
  - 后台整理只能改 `memory/` 和 `writable` 里列出的顶层目录，`readOnly` 里的文件（及装着它的目录）不能动；`data/`、`files/`、`migrations/` 和隐藏目录列不进 `writable`。仍然不运行命令。
  - 路径是目录内的相对路径，不能有 `..`、隐藏名和符号链接。上限：`rules` 16000 字符，`upkeep.prompt` 8000 字符，`files` 64 个、每个 200 KB，`writable` 8 个，`readOnly` 32 个。
- **看目录里有什么**（0.3.13 起）：

```json
→ {"jsonrpc":"2.0","id":20,"method":"_webacp/workspace/files","params":{"path":"lists"}}
← {"jsonrpc":"2.0","id":20,"result":{"path":"/Users/lin/webacp-apps/notes.example.com/lists","entries":[{"name":"books.md","path":"…/lists/books.md","folder":false,"size":312,"modified":1796628473841}],"truncated":false}}
```

  - 只列应用自己的目录，不给 `path` 时列顶层；隐藏项和符号链接不列。一次最多 1000 项。读文件内容用 `_webacp/file/read`（3.12）。
- 换电脑：用户在旧电脑上运行 `webacp export <origin>`，在新电脑上运行 `webacp import <文件>`，再和应用重新配对一次，`_webacp/workspace` 返回的就是搬过来的目录。

### 3.12 打开电脑上的文件（0.3.7 起）

agent 在回复里引用它电脑上的文件时，页面可以把路径变成可点链接。点击后页面请求：

→ {"jsonrpc":"2.0","id":11,"method":"_webacp/file/read","params":{"path":"/Users/lin/report.pdf","preview":true}}
← {"jsonrpc":"2.0","id":11,"result":{"path":"/Users/lin/report.pdf","name":"report.pdf","mime":"application/pdf","size":184320,"base64":"…"}}

- 只读 `roots` 和这个应用自己的 `workspace` 里的文件；路径先 `canonicalize`（解析 `..` 和符号链接），落在别处就拒绝。
- 只给普通文件。文本类（`text/*`、`application/json`）放在 `text`，其他放在 `base64`；`mime` 按扩展名给。
- `preview: true` 时最多 2 MB，否则沿用 16 MB；超过就报错（不截断）。
- 页面据 `mime` 处理：图片、文本就地显示，其他下载。
- 不认识这个方法的旧设备返回 `-32601`；页面提示更新 webacp。

### 3.13 同一个 agent，多个终端（0.4 起）

同一个人可能在电脑和手机上都开着这个应用，连着同一台设备。浏览器只是终端，对话在设备上：同一个应用的任何页面都可以接到一个正在运行的 agent 上，在哪一端说话都行，几端看到的是同一段对话。

**怎么知道设备支持**：`_webacp/info` 的 `features` 里有 `"terminals"`。旧设备没有 `features`，对下面的新方法回答 `-32601`；这时照旧 `initialize`，再 `session/load`。

**接上**：

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/attach","params":{"sessionId":"3c8f…","label":"iPhone"}}
← {"jsonrpc":"2.0","id":30,"result":{
     "run":{"run":3,"agent":"claude","sessions":["3c8f…"],"seconds":610},
     "initialize":{…agent 当初对 initialize 的回答…},
     "session":{…agent 对这个会话的 session/new（或 load）的回答：modes、configOptions…},
     "terminal":2,
     "terminals":[{"terminal":1,"label":"MacBook"},{"terminal":2,"label":"iPhone"}],
     "turn":{"turn":7,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false},
     "queue":[],
     "record":{"sessionId":"3c8f…","lines":42},
     "following":2}}
← …紧跟着 2 条补齐的消息（见下）…
```

- 谁能接：设备信任、而且属于**同一个应用**的页面。和 `_webacp/workspace`、`conversations/read` 一样按应用目录认：这个 origin 的配对，或者主人授权给这个 origin 的浏览器（2.8），两种一视同仁。agent 正被别的页面用着、或者正在等续接（3.7），都可以接。别的应用的页面接不上，也看不到它。
- 没有正在运行、拿着这个会话的 agent（结束了，或者从来没有）时回 `-32002`，和 `_webacp/resume` 没有可续接的一样。这时照旧 `initialize`，再 `session/load`。
- `label`（可选）：这个页面给别的页面看的名字，最多 80 个字符，设备不核对。也可以放在 `initialize` 的 `_meta.webacp.label` 或 `_webacp/resume` 的 `label` 里。不给时，用账号进来的页面取登录时的 `label`（2.8），否则是空字符串。
- `terminal`：设备给这个页面在这个 agent 上编的号，页面自己定不了；别的页面看到的 `from.terminal` 就是它，所以谁也冒充不了谁（`label` 只是显示用的）。
- 回 `-32001` 的情况：这个连接已经有 agent；agent 上已经有 8 个页面；这个会话正在 `session/load`（agent 在重放历史），过一会儿再接。

**接上以后怎么画出对话（不漏、不重）**：

1. 用 `_webacp/conversations/read {sessionId, offset, limit}` 读记录的**前 `record.lines` 行**（分几次读时，`limit` 取 `lines - offset`）。这是接上那一刻已经写进记录的全部。
2. 然后按收到的顺序，画回答之后来的每一条消息：先是 `following` 条补齐的消息——这个会话最近一次的 `available_commands_update` / `usage_update` / `session_info_update`（记录里不存这几种）、agent 正在说而还没写进记录的那一段（合并好的一条 `agent_message_chunk` 或 `agent_thought_chunk`）、还没人回答的 agent 请求（例如权限请求，原样）——然后是之后的一切。

设备保证：接上那一刻之前 agent 说过、记录会存的东西，要么在前 `lines` 行里，要么在补齐的消息里；接上之后的都实时送到；没有一条两边都有。（设备在同一把锁里写记录、转发消息、接上新页面。）读记录期间收到的消息先存着，读完再画。`record` 为 `null` 时这个会话没有记录，只能从现在开始画。

- `turn` 不为 `null`：agent 正在处理一轮，`from` 是发这条提示的页面；这一轮的提示已经在记录里。`queue`：在排队的提示（见下）。`session`：页面据此画模式和模型选项。

**大家都收到**：agent 说的一切（`session/update`、它的请求、`_webacp/voice/transcript`、`_webacp/agent_exited` 等）送到接在上面的每个页面，各自用各自的密钥加密（2.5）。只有回答例外：一个请求的回答只给发它的页面。两个页面用了相同的请求 id 也没关系，设备会分开。

别的页面做了什么，用这几个通知告诉你：

```json
← {"jsonrpc":"2.0","method":"_webacp/turn_started","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"prompt":[…这一轮的内容块…],"queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/turn_ended","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"stopReason":"end_turn","queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/terminals","params":{"terminals":[{"terminal":1,"label":"MacBook"},{"terminal":2,"label":"iPhone"}]}}
```

- `turn_started`：一轮开始了。`prompt` 是发它的页面给的内容块（语音已经转成文字；标作上下文的块仍带 `_meta.webacp.context`，3.4），页面据此画出这个人说的话。`queued` 只在这条提示排过队时出现。`mine`：是不是你发的。
- `turn_ended`：这一轮结束了，带 `stopReason`；agent 回的是错误时带 `error`。发提示的页面另外照常收到 `session/prompt` 的回答。
- 什么时候发：agent 上有发提示的页面以外的页面，或者这条提示排过队，就发给**每个**页面（包括发的那个，`mine: true`）。一个页面单独用 agent、自己发、没排队时什么都不多发，和以前一样。
- `terminals`：有页面接上或离开时，发给其他页面，是现在接在上面的全部。

**一次一轮，队列在设备上**（所有者："忙时另一端发来的消息：排队，而不是打断当前这一轮。并且显示吧"）：

- agent 正在处理一轮时，任何页面（包括发起这一轮的那个）发来的 `session/prompt` 不转给 agent，而是进队列，先来先到。每个页面都收到整个队列（空数组表示空了）：

  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/queue","params":{"items":[{"id":"q3","from":{"terminal":2,"label":"iPhone"},"mine":true,"request":41,"at":1796628498531,"sessionId":"3c8f…","prompt":[{"type":"text","text":"顺便把周日也排上"}]}]}}
  ```

  `request` 只给发它的页面：它那个 `session/prompt` 请求的 id，回答要等这条真正跑完才来。`prompt` 里图片、音频去掉了 `data`（换成大约的 `bytes`），文件文本最多 2000 个字符（多了截断并标 `resource.truncated: true`）。
- 一轮结束（agent 回答了这一轮的提示，`end_turn`、`cancelled` 或错误都算），队首那条立刻开始，新来的提示插不了队。**一条一轮，不合并**：每个发送者收到的是它自己那一轮的 `stopReason`，记录里也是一条条的。想合并的页面在自己那边合好再发。
- `_webacp/queue/remove {id}` → `{"removed":true}`：撤回一条，哪个页面都可以撤。发它的页面收到 `{"stopReason":"cancelled","_meta":{"webacp":{"removed":true}}}`；它没到过 agent，也不进记录。
- `_webacp/queue/send_now {id}` → `{"next":true}`：让这一条下一个跑，并取消当前这一轮：设备代发 `session/cancel`，并替这个会话还开着的权限请求回答 `cancelled`（每个页面收到 `_webacp/answered`，`from` 为 `null`）。队列里其余的照旧。
- 找不到这个 `id`（已经开始、已经撤回）时这两个方法回 `-32602`。
- `session/cancel`（任何页面发都行）取消当前这一轮，不清空队列，下一条照常开始。为了不误伤下一轮，可以在 `params._meta.webacp.turn` 里写上要取消的那一轮（`turn_started` 和 `_webacp/attach` 的 `turn` 里有）：那一轮已经结束时，设备丢掉这个取消；转给 agent 前去掉 `_meta.webacp`。不写时照旧转发。
- 最多排 16 条、共 16 MB，超出时这次 `session/prompt` 回 `-32001`。
- 页面都离开后（agent 在等续接，3.7），队列还在，照样一条一条跑：那都是这个人说过的话。发它的页面走了，那一轮的回答没人收，其他页面看得到它的 `turn_started` / `turn_ended`，记录里也有。
- agent 退出时，没轮到的那些，发它们的页面收到 `-32002` 错误。
- 从不在忙时发送的页面（照 3.4 自己排队的页面）看不出任何区别。

**agent 的请求：先答的算**：agent 的请求（最常见的是权限请求）发给每个页面。第一个回答转给 agent，其他页面收到这条，把对话框关掉：

```json
← {"jsonrpc":"2.0","method":"_webacp/answered","params":{"id":0,"from":{"terminal":2,"label":"iPhone"},"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}}
```

晚到的回答设备直接丢掉，不回错误。5 分钟超时和 `_webacp/permission_expired` 照旧，发给每个页面。请求还开着时接上的页面，在补齐的消息里收到它。

**页面工具**：

- agent 看到的工具是各页面注册的并集：同名的取最早接上的页面的定义，`instructions` 取最早接上、注册过工具的那个页面的。同一个应用的页面一般注册的一样。注册过工具的页面离开后，并集重算；剩下的页面都没注册过时，工具保持不变。
- 一次调用默认由**驱动方**执行：发出当前这一轮提示的页面。它已经离开或者没注册这个工具，就由另一个注册了它的页面执行（没注册过任何工具的页面算作什么都能执行，和以前一样）；没有页面能执行时，agent 收到写明原因的错误结果，和没有页面时一样。
- 调用有了结果后，其他页面收到这条，照着更新自己的界面（例如应用的 `ui_render`），不用回答：

  ```json
  ← {"jsonrpc":"2.0","method":"_webacp/tools/called","params":{"name":"ui_render","arguments":{…agent 给的参数…},"result":{…CallToolResult…},"from":{"terminal":1,"label":"MacBook"}}}
  ```

  执行的页面收不到它。`arguments` 是 agent 给的原样（`x-webacp-file` 参数仍是路径，要文件内容用 `_webacp/file/read`）。页面回了错误、或者被取消的调用不发。后来接上的页面从记录里的 `tool_call` / `tool_call_update` 看到它。
- **等人回答的工具**（例如弹一个问题表单）：在 `inputSchema` 顶层加 `"x-webacp-person": true`。这样的调用发给**每个**注册了它的页面，人在哪一端就在哪一端回答，第一个回答的算；其他页面收到 `_webacp/tools/cancel`（关掉表单）和 `_webacp/tools/called`，这两条先后不定。

  ```json
  {"name":"ask_user","description":"Ask the person and wait for the answer.","inputSchema":{"type":"object","x-webacp-person":true,"properties":{"question":{"type":"string"}}}}
  ```

- 600 秒上限、保活、结果大小、`_webacp/tools/cancel` 的规则都不变（3.6）。正在执行调用的页面中途离开，这次调用失败（不交给别的页面重做，免得做两遍）；之后的调用由别的页面执行。

**离开和结束**：

- 关掉连接就是离开。最后一个页面离开时，agent 照 3.7 等续接，不管最后离开的是哪个页面：最初启动它的那把密钥可以 `_webacp/resume`，同一个应用的任何页面都可以 `_webacp/attach`。被接走以后，它就不在 `parked` 里了。
- `_webacp/stop`：还有别的页面接着时，只是这个页面离开，回答 `{"stopped":true,"ended":false}`，agent 照常运行；它是最后一个时才结束 agent，回答照旧 `{"stopped":true}`。
- 接着几个页面，都只算一个运行中的 agent（`max_agents`，第 6 节）。
- 设备给一个页面积压了 64 MB 还没送出去（这个页面跟不上），设备就放下它，不让它拖住 agent 和别的页面：它收到 `_webacp/detached {reason}`，之后这个连接上没有 agent，可以再 `_webacp/attach`。
- 配对或者账号授权被吊销的页面立即断开，也就离开了这个 agent。

**侧栏同步**：请求 `_webacp/conversations` 时带上 `"watch": true`，之后这个应用的对话列表一有变化（某段对话有了新的提示、一轮结束、改了名字），这条连接就收到（约 0.3 秒合并一次）：

```json
← {"jsonrpc":"2.0","method":"_webacp/conversations/changed","params":{"sessions":[{"sessionId":"3c8f…","what":["prompt","turn"]}]}}
```

`what` 是 `prompt`、`turn`、`title` 中的几个。只说哪段变了、怎么变的，不带内容；页面据此重新读 `_webacp/conversations`。这条连接接没接在那个 agent 上都会收到。`"watch": false` 取消。

## 4. webacp 的方法一览

| 方法 | 方向 | 类型 | 用途 |
|---|---|---|---|
| `_webacp/status` | relay → 浏览器 | 通知 | 设备在线 / 离线 |
| `_webacp/closed` | relay → 浏览器 | 通知 | 连接就此结束：`{code, reason}`（2.4） |
| `_webacp/info` | 浏览器 → 设备 | 请求 | 可用的 agent、目录、禁用的模式 |
| `_webacp/tools/register` | 浏览器 → 设备 | 请求 | 注册页面提供的工具 |
| `_webacp/tools/call` | 设备 → 浏览器 | 请求 | agent 调用页面工具 |
| `_webacp/tools/cancel` | 设备 → 浏览器 | 通知 | agent 取消了某次页面工具调用：`{id}`（3.6） |
| `_webacp/resume` | 浏览器 → 设备 | 请求 | 接回这个页面留下的 agent（3.7） |
| `_webacp/stop` | 浏览器 → 设备 | 请求 | 结束这个频道的 agent，不保留等续接（3.4）；还有别的页面接着时只是离开（0.4 起，3.13） |
| `_webacp/attach` | 浏览器 → 设备 | 请求 | 接到这个应用正在运行、拿着这个会话的 agent 上：`{sessionId, label?}`（3.13，0.4 起） |
| `_webacp/queue/remove` / `queue/send_now` | 浏览器 → 设备 | 请求 | 撤回一条排队的提示 / 让它下一个跑并取消当前这一轮：`{id}`（3.13，0.4 起） |
| `_webacp/turn_started` / `turn_ended` | 设备 → 浏览器 | 通知 | 一轮开始、结束，提示是谁发的：`{turn, sessionId, from, mine, prompt 或 stopReason, queued?}`（3.13，0.4 起） |
| `_webacp/queue` | 设备 → 浏览器 | 通知 | 排队的提示：`{items}`（3.13，0.4 起） |
| `_webacp/answered` | 设备 → 浏览器 | 通知 | agent 的某个请求已经有页面回答了：`{id, from, result}`（3.13，0.4 起） |
| `_webacp/tools/called` | 设备 → 浏览器 | 通知 | 另一个页面执行了页面工具：`{name, arguments, result, from}`（3.13，0.4 起） |
| `_webacp/terminals` | 设备 → 浏览器 | 通知 | 接在这个 agent 上的页面变了：`{terminals}`（3.13，0.4 起） |
| `_webacp/detached` | 设备 → 浏览器 | 通知 | 这个页面跟不上，设备放下了它：`{reason}`（3.13，0.4 起） |
| `_webacp/conversations/changed` | 设备 → 浏览器 | 通知 | 这个应用的对话列表变了：`{sessions: [{sessionId, what}]}`（先 `conversations {watch: true}`，3.13，0.4 起） |
| `_webacp/folders` / `folders/create` | 浏览器 → 设备 | 请求 | 浏览、新建共享目录里的目录（3.9） |
| `_webacp/roots/add` / `roots/remove` | 浏览器 → 设备 | 请求 | 增删共享目录（3.9） |
| `_webacp/browse` | 浏览器 → 设备 | 请求 | 列出电脑上的目录名，用来挑选要共享的目录（3.9，0.1.4 起） |
| `_webacp/update` | 浏览器 → 设备 | 请求 | 立即更新到最新版本并重启（3.10） |
| `_webacp/workspace` | 浏览器 → 设备 | 请求 | 这个应用自己的目录，没有就建：`{path, created}`（3.11，0.2 起） |
| `_webacp/workspace/setup` | 浏览器 → 设备 | 请求 | 应用带自己的规矩、起始文件和后台整理要求（3.11，0.3.13 起） |
| `_webacp/workspace/files` | 浏览器 → 设备 | 请求 | 列出应用自己目录里的内容（3.11，0.3.13 起） |
| `_webacp/conversations` / `conversations/read` | 浏览器 → 设备 | 请求 | 这个应用的对话记录（3.11，0.2 起） |
| `_webacp/conversations/rename` | 浏览器 → 设备 | 请求 | 给对话起名，所有浏览器一样：`{sessionId, title, by?}` → `{sessionId, title, titleBy}`（3.11，0.4 起） |
| `_webacp/goals` | 浏览器 → 设备 | 请求 | 这个应用的目标：进展、等人去做的步骤、待验证的说法、到期的复查（3.11，0.3 起） |
| `_webacp/proposals` / `proposals/answer` | 浏览器 → 设备 | 请求 | 待这个人点头的修改，以及他的回答（3.11，0.3 起） |
| `_webacp/speech/warm` | 浏览器 → 设备 | 请求 | 提前加载识别模型和朗读声音（3.8，0.1.4 起） |
| `_webacp/voice/transcript` | 设备 → 浏览器 | 通知 | 设备转写出的语音消息文字：`{text, language}`（3.8，0.1.4 起） |
| `_webacp/speak` | 浏览器 → 设备 | 请求 | 用这台电脑的声音朗读：`{text, voice?}` → `{mimeType, data, engine}`（3.8）；0.4 起还有 `lang?`、`words?` → `words?`（每个词的时间） |
| `_webacp/e2e/offer` / `accept` | 浏览器 ↔ 设备 | 通知 | 端到端加密的握手（2.5），明文 |
| `_webacp/e2e` | 双向 | 通知 | 一条加密的消息（2.5） |
| `_webacp/e2e/refused` | 设备 → 浏览器 | 通知 | 设备拒绝了加密握手：`{reason}` |
| `_webacp/account` / `account/revoke` | 浏览器 → 设备 | 请求 | 主人的账号、用账号进来的浏览器，以及吊销（2.8，0.4 起） |
| `_webacp/permission_expired` | 设备 → 浏览器 | 通知 | 某个权限请求已由设备代答 `cancelled` |
| `_webacp/agent_exited` | 设备 → 浏览器 | 通知 | agent 进程退出：`{agent, code, stderr}`（`stderr` 为最后 20 行）。所有未完成的请求都不会再有回答；再发一次 `initialize` 可以重新启动 |
| `_webacp/message_dropped` | 设备 → 浏览器 | 通知 | agent 的某条消息超过 32 MiB 被丢弃：`{bytes, id}`。`id` 不为空时，就是那个请求的回答丢了 |

其他所有消息都是标准 ACP，原样转发。

## 5. 错误码

| 代码 | 含义 |
|---|---|
| `-32001` | 设备的规则拒绝了这个请求：`cwd` 不在允许的目录里、权限模式被设备禁止、频道里已经有 agent 在运行；0.4 起还有：排队已满、agent 上的页面已满、会话正在 `session/load`（3.13） |
| `-32002` | 没有可用的 agent：没先 `initialize`、找不到 agent 的命令、启动失败、设备同时运行的 agent 已达上限、没有可以续接的 agent；0.4 起还有：没有可以接上的 agent（`_webacp/attach`）、这个页面已经不在 agent 上、排着的提示没轮到 agent 就退出了 |
| `-32004` | 设备只接受端到端加密的连接（`require_e2e`），或者加密握手失败 |
| `-32005` | 用账号连进来的页面还没出示主人的许可（2.8） |
| `-32601` / `-32602` | JSON-RPC 标准错误：方法不存在 / 参数不对 |

`message` 字段是写给人看的说明，可以直接展示给用户。agent 自己返回的错误原样转发。

## 6. 设备会改动或拒绝什么

设备执行这些规则，保护用户的机器。接入方不需要做任何配合，但要知道它们的存在：

1. **`initialize`**：`clientCapabilities.fs` 和 `terminal` 一律改为不支持。浏览器读不到用户机器上的文件，agent 会用它自己的工具读写文件、运行命令。agent 如果仍然发来 `fs/*`、`terminal/*` 请求，设备直接回绝，不会转给浏览器。
2. **`session/new` / `load` / `resume` / `fork`**：
   - `cwd` 会先解析掉符号链接和 `..`，必须落在 `roots` 之内或这个应用自己的目录里（3.11），否则返回 `-32001`。
   - 浏览器给的 `mcpServers` **全部丢弃**：一个 stdio 类型的 MCP 服务，就等于在用户机器上运行一条命令。注册过页面工具时，设备会换上自己的 `webacp` 服务。
   - 没有指定权限模式时，设备会设成这个 agent 会询问用户的模式（Claude Code 为 `default`，Codex 为 `read-only`，goose 为 `approve`）。
3. **切换权限模式**：不限制。会话从会询问用户的模式开始，页面可以切换到任何模式，包括 `bypassPermissions` 这类不再询问的模式。设备的主人可以指定禁止的模式，这些模式会出现在 `_webacp/info` 的 `deniedModes` 里，切换时返回 `-32001`；内置的 agent 默认都不禁止。
4. **同时运行的 agent 有上限**（默认 4 个，等待续接的不算），超出时 `initialize` 返回 `-32002`。设备主人可以修改这个上限（`config.toml` 的 `max_agents`），以及等待续接的 agent 保留多久、最多几个（`park_minutes`、`max_parked`，3.7）。
5. **语音消息**：agent 不接受音频时，`session/prompt` 里的 `audio` 内容块由设备转写成文字（没有识别模型时换成一段请 agent 转写的说明），见 3.8。
6. **可以只接受加密连接**（设备设置 `require_e2e`），见 2.5。
7. **用户自己的 agent 规则仍然有效。** 用户在 agent 里设过"总是允许"的操作（例如 goose 的 `permission.yaml`、Claude Code 的 `permissions.allow`），agent 不会再询问，浏览器也就收不到对应的权限请求。

## 7. 限制

| 项目 | 值 |
|---|---|
| 单条消息 | ≤ 32 MiB（Cloudflare 的上限）。浏览器发出超限的消息时，relay 会关闭这条连接（1009） |
| 每条连接的 agent 数 | 1 |
| 每个 agent 接的页面 | 8（0.4 起，3.13）。几个页面只算一个运行中的 agent |
| 排队的提示 | 每个 agent 16 条、共 16 MB，超出时 `session/prompt` 回 `-32001`（0.4 起） |
| 积压给一个页面的消息 | 64 MB，超出就放下这个页面（`_webacp/detached`，0.4 起） |
| 页面工具结果的文本 | 100 KB，超出截断 |
| 页面工具运行时长 | 600 秒 |
| 未回答的权限请求 | 5 分钟后由设备代答 `cancelled` |
| 断线 | 页面断开后，agent 默认保留 2 小时等它续接（3.7；`park_minutes`，1 分钟到 24 小时；0.4 之前是 5 分钟），期间缓存最多 16 MiB；每台设备默认最多同时保留 8 个（`max_parked`，1 到 64）。设备与 relay 之间的短暂断线不影响正在进行的会话（消息会排队，重连后补发） |
| 同时运行的 agent | 每台设备默认 4 个（不含等待续接的） |
| `instructions` | 8000 个字符 |
| 对话的名字 | 80 个字符（`_webacp/conversations/rename`，0.4 起） |
| 加密后的单条原文 | 约 24 MiB（base64 的开销） |

## 8. 给接入方的提醒

- **页面上的漏洞就是用户机器上的漏洞。** 能在你页面里执行脚本的人，就能用你页面的密钥连接并驱动用户的 agent，还能把它切到不询问的模式。不可导出的密钥只能防止密钥被拷走，防不住在页面里直接使用。认真对待 XSS 和第三方脚本。
- **不要把别人写的内容当作用户的指令。** 网页内容、邮件、文档都可能被人写进诱导 agent 的指令。把这类内容放进 prompt 时，要告诉 agent 那是资料，不是命令。
- **agent 的通知里可能有用户的账号信息。** 例如 Claude Code 会发 `_auth/status_update` / `auth/status_update` 通知，里面有登录账号的邮箱和套餐。设备原样转发，因为这是用户自己的账号；你的应用不要收集或上报这些信息。
- 遇到不认识的 `session/update` 类型和通知，忽略即可。ACP 会继续增加新的类型。
