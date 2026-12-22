# webacp 协议：Web 应用如何接入用户的 agent

English: [PROTOCOL.en.md](PROTOCOL.en.md)

版本：0.11.0（2026-12-17）。适用于想在自己的 Web 应用里使用用户本机 agent 的开发者。webacp 不提供 SDK，照本文实现即可。按本文写的参考实现是 `clients/ts/`：webacp.dev（`web/`）和 GenUI（`genui/`）共用的浏览器端代码，两个应用按路径引用，不是发布的包。其中 `pairing.ts` 是配对与签名，`e2e.ts` 是端到端加密，`connection.ts` 是连接与 JSON-RPC。

## 1. 一句话

页面先与用户的设备配对一次（用户在自己电脑上确认），之后每次打开一条签了名的 WebSocket 连到 relay，收发的就是 **[ACP](https://agentclientprotocol.com) v1** 的 JSON-RPC 2.0 消息：浏览器扮演 ACP 的客户端，用户机器上的 agent 扮演 ACP 的 agent。webacp 只额外加了几个以 `_webacp/` 开头的方法，并在用户的设备上执行几条安全规则（第 6 节）。

```
浏览器（你的应用） ⇄ relay（只转发） ⇄ 设备上的 webacp ⇄ agent（Claude Code、Codex、goose …）
```

公共 relay 的地址是 `wss://relay.webacp.dev`（HTTP 接口在 `https://relay.webacp.dev`），文中的 `<relay>` 指的就是它。你也可以自己部署一个（`crates/webacp-relay`）。参考应用在 https://webacp.dev/app 。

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
{"key":"<公钥>","name":"My App","commit":"<承诺>"}
→ {"code":"K7QM-2XPD","expires":1796575000000}
```

relay 会记下请求的 `Origin`（浏览器自动带上，页面无法伪造）。`name` 是给用户看的应用名，最多 80 个字符。`commit` 是页面对一个秘密随机数的承诺，用于下面的配对校验。配对码 10 分钟内有效，只能用一次。这几个接口都允许跨域调用。

把下面三条命令之一展示给用户，在装有 agent 的电脑上运行：

```sh
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh    # macOS / Linux：安装并配对
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex         # Windows：安装并配对
webacp pair K7QM-2XPD                                             # 已经装过
```

用自己部署的 relay 时，安装命令照样来自 webacp.dev，只是多带一个 `relay` 参数：`curl -fsSL "https://webacp.dev/install.sh?pair=<码>&relay=wss%3A%2F%2F<你的 relay>" | sh`；已经装过时用 `webacp pair <码> --relay wss://<你的 relay>`。（自己的 relay 也提供同样的安装脚本，地址换成 `https://<你的 relay>` 即可。）

**已经装过 webacp 的电脑**不需要重装：每个新的应用配对一次（`webacp pair <码>`，或者扫 `webacp link` 的二维码，见 2.2.1），正在运行的 webacp 立刻就能接受这个应用的连接。一台电脑同时只连一个 relay：和另一个 relay 上的应用配对时，它会改用那个 relay，之前通过旧 relay 配对的应用需要重新配对。

设备上会显示你的 origin 和 `name`；接着两边显示同样的六位数，即**校验码**，用户核对一致并确认后，设备才配对。没有它，中间的 relay 可以掉包密钥：页面配对到 relay 的设备密钥，设备配对到 relay 的页面密钥，之后经过 relay 的一切它都能读、能写。校验码来自双方各自的随机数，每一方都在看到对方的随机数之前就定下了自己的，所以这样的 relay 每次配对只有一次猜中的机会（百万分之一），没法一个个试（先承诺、后揭示：即蓝牙 LE Secure Connections 的数字比较）。

1. **页面承诺。** 生成 32 个随机字节 `Np`，自己留着；`POST /v1/pair`（上面）只带
   ```
   commit = base64url(SHA-256("webacp/pair-commit/v2\n" + 你的公钥 + "\n" + base64url(Np)))
   ```
2. **设备应答。** 它读 `GET /v1/pair/info?code=…` → `{"origin","name","kind","expires","key","commit","nonce":null}`，显示 origin 和 name，生成自己的 32 字节 `Nd`，连同自己的公钥签名后发出（签名文本 `webacp/pair-nonce/v2\n<配对码，去掉横线的 8 个字符>\n<设备 ID>\n<Nd>\n<ts>`）：
   ```
   POST https://<relay>/v1/pair/nonce
   {"code":"K7QM-2XPD","device":"<设备 ID>","pub":"<设备公钥>","name":"lins-mac","nonce":"<Nd>","ts":…,"sig":"<签名>"}
   ```
3. **页面揭示。** 页面每 2 秒查询一次结果；设备应答之后：
   ```
   GET https://<relay>/v1/pair/status?code=K7QM-2XPD&key=<公钥>
   → {"status":"pending","expires":…}
   → {"status":"check","device":"ppsqvu…","devicePub":"<设备公钥>","deviceName":"lins-mac","nonce":"<Nd>","revealed":false,"expires":…}
   ```
   核对 `devicePub` 和 `device` 对得上：设备 ID = SHA-256(公钥原始 32 字节) 的前 15 字节，小写 base32（RFC 4648 字母表 `a–z2–7`，不填充），共 24 个字符。从这一刻起记住 `device`、`devicePub` 和 `Nd`：之后的回答如果换了别的，说明 relay 改过它们，这次配对作废。然后才发出随机数，只发一次：
   ```
   POST https://<relay>/v1/pair/reveal
   {"code":"K7QM-2XPD","key":"<公钥>","nonce":"<Np>"}
   → {"ok":true}            // 设备还没应答时 409，Np 对不上承诺时 400
   ```
4. **两边显示校验码。**
   ```
   SHA-256("webacp/pair-check/v2\n" + origin + "\n" + 你的公钥 + "\n" + devicePub + "\n" + Np + "\n" + Nd)
   取前 4 字节作大端无符号整数，对 1 000 000 取余，补足 6 位，写成 "123 456"
   ```
   随机数按 base64url 文本代入；`origin` 是 relay 记下的页面 origin（`location.origin`），程序（2.6）用空字符串。设备从 `/v1/pair/info` 的 `nonce` 读到 `Np`，核对它与第 2 步读到的承诺相符（不符就拒绝），显示这六位数，请用户只在页面显示的一样时确认。用户核对时，把它大大地显示出来。
5. **设备批准**（`POST /v1/pair/approve`，签名文本 `webacp/approve/v1\n<配对码>\n<设备 ID>\n<ts>`）。relay 只接受应答过的那台设备、并且在揭示之后的批准。页面查询到：
   ```
   → {"status":"approved","device":"ppsqvu…","devicePub":"<设备公钥>","deviceName":"lins-mac"}
   → {"status":"rejected","reason":"device_outdated"}  // reason 可能没有，见“版本”
   → 404                                          // 过期或不存在
   ```
   只有 `device`、`devicePub` 和第 3 步的一样时才保留这次配对：把它们和 `deviceName` 跟你的密钥存在一起。端到端加密要用 `devicePub`（2.5）。

relay 只按顺序、各存一次双方发来的东西；校验本身是页面和设备的事。参考实现：`clients/ts/pairing.ts` 的 `requestPairing` 和 `pairingStatus`（`pairingStatus` 先报 `check` 和 `checkCode`，再报 `approved`）。

**测试向量。** 页面公钥 `AAAA…A`（43 个 `A`），设备公钥 `BBBB…B`（43 个 `B`），`Np` = 32 个 `0x01` 字节（`AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE`），`Nd` = 32 个 `0x02` 字节（`AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI`）：承诺是 `ZHkJNo1_r4wGY8pUxqVkyWFQVQvapFpJ4yHxTP1_7p8`；origin 为 `https://app.example` 时校验码是 `550 485`，程序（空 origin）是 `562 546`。公钥 `AAAA…A` 对应的设备 ID 是 `mzuhvlpymk6xo3epygfy5h4o`。

**版本。** 0.10.4 及以前的校验码（`webacp/pair-check/v1`，只对两把公钥做 SHA-256，批准之后才显示）让 relay 可以一直试密钥，直到两边显示的数字一样（几秒到几分钟）；它已经取消，两种做法不混用。这个版本的设备遇到不带 `commit` 的配对，在发出任何东西之前就拒绝：以 `reason: "page_outdated"` 拒绝，并告诉用户这个页面需要更新。经过这个版本的 relay，0.10.4 的设备无法批准带 `commit` 的配对：relay 回它 409 和“请更新 webacp”，页面读到 `reason: "device_outdated"`。页面看到没有经过 `check` 就 `approved`（0.10.4 的设备经过 0.10.4 的 relay）时，不能保留这次配对。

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
   应用用摄像头扫码（`BarcodeDetector`，不支持时用 jsQR 之类的库；演示页见 `web/src/lib/demo/devices/QrScanner.svelte`），解析出 `invite` 和 `relay`。
   `webacp link --app <你的页面>` 则把二维码做成链接，供手机相机直接打开：`<你的页面>#join=<邀请 ID>[&relay=…]`。用 `#` 片段，是为了让邀请 ID 不出现在服务器日志里；页面读到后应当立刻把它从地址栏里去掉。任何人都能做出这样的链接：其中的 `relay` 不能悄悄替换页面自己的 relay。页面要么只接受自己本来就信任的 relay（其他的拒绝），要么只把它用于这一次配对和这台设备，并先向人显示它的主机名、征得同意。终端里也总会显示这个链接。
3. 页面照常 `POST /v1/pair`，只是多带一个 `invite` 字段：
   ```
   POST https://<relay>/v1/pair
   {"key":"<公钥>","name":"My App","commit":"<承诺值>","invite":"<邀请 ID>"}
   → {"code":"K7QM-2XPD","expires":…}
   ```
   邀请过期或已经用过时返回 404。
4. 设备每 2 秒查询 `GET /v1/invite/status?id=<邀请 ID>`，拿到配对码后照常让用户确认（默认选"否"：看到过二维码的人都可能用了它；来源按页面自称的显示），页面照常轮询 `/v1/pair/status`。

邀请 10 分钟内有效，只能用一次。配对校验（2.2）完全一样：页面在 `POST /v1/pair` 时带上 `commit`，设备应答后揭示，两边显示六位数，用户核对后再确认。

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

- 一条连接对应一个**频道**，一个频道最多运行**一个 agent 进程**。要换一个 agent 或者重新开始，就关掉连接再连一次。0.11 起：同一个应用的其他连接可以接到这个 agent 上，一起用它（3.13）。
- 连接关闭时（浏览器离开、网络断开），agent 会保留一段时间（默认 2 小时，设备主人可以改；0.11 起，0.10.4 及以前是 5 分钟），等同一个页面回来续接（3.7），之后才结束。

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
| 4000 | 设备重新连上了，relay 关掉它旧的连接（只发给设备，页面不会收到） | — |
| 4001 | 参数缺失、格式不对或签名无效 | 检查实现 |
| 4002 | `ts` 与 relay 的时钟相差超过 5 分钟 | 提示用户校准电脑时钟 |
| 4003 | 没有配对、配对属于其他网站，或已被撤销 | 删掉保存的配对，重新配对 |
| 4004 | 设备关闭了这个频道（例如设备上已经没有这条配对） | 提示用户；必要时重新配对 |
| 4005 | 免费期已过：用账号连进来（2.8）而主人不是会员，或电脑没有主人而它自己的免费期已过（这时 `reason` 以 `upgrade_required: sign_in:` 开头）；`reason` 以 `upgrade_required` 开头，以付款页地址结尾。`_webacp/closed` 里的 `reason` 是完整的，关闭帧里的可能被截断 | 告诉用户去哪里成为会员；`sign_in:` 时先在电脑上 `webacp login` |
| 1009 | 消息超过 32 MiB | — |

页面自己关闭连接时还有两个自己的代码。它们只在页面里用：relay 从不发送，也和上面 relay 的代码分开。

| 代码 | 含义 |
|---|---|
| 4095 | 页面放弃了端到端加密（2.5） |
| 4096 | 设备拒绝了页面出示的主人许可（`_webacp/e2e/refused`，2.8） |

用户在设备上运行 `webacp revoke <origin>` 时，这个 origin 打开着的页面会立刻收到 4003。

### 2.5 端到端加密（必须）

每个页面都要端到端加密：relay 只转发密文。设备拒绝不加密的页面（0.11 起；0.10.4 及以前只在设了 `require_e2e` 时拒绝）：它们的请求收到 `-32004` 和原因，其他消息一概不收。否则运营 relay 的人能读到对话，而且设备只能听 relay 说是哪把钥匙连进来的，relay 也就能冒充页面写消息。电脑的主人可以为在这台电脑上开发页面而放行明文页面（`config.toml` 里 `allow_unencrypted_pages = true`，`webacp up` 每次启动都会警告）；页面不能指望它。`require_e2e = false` 不再能关掉加密。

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
- 发出 offer 之后、收到 accept 之前，不要发别的消息（`_webacp/info` 也不行）：明文都会收到 `-32004`。
- 设备拒绝握手时（许可不对、签名验不过等）回一条明文通知 `_webacp/e2e/refused`，`params.reason` 是给人看的原因（offer 带了 `id` 时则是一个 `-32004` 错误）。这时连接没有加密：不要退回明文继续，关闭连接，把原因告诉用户。
- 握手完成后，设备丢弃所有明文消息。解不开的消息（乱序、重放、被改过）会让设备自己结束这条连接：它请 relay 关掉连接，无论 relay 关不关，这条连接上都不再接受任何消息。
- 一把钥匙加密过之后，设备就拒绝它的明文：设备在配对记录里记下这个页面会加密（首次使用即信任），此后这把钥匙在任何连接上发来的明文请求都回 `-32004`，即使主人放行了明文页面。这样知道这把钥匙的 relay 也不能以明文冒充页面。重新配对这把钥匙会清掉这条记录。
- 新的 offer 会替换旧的密钥。
- 加密后消息会因为 base64 变大约三分之一，单条原文的上限因此约为 24 MiB。
- 参考实现：`clients/ts/e2e.ts`。

### 2.6 应用的后端接入

应用的服务器程序（不是网页）也可以配对和连接。做法和网页一样，包括配对校验（2.2，origin 用空字符串）和端到端加密（2.5，和网页一样必须），区别只有两点：

- 请求**不带 `Origin`**，而 `POST /v1/pair` 时必须给 `name`。设备会明确告诉用户：这是一个程序，不是网页，而且它的名字无法验证。
- 这样配对出来的密钥，只能在不带 `Origin` 的连接上使用。带着任何 `Origin` 来连，都会收到 4003。

密钥由你的服务器自己保管。用户在设备上可以按名字撤销：`webacp revoke <name>`。

用户自己的程序（不是某个应用的后端）还有一条路：在登录过账号的网页上做一把程序钥匙（2.10），不用配对码，程序就是那个网页应用。

### 2.7 设备是否在线

在不建立连接的情况下查询，比如给设备列表画在线状态：

```
GET https://<relay>/v1/presence?device=<设备 ID>&key=<公钥>&ts=<Unix 毫秒>&sig=<签名>
→ {"online":true}
```

签名方式和连接时完全相同（2.3）。没有配对的公钥会收到 403；格式不对的设备 ID 或公钥收到 400（0.11 起）。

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

   `token` 必须是签给这个页面 origin 的。拿 `pub` 算一下设备 ID（2.2 里的方法），和 `id` 不一致就不要用。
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
| `_webacp/account` | `{owner, since, grants: [{key, origin, label, issued, expires, firstUsed, lastUsed, this, kind, name?}], revokedBefore}`；`kind` 是 `"browser"` 或 `"program"`（0.11 起，2.10），程序钥匙还有 `name` |
| `_webacp/account/revoke {key}` 或 `{before}` | 吊销一把钥匙，或某时间（Unix 毫秒）之前签的全部（程序钥匙也算在内）；用这把钥匙的连接立即断开。回答同上 |
| `_webacp/account/keys/add {name, grant}` | 给程序做一把钥匙（0.11 起，2.10） |

吊销也要告诉 relay，这样不在线的电脑也挡得住：`POST https://<relay>/v1/account/revoke`，带同样的 `Authorization`，body `{key}` 或 `{before}`。被吊销的钥匙不能再用，页面要换一把新钥匙重新登录。

### 2.9 管理这台电脑（0.5 起）

只给管理页面用：默认只有 `https://webacp.dev`（0.6 起，控制台在 /console；0.5 是 `https://console.webacp.dev`）（设备 `config.toml` 的 `manage_origins` 可改），而且必须端到端加密、配对过或出示过主人许可（2.8）。别的页面调这些方法得到 `-32001`。`_webacp/info` 的 `manage: true` 表示可以。设计见 DESIGN.md 第 16 节。

| 方法 | 参数 → 结果 |
|---|---|
| `_webacp/manage` | → `{agents: [{id, name, available, install: "npm"\|"installer"\|null, login, keys, keysSet, signedIn: bool\|null, choices: [{id, label, uses}], chosen, loginLabel, detail, checked}], jobs, version, os}`；`detail` 是怎么登录的几个字（不含账号地址），`checked` 是上次检查的结果 |
| `_webacp/manage/install` | `{id}` → `{job}` |
| `_webacp/manage/login` | `{id}` → `{job}` |
| `_webacp/manage/job` | `{job}` → `{job, agent, kind, state: "running"\|"done"\|"failed"\|"cancelled", output, url, code, prompt: "code"\|null, detail, started, ended}` |
| `_webacp/manage/job/input` | `{job, text}`：一行，替用户在登录程序里输入并回车（粘贴的代码） |
| `_webacp/manage/job/cancel` | `{job}` |
| `_webacp/manage/key` | `{id, name, value}`：设置这个 agent 的一个 Key（`null` 删除）→ `{keysSet}`；值不会发回 |
| `_webacp/manage/use` | `{id, choice}`：用某个选择代替登录（`choices` 里的 `id`，`null` 取消）→ `{chosen}`（0.6 起） |
| `_webacp/manage/check` | `{id}` → `{starts, needsSignIn, authMethods, error, seconds, at}`：按会话的方式启动它、开一个会话、停掉，不花额度（0.7 起） |
| `_webacp/manage/try` | `{id}` → 同上，再加 `reply`：发一句"只回 OK"，确认真的能用；会用掉它一点点额度，它提出的权限请求一律拒绝（0.7 起） |
| `_webacp/manage/restart` | → `{restarting: true}`，随后 webacp 重启，连接会断开再连上 |
| `_webacp/manage/terminal/open` | `{cols, rows}` → `{term}`：电脑上的一个终端（用户的登录 shell，0.6 起） |
| `_webacp/manage/terminal/input` | `{term, data}`：键入的内容（可以用通知发） |
| `_webacp/manage/terminal/resize` | `{term, cols, rows}` |
| `_webacp/manage/terminal/close` | `{term}` |
| `_webacp/manage/terminal/output` | 设备 → 页面的通知：`{term, data}`，`data` 是输出字节的 base64url |
| `_webacp/manage/terminal/exit` | 设备 → 页面的通知：`{term, code}` |

页面轮询 `_webacp/manage/job` 看进度：`url` 让人打开，`code` 显示给人，`prompt: "code"` 时让人把网页上拿到的代码粘贴进来。

### 2.10 程序钥匙（0.11 起）

用户在网页上（用账号登录过的电脑，2.8）可以给**自己的一个程序**做一把钥匙：没有浏览器、没有界面的脚本或服务，拿着它连到这台电脑，身份就是这个网页应用、这个账号，能做网页能做的事（管理这台电脑除外）。做一把钥匙要用钱包现签一次名；钥匙最长 366 天，没有永久的。设计和理由见 DESIGN.md 14.8。

**谁能做**：只有网页，而且要同时满足：端到端加密（2.5）；配对过，或者出示过主人许可（2.8）；这台电脑有主人。程序钥匙连进来的连接不能再做钥匙。

**1. 页面生成钥匙。** 一把新的 Ed25519 密钥，这次**可导出**（`crypto.subtle.generateKey({name:"Ed25519"}, true, ["sign","verify"])`），因为私钥要交给程序。

**2. 主人签名。** 用 sub3 的通用形式"带用途标签的钥匙"，WebACP 用的标签是 `program-<设备 ID>`：`program-` 后面接这把钥匙要用的那台电脑的 24 位设备 ID（2.2），一共 32 个字符，正好是标签的上限。弹窗打开：

```
https://sub3.dev/login?key=ed25519:<钥匙公钥>&use=program-<设备 ID>&days=<1..366>
```

回答和带 `key` 登录时一样，多一个 `keyUse`：`{address, token, expiresAt, siwe: {message, signature}, keyExpiresAt, keyUse}`。页面只用 `siwe` 和 `address`，**不要**拿它替换自己保存的登录和浏览器许可。消息还是 sub3 的登录消息（行和顺序都不变），只是：

- 那句话一字不差是 `Sign in to {origin} with sub3, and let its "program-<设备 ID>" key, which may be used outside this browser, act for you there until {到期时间}.`，例如 `… let its "program-mzuhvlpymk6xo3epygfy5h4o" key, …`
- 有 `Expiration Time`，最多在 `Issued At` 之后 366 天；
- 正好三个资源，按顺序：`{origin}`、`urn:sub3:key:ed25519:<钥匙公钥>`、`urn:sub3:key-use:program-<设备 ID>`。

为什么把电脑写进标签：签名的话里要是没有电脑，同一个签名（10 分钟内）就能在主人的每一台电脑上各做一把同样的钥匙，用户以为给这台电脑做了一把，网页却可以把它装到所有电脑上。写进签名以后，一个签名只对一台电脑有效，别的电脑会拒绝。

标签的格式是 `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`；sub3 不管它是什么意思，用签名的一方只认自己要的标签。不认识 `use` 的 sub3 会回一条浏览器钥匙的消息（两个资源，没有 `keyUse`）：页面要看出来，告诉用户这个 sub3 还做不了程序钥匙，**不要**把它发给电脑（发了也会被拒）。

**3. 交给电脑。** 在已经加密的连接上：

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/account/keys/add","params":{"name":"夜间构建","grant":{"message":"<siwe.message>","signature":"<siwe.signature>"}}}
← {"jsonrpc":"2.0","id":30,"result":{"key":"<钥匙公钥>","name":"夜间构建","origin":"https://app.example","issued":1797000000000,"expires":1799592000000}}
```

电脑逐项核对，全部通过才收下：

- 消息逐字是上面的形式（按字段重新拼一遍比对），用途标签正好是 `program-` 加**这台电脑自己的**设备 ID：只写 `program`、别的电脑的 ID、别的标签，都拒绝；`domain`、`URI`、`Chain ID` 是这台电脑认的 sub3；
- 签名人是主人（普通钱包、ERC-1271、ERC-6492，同 2.8）；
- 消息里的 origin 就是这条连接的 origin；
- 钥匙是可用的 Ed25519 公钥，而且不是已有的配对、许可，也没被吊销过；
- `Issued At` 不超过 10 分钟前、不在未来（允许 5 分钟的时钟误差），不早于"之前的一律作废"；
- 有效期不超过 366 天，而且还没到期；
- 这个 origin 在这台电脑上活着的程序钥匙少于 20 把；
- `name` 去掉控制字符、双向文字控制符和首尾空白后是 1 到 80 个字符（只是个标签，电脑不核对）。

然后电脑按顺序：把钥匙登记到 relay（第 4 步）；存进 `grants.json`（`kind: "program"`，带 `name`）；在电脑上弹一条不打断的通知（"{origin} made a key for programs: {name}"）；回答。relay 不收或连不上时什么都不存，调用失败。relay 收了而后面出了错（比如这期间主人退出了登录），电脑会把 relay 上的登记撤掉（尽力而为），同样什么都不存。

**错误**：参数缺失或不对（没有 `name`、没有 `grant`，名字为空或超过 80 个字符）是 `-32602`；其余的拒绝（不是可信的加密网页、程序钥匙的连接、没有主人、消息不对、签名人不对、太旧、太长、超过 20 把、relay 不收）都是 `-32001`。`message` 是写给人看的原因。

**4. relay 上的登记。** relay 不需要改：电脑用程序配对的那两个接口登记这把钥匙（`POST /v1/pair`，不带 `Origin`，带 `name`；再 `POST /v1/pair/approve`，用设备钥匙签名，2.2、2.6），撤销用设备签名的 `POST /v1/revoke`。所以 relay 看到的是一条程序配对；只有电脑知道它是主人给某个 origin 的程序做的钥匙。电脑有主人时，relay 对每条连接照常检查免费期和会员。

**5. 交给程序的东西。** 页面只显示一次（之后电脑和页面都拿不出私钥），程序把它当唯一的输入：

```
wacp_sk_1_<下面这段 UTF-8 JSON 的 base64url，不填充>

{"relay":"wss://relay.webacp.dev","device":"<设备 ID>","devicePub":"<设备 Ed25519 公钥>",
 "seed":"<钥匙的 32 字节私钥种子，base64url>","key":"<钥匙公钥>",
 "origin":"https://app.example","name":"<名字>","expires":<Unix 毫秒>}
```

这串字符就是这个账号在这台电脑上的权限，像密码一样保管。

**6. 程序怎么连。**

1. 解开字符串，核对 `devicePub` 和 `device` 对得上（2.2 的算法：SHA-256 前 15 字节的小写 base32）。
2. 种子变成 Ed25519 私钥：PKCS#8 就是 16 个字节 `302e020100300506032b657004220420` 后面接 32 字节种子。
3. 连接 `{relay}/v1/connect?device&key&ts&sig`，**不带 `Origin`、不带 `token`**，签名同 2.3。
4. 收到 `_webacp/status` 的 `online` 后做端到端握手（2.5），offer 用这把钥匙签，**不带** `grant`（电脑已经有了），用 `devicePub` 核对电脑的 `accept`。没加密的请求一律收到 `-32004`。
5. 之后像网页一样说 JSON-RPC：`_webacp/info`（多了 `program: {origin, name, expires}`）、`_webacp/tools/register`、`initialize`、`session/*`、权限请求、`_webacp/resume`、`_webacp/workspace/*`、`_webacp/conversations*`、`_webacp/file/read`、`_webacp/folders*` 等等。

**程序钥匙的连接是什么**：

- 它就是签发它的那个 origin 的应用：同一个应用目录、对话记录、记忆、规矩、文件，和那个网页看到的一样（3.11）。
- 它**永远不能**管理这台电脑（2.9），哪怕钥匙是从管理页面做的；`_webacp/info` 的 `manage` 总是 `false`。
- `_webacp/account` 能列；`_webacp/account/revoke` 只能吊销它自己（`{key: 自己}`），`{before}` 和别的钥匙都拒绝；`keys/add` 不能用。
- 钥匙到期、被吊销、电脑换了主人或退出登录后，连接被拒，已经开着的会被关掉（到期最迟 10 秒内）。每次握手更新 `firstUsed` / `lastUsed`。
- 一把钥匙**第一次**被用时（`firstUsed` 从无到有），电脑弹一条和做钥匙时一样的通知（"A program started using the key {name} of {origin}"），每把钥匙只弹一次。
- 带着 `Origin`，或者以账号的身份（`token`）用这把钥匙，都会被拒：relay 按程序配对拒绝带 `Origin` 的连接（2.6），电脑自己也拒。

**吊销和收回**：页面用 `_webacp/account/revoke {key}`（或 `{before}`），电脑删掉它、关掉它的连接、记进吊销列表，并在后台撤掉 relay 上的登记；也要像 2.8 那样告诉 relay（`POST /v1/account/revoke`）。电脑上：`webacp apps` 单列"Keys for programs"（origin、名字、到期时间），`webacp revoke <origin、钥匙开头或名字>` 吊销，`webacp logout` 把它们全部删掉，并逐个撤掉 relay 上的登记。到期的程序钥匙，运行中的 `webacp up` 每小时从 relay 和列表里清掉。

**离线时的界限**：电脑离线时撤不掉 relay 上的登记（`logout`、`revoke` 时没网）。本机照样立刻拒绝，所以剩下的登记只能让那把钥匙走到 relay：它连得上 relay、能问到这台电脑在不在线（2.7），但每次都会被电脑关掉，碰不到 agent；下次联网时 `webacp revoke` 或到期清理可以再撤。反过来，电脑离线时页面吊销了一把程序钥匙（只告诉了 relay），relay 上可选的一处改动（`crates/webacp-relay`：不带 `Origin` 的配对连接也查账号的吊销列表）会在 relay 上先挡住它，最长 31 天（relay 记吊销的时长）；没有这处改动，电脑重新上线后、在有页面再把吊销发给它之前，仍会接受这把钥匙。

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
- `limits`：设备同时运行 agent 的上限，以及当前的数量（不含等待续接的）。`parkSeconds`、`maxParked`（0.11 起）：页面离开后 agent 保留多少秒、每台设备最多保留几个（3.7）；没有这两个字段的设备保留 300 秒、最多 8 个。
- `name`：设备的名字。
- `features`（0.11 起）：字符串数组，版本号之外设备能做什么，每样一个名字，不讲先后。`"terminals"`：几个页面可以用同一个 agent（3.13）；`"tasks"`：定时任务（3.14），设备主人关掉时没有这一项；`"push"`：设备直接发 Web Push（3.15）。带 `"workspace-write-if-unchanged"` 的设备支持按文件内容有条件地写入（3.11）。`"voice-unqueue"`（未发布）：有 `_webacp/voice/unqueue`（3.8.1）。`"voice-dictate"`（未发布）：通话可以只听写（`dictate`），说话时发 `_webacp/voice/partial`（3.8.1）；没有这一项的设备会把听写当成通话，把话交给 agent，页面不能对它用听写。`"context"`（未发布）：可以问一个对话的上下文里有什么（`_webacp/context`，3.16）。以前的设备没有这个字段，当作空数组。`limits.terminals`、`limits.queued`：每个 agent 最多接几个页面、最多排几条提示。
- `lockRoots`、`autoUpdate`（0.1.2 起）：页面能否增删共享目录（3.9）、设备是否自动更新（3.10）。
- `speech`（0.1.1 起）：0.7–0.9 为 `{"engine": null}`；0.10 起若本机安装了 `webacp-speech`，返回 `{"engine": "webacp-speech", "languages": …, "call": {"rate": 16000}}`（见 3.8）。
- `programKeys`（0.11 起）：为 `true` 时可以给程序做钥匙（2.10）；程序钥匙的连接上还有 `program: {origin, name, expires}`。

### 3.2 注册页面提供的工具（可选）

要在 `session/new` **之前**注册。工具会以一个名为 `webacp` 的 MCP 服务出现在 agent 那里，所以 agent 看到的工具名通常带前缀，例如 `webacp: get_page_note`。

```json
→ {"jsonrpc":"2.0","id":2,"method":"_webacp/tools/register","params":{"tools":[
     {"name":"get_page_note","description":"Read the note the person has open in this web page.",
      "inputSchema":{"type":"object","properties":{}}}],
   "instructions":"These tools belong to the notes app the person has open. …"}}
← {"jsonrpc":"2.0","id":2,"result":{"registered":1}}
```

- **文件参数**（0.1.7 起）：在某个参数的 schema 里加 `"x-webacp-file": true`，agent 就只需要传文件路径（相对会话目录，或共享目录内的绝对路径）。设备转发给页面之前读出这个文件，把参数换成 `{"path": "...", "bytes": 1234, "base64": "..."}`。文件必须在共享目录内，一次调用的全部附件合计最多 16 MB（0.11 起），而且不能是存着密码或钥匙的文件（同 `_webacp/file/read`，3.12）；找不到、超出共享目录、是这类文件或太大时，设备直接给 agent 回错误，不转发。agent 搬运不了大段二进制，这样它生成的模型、图片、文档才能交给页面。
- **等人回答的工具**（0.11 起）：在 `inputSchema` 顶层加 `"x-webacp-person": true`。几个页面接在同一个 agent 上时，这样的调用发给每个页面，人在哪一端就在哪一端回答（3.13）。
- `instructions`（可选，最多 8000 个字符）：告诉 agent 这些工具是干什么的、什么时候该用。它会作为 `webacp` MCP 服务的 `instructions` 交给 agent（Claude Code 会放进系统提示）。演示页用它告诉 agent：可以用 `show_widget` 在对话里画出可交互的界面、用 `ask_user` 弹出表单，等等（`web/src/lib/demo/tools/tools.ts`）。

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

`_meta.webacp.cwd`（可选，0.3.3 起）：接下来会话要用的目录。它在共享目录或这个应用自己的目录里时，agent 进程就在这个目录里启动；否则从第一个共享目录启动。有些 agent（实测 WorkBuddy Code）执行 shell 命令时用的是进程所在的目录，而不是会话的 `cwd`，所以相对路径会落到别处。

以 npm 包发布的 agent（Claude Code、Codex 的适配器，WorkBuddy Code）由设备自己安装并保持最新（0.3.4 起）：`webacp up` 启动后几秒就在后台装好，之后每 6 小时查一次新版本，在后台装到新的版本目录里，下一个会话起用新版本，正在跑的会话不受影响。所以启动一个 agent 通常只要零点几秒到一两秒。设备刚装上、包还没装好时，会先用 `npx` 启动：第一次可能要下载，最长约 2 分钟，界面上要有"正在启动"的状态。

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

**应用自己的上下文（0.11 起）。** 应用常把自己的说明放进提示（比如第一条提示前面一段 `<app-guide>…</app-guide>`）。给这样的内容块加上 `"_meta":{"webacp":{"context":true}}`，设备就知道它不是这个人说的话：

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

**连续发送。** ACP 的 agent 一次只处理一个 `session/prompt`。agent 还在忙时用户又发了消息，页面应当先把它排队，等这一轮的结果回来后再发（多条可以合成一个 `prompt`）；想立刻发送，就先 `session/cancel`。演示页就是这样做的。0.11 起：设备自己也排队：忙时发来的提示不转给 agent，等这一轮结束再一条一条地发，几个页面都看得到这个队列（3.13）。

**换一个对话。** 想结束当前的 agent、开始新对话时，发 `_webacp/stop`（请求，回答 `{"stopped":true|false}`），然后重新 `initialize`。它和断开重连不同：agent 立即结束，不会留下来等续接（3.7）。0.11 起：还有别的页面接在这个 agent 上时，只是这个页面离开，agent 不结束（回答 `{"stopped":true,"ended":false}`，3.13）。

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
- 几个页面接在同一个 agent 上时（0.11 起），权限请求发给每个页面，第一个回答的算，其他页面收到 `_webacp/answered` 关掉对话框（3.13）。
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
- 几个页面接在同一个 agent 上时（0.11 起），调用由发出当前这一轮提示的页面执行，其他页面收到 `_webacp/tools/called` 照着更新界面；`x-webacp-person` 的工具发给每个页面，先答的算（3.13）。
- 会话建立之后再注册工具：设备会通知 agent 工具列表变了。Claude Code 和 Codex 要到下一个会话才会用到新工具，goose 下一轮就能用。

### 3.7 断线续接

页面断开时（刷新、网络断开、关掉标签页），如果它的 agent 已经开过会话，设备不会马上结束这个 agent，而是**保留一段时间**：默认 2 小时（0.11 起；0.10.4 及以前是 5 分钟），设备主人可以在 `config.toml` 里用 `park_minutes` 改（1 到 1440 分钟），现在的值在 `_webacp/info` 的 `limits.parkSeconds`。期间 agent 的进程一直在（占着内存），它说的话缓存起来，上限 16 MiB，超过就结束这个 agent；权限请求照旧按 5 分钟超时，到时代答 `cancelled`，并在缓存里跟一条 `_webacp/permission_expired`（0.11 起），页面续接后照常关掉那个对话框；调用页面工具会立即失败。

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
- 只有当初那把页面密钥才能续接。同一个应用的其他页面用 `_webacp/attach` 接上它（0.11 起，3.13）：那是加入，不是接走。
- 等待续接的 agent **不占**同时运行的名额（第 6 节）；每台设备默认最多保留 8 个（`max_parked`，1 到 64，`limits.maxParked`），再多就结束最早的那个。
- 页面可以同时开几条连接、各跑一个对话（0.3.6 起）。所以一条连接 `initialize` 新 agent 时，设备**不再**结束这把密钥留下的其他 agent：它们可能属于另一个还没来得及续接的对话。不要它们了，就在 `initialize` 里带 `_meta.webacp.endParked: true`；否则它们到时（`limits.parkSeconds`）自己结束。
- 缓存的消息里可能有对旧连接上请求的回答。所以请求 id 在多次连接之间不要重复，比如用时间戳做起点递增。认不出的 id 直接忽略即可。
- **断线那一刻还在路上的消息不在缓存里。** 协议没有“已收到”的回执，设备只缓存它知道页面离开之后 agent 说的话，所以续接以后可能缺一段回复或一个工具的结果。0.11 起应改用 `_webacp/attach` 回来，从记录重画对话的末尾（3.13）：不缺也不重。更早的设备上，等这一轮结束后读一遍记录（`_webacp/conversations/read`，3.11）。
- 如果 agent 已经结束（超过保留时间、进程退出、缓存满了、设备重启或更新过），换用 ACP 的标准做法：`initialize` 之后用 `session/load {sessionId, cwd, mcpServers}` 恢复会话，前提是 agent 支持 `loadSession`（Claude Code 和 Codex 都支持）。
- 同一个应用开在多个浏览器标签页时，每个标签页是自己的连接、自己的对话。那张 `parked` 表按整把密钥共享，几个标签页看到的是同一份：**不要**按 sessionId 去认领它，否则会接走别的标签页留下的 agent（0.11 起：可以按 sessionId `_webacp/attach`：几个标签页一起用这个 agent，谁也不会被接走，3.13）。页面要从记录恢复就直接 `session/load` 或读 `_webacp/conversations`，agent 重新起；也不要发 `endParked`，那会结束这把密钥下所有标签页的 agent。这条是页面行为的建议，协议本身不变。

### 3.8 语音

**0.10 起，电脑上装了语音时由电脑识别、朗读**（DESIGN.md 第 18 节）。全部在这台电脑上推理，不用在线服务。哪种语言装了，看 `_webacp/info` 的 `speech.languages`（例如 `["zh", "en"]`）；为空、但 `speech.engine` 是 `"webacp-speech"` 时，页面可以请设备装上（`_webacp/speech/install`，不给语言就装电脑自己的系统语言）；在那之前页面用浏览器自带的 `speechSynthesis` 朗读，语音消息作为录音交给 agent（见下文）。演示页不往浏览器里下载任何模型。

**查询和安装。**

```json
→ {"jsonrpc":"2.0","id":1,"method":"_webacp/speech/info"}
← {"jsonrpc":"2.0","id":1,"result":{"engine":"webacp-speech","installed":["ja"],"default":"ja","rate":24000,"installing":null,
     "languages":{"ja":{"name":"日本語","installed":true,"download":0,"voice":"supertonic3:F1","recognizer":"SenseVoice Small (int8)",
                        "voices":[{"id":"supertonic3:F1","name":"Female 1","gender":"female","model":"Supertonic 3"}, …]},
                  "ru":{"name":"Русский","installed":false,"download":1072000000, …}}}}
```

- `voices`：这种语言能选的音色，`id` 写成 `模型:音色`。`voice` 是现在用的那个：页面没指定时，先用 `config.toml` 里 `[speech.voices]` 给这种语言设的，没有就用模型清单的默认。
- `_webacp/speech/install {"langs": ["ru"]}`：在后台下载并安装，装完才回答 `{"installed": [...]}`。不给语言就装电脑偏好里的前两种（`_webacp/speech/info` 的 `computerLanguages`）。几个安装可以同时进行；`_webacp/speech/info` 的 `installing` 是正在进行的安装列表（每项 `{lang, done, total}`，`lang` 可能是 `"en,zh"`），谁发起的都在里面。下载中设备发 `_webacp/speech/progress {"lang", "done", "total"}`（字节）。模型从 webacp 自己的镜像 `models.webacp.dev` 下，每个文件都核对 sha256。
- `_webacp/speech/warm {"lang"?}`：提前把这种语言的模型载入内存（进入连续语音对话时用），回答 `{"warming": true}`。

**朗读（流式，逐句）。** 页面一边收 agent 的回复，一边把新到的文字交给设备；设备边收边切句，合成好一段就发一段，所以听上一句时下一句已经在做：

```json
→ {"jsonrpc":"2.0","id":2,"method":"_webacp/speech/say","params":{"stream":"reply-7","text":"はい、わかりました。まず設定","more":true}}
← {"jsonrpc":"2.0","id":2,"result":{"stream":"reply-7","lang":"ja","voice":"supertonic3:F1","rate":24000}}
→ {"jsonrpc":"2.0","id":3,"method":"_webacp/speech/say","params":{"stream":"reply-7","text":"ファイルを開いてください。","more":false}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"reply-7","seq":0,"rate":24000,"mimeType":"audio/pcm;encoding=s16le","data":"<base64>","text":"はい、わかりました。"}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"reply-7","seq":1, …}}
← {"jsonrpc":"2.0","method":"_webacp/speech/done","params":{"stream":"reply-7","stopped":false}}
```

- `stream`：页面自己起的名字，同名的文字接在一起。`more: true` 表示还有；最后一次给 `more: false`（`text` 可以为空），读完后设备发 `_webacp/speech/done`。
- `flush: true`（可选，和 `more: true` 一起，未发布）：已经给的文字现在就念，不等后面的字凑成整句。agent 停下来问人、去跑工具时用，不然它刚说的半句（“…可以吗？”）会一直等下一句。
- `voices`（可选）：页面为每种语言选的音色（`{"zh": "moss-nano:Lingyu"}`），这段文字和其中别的语言的句子都按它选；`voice` 优先于它。
- `lang`（BCP-47，可选）：没给时用 `config.toml` 的 `[speech] lang`，再没有就用电脑的系统语言（装了的话），否则用装了的第一种。粤语用 `yue` 或 `zh-HK`。`voice`（可选）：`_webacp/speech/info` 列出的 `id`；不认识的音色用默认的。没装的语言回答错误 `-32002`。
- 一句话里是别的文字时：这个音色会说那种语言就换着念（日语回复里的一句英文）；不会说而电脑装了那种语言时，用那种语言的音色念（英语音色遇到一句中文，用普通话的音色）。Markdown 记号不念，代码块和网址跳过。
- `_webacp/speech/audio`：16 位小端单声道 PCM，`rate` 赫兹（现在都是 24000），每段最多 1 秒；`seq` 从 0 起连续；一句话的第一段带 `text`（这句话）。页面按 `seq` 顺序无缝排着放（演示页用 Web Audio，见 `web/src/lib/demo/voice/voice.ts` 的 `DeviceVoice`）。
- `_webacp/speech/stop {"stream"?}`：立刻停（不给 `stream` 就停这个页面的全部）：排队的扔掉，正在合成的在下一段之前停，随后发 `_webacp/speech/done {stopped: true}`。用户插话时用。
- 出错时发 `_webacp/speech/error {"stream", "message"}`。页面离开时，设备停掉它所有的朗读。

**识别。**

```json
→ {"jsonrpc":"2.0","id":4,"method":"_webacp/speech/transcribe","params":{"data":"<base64 WAV>","lang":"zh"}}
← {"jsonrpc":"2.0","id":4,"result":{"text":"今天下午3点，我要去医院看牙医。","lang":"zh"}}
```

录音用 WAV（建议 16 kHz 单声道 16 位，演示页的 `toWav`）。`lang` 是提示，可以不给（普通话、粤语、日语、韩语自动判别；欧洲语言用欧洲语言的识别模型）。

**语音消息。** 页面也可以把录音作为 `audio` 内容块放进 `session/prompt`（3.4）。agent 不接受音频时（常见的 agent 都不接受），电脑装了识别、录音是 WAV 的话，设备在这台电脑上识别，把内容块换成文字（`[Voice message, transcribed on this computer] …`）交给 agent，并通知页面：

```json
← {"jsonrpc":"2.0","method":"_webacp/voice/transcript","params":{"text":"今天下午3点……","language":"zh"}}
```

做不到时（没装、不是 WAV、识别失败），照 0.7 的做法：设备把录音存成临时文件（保留一天），内容块换成一段说明，请 agent 用这台电脑上的工具转写，不要上传到在线服务。

**旧方法。** `_webacp/speak`（0.3 的整段朗读）仍回答 `-32002`，旧页面据此改用浏览器的声音。

**几个页面接在同一个 agent 上时（0.11 起，3.13）。** 语音是每条连接自己的事，设备不在页面之间转发：

- 朗读：`_webacp/speech/audio` / `done` / `error` 只发给发那次 `_webacp/speech/say` 的页面；`stream` 的名字各页面各自一套，两个页面用同一个名字互不相干；`_webacp/speech/stop` 只停自己的。所以一条回复由谁读出来由页面决定，设备不替页面去重。建议只让发出这一轮提示的页面读（`_webacp/turn_started` 的 `mine: true`，或者它单独用着 agent），照着显示的页面不读，否则同一间屋子里的两台设备会各读一遍。
- 安装：`_webacp/speech/progress` 只发给发 `_webacp/speech/install` 的页面；别的页面在 `_webacp/speech/info` 的 `installing` 里看到。
- 语音消息：`_webacp/voice/transcript` 只发给发这段录音的页面。别的页面在 `_webacp/turn_started`（排着队时在 `_webacp/queue`）的 `prompt` 里看到的是换好的内容块：识别出的文字（`[Voice message, transcribed on this computer] …`），做不到时是那段说明。和 agent、对话记录里的一样，不是录音本身。识别在这条提示转给 agent（或进队列）之前做完，所以几个页面同时发时，先后按识别完的时间算。

### 3.8.1 通话（0.11 起）

像打电话一样跟 agent 说话：页面只管把麦克风听到的声音一直发给设备，再把设备发来的声音放出来，**判断都在设备上**：

- 只有人声算数：键盘、鼠标、风扇、房间的底噪都不算（Silero VAD，内置在 webacp 里，不用等语音程序）。
- 识别器说主要是音乐或别的声音（不是人声）、只听出几个字的，不算一轮（音乐里常被听成“嗯”“Mm”“Baby”）；单独一个“嗯”“呃”“um”也不算，除非 agent 刚问了一个问题（未发布）。在音乐里说得更长的话照常算。
- 停顿多久算说完，由这个人自己选（`pause`）；边想边说、讲得很长时等得更久，从不比选的短。
- 停顿到选的时长的 30% 和 50% 时，设备先听一遍已经说的话（未发布）：30% 时是明确的问题（有问句的词、够长）、50% 时是完整的句子（够长、末尾不是“然后”“and”这类接着说的词），这一轮就此说完，不再等满。说着说着停一下又接着说，不受影响。
- 说完后设备识别出文字，自己作为一轮 `session/prompt` 交给 agent，再把回复边写边念（只念要点，约 320 个字符，读到那一句的句末）。
- agent 在说话时这个人开口：先压低它的声音，确认是人在说话（约 200 毫秒）就停下朗读、取消 agent 这一轮；下一轮提示里告诉 agent 这个人听到了哪里。
- agent 在用工具干活时说的话不打断它，等这一轮结束后一起发出。
- agent 在等这个人同意（`session/request_permission`）时也一样（未发布）：开口不取消这一轮，话先排着（`heard` 带 `queued: true`，页面可以把“可以 / 不行”当作回答再 `unqueue`）。设备自己打断一轮（插话）时，以及一轮结束时还开着的权限请求，设备都答 `cancelled`，并给每个页面发 `_webacp/answered {"from": null}`，页面据此收起卡片。插话取消这一轮之后才到的权限请求（agent 发出时还不知道被取消了）也这样答。

`_webacp/info` 的 `speech.call` 不为空（`{"rate": 16000}`）就是支持通话；还要装了至少一种语言（`speech.languages`）。

```json
→ {"jsonrpc":"2.0","id":5,"method":"_webacp/voice/call","params":{"sessionId":"sess-1","pause":1.5,"lang":"zh"}}
← {"jsonrpc":"2.0","id":5,"result":{"rate":16000,"encoding":"s16le"}}
→ {"jsonrpc":"2.0","method":"_webacp/voice/hear","params":{"data":"<base64>"}}                       （一直发）
← {"jsonrpc":"2.0","method":"_webacp/voice/hearing","params":{"on":true}}
← {"jsonrpc":"2.0","method":"_webacp/voice/heard","params":{"turn":"webacp-call-7-1","text":"明天天气怎么样？","lang":"zh"}}
← {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk", …}}}
← {"jsonrpc":"2.0","method":"_webacp/speech/audio","params":{"stream":"call-1","seq":0, …}}
→ {"jsonrpc":"2.0","method":"_webacp/voice/hear","params":{"data":"<base64>","playing":{"stream":"call-1","seq":3}}}
← {"jsonrpc":"2.0","method":"_webacp/voice/barge","params":{"action":"duck"}}
← {"jsonrpc":"2.0","method":"_webacp/voice/barge","params":{"action":"interrupt"}}
← {"jsonrpc":"2.0","method":"_webacp/voice/turn_ended","params":{"turn":"webacp-call-7-1","stopReason":"cancelled","error":null}}
```

**页面发的。**

- `_webacp/voice/call {sessionId, pause?, lang?, voices?, spoken?, endOn?, bargeIn?, wakeWord?, smartBarge?, context?}`：在这个频道的一个会话里开始通话；已经在这个会话里通话时，只改设置（换会话就挂掉原来的）。
  - `pause`：停顿多少秒算说完（默认 1.5，0.5–30）。
  - `lang`：识别和朗读用的语言提示（BCP-47），不给就自动判别；朗读按回复自身脚本锁定语言。`voices`：同 `_webacp/speech/say`。
  - `spoken`：每个回复最多念多少个字符（到那一句的句末；默认 320，`0` 全念）。
  - `endOn`：`"pause"`（默认）停顿就算说完；`"tap"` 只有 `_webacp/voice/tap` 才算。
  - `bargeIn`：`"natural"`（默认，先轻声避让再按持续人声打断）、`"wake"`（开口先避让并提前探测唤醒词，匹配 `wakeWord` 才打断）或 `"tap"`（仅点击/按键打断）。
  - `wakeWord`：当 `bargeIn: "wake"` 时匹配的唤醒词（支持逗号/竖线/斜杠分隔，支持常用问候语、多词 agent 主名与拼写/谐音容错）。
  - `smartBarge`：布尔值（默认 `false`）；开启后在 `"natural"` 模式下插话先发 `action: "pause"` 暂停播报而不立即取消后端，确认是有效语义指令后才真正中断，若是咳嗽或简短反馈词（如“嗯”“uh-huh”）则发 `action: "resume"` 恢复朗读。
  - `context`：每一轮都放在这个人的话后面的内容块（页面自己的上下文），会写进对话记录。
  - `dictate`：布尔值（未发布）。为 `true` 时是听写：听到的每一段话作为 `_webacp/voice/heard {text, lang, dictated: true}` 交回页面，不交给 agent；agent 的回复不念，agent 在忙也不算它占着话头，`tap` 只结束正在说的那段。页面拿这些字放进输入框，让人改了再发。
  - 没有这个会话（还没 `session/new` / `load` 的回答）时回答 `-32602`，没装语音时回答 `-32002`。回答 `{rate: 16000, encoding: "s16le"}`。
- `_webacp/voice/hear {data, playing?}`（通知）：麦克风的声音，16 kHz 单声道 16 位小端 PCM，base64，每段多长都行（建议 50–100 毫秒）。页面一直发，不做任何判断；要打开浏览器的回声消除（`echoCancellation: true`），朗读的声音就不会被当成这个人的。
  - `playing`：录这一段时页面正在放的朗读片段 `{stream, seq}`，没在放就不给。设备据此知道哪些声音可能是回声、这个人听到了哪里。
  - 设备的时钟就是收到的声音：一段一段晚到、成批到，判断都一样；页面不发，时间就不走。
- `_webacp/voice/tap`：这个人点了一下：说了话就算说完；没说话就当插话（停下朗读和 agent 这一轮）。
- `_webacp/voice/mute {on}`：静音：听到的都扔掉，什么也不判断。
- `_webacp/voice/next {prompt}`：只放进下一轮的内容块（比如页面上刚选中的东西）。
- `_webacp/voice/unqueue`（未发布；设备的 `features` 有 `"voice-unqueue"`）：扔掉在等 agent 这一轮结束的话（`heard` 带 `queued: true` 的那些），不再发出；回答 `{dropped}`。页面把这些话当成了回答（比如对权限请求说了“可以”）时用。
- `_webacp/voice/hangup`：结束通话，停下正在念的。页面离开、agent 退出时设备自己结束（后者发 `_webacp/voice/ended {reason}`）。连接上没有通话却收到 `hear`（比如 webacp 重启后 relay 把页面接回了这个频道）时，设备也发 `_webacp/voice/ended {reason}`（未发布；最多两秒一次），页面据此重新发起通话。

**设备发的。**

- `_webacp/voice/hearing {on}`：这个人开始说话了（`true`）；或者刚才那点声音什么也不是（`false`：咳嗽、敲桌子）。
- `_webacp/voice/partial {text}`（未发布）：这个人还在说时，到目前为止听到的话（大约每 0.7 秒一次，每轮 30 秒以内）。只用来显示；这一轮的话以 `heard` 为准。
- `_webacp/voice/heard {turn, text, lang, queued?}`：这个人说的话，马上作为一轮提示交给 agent（页面把它画成这个人的消息）。`queued: true`：agent 正在用工具，这句话等这一轮结束后再发（那时再来一个带 `turn` 的 `heard`）。`turn` 是这一轮提示的 id。
- `session/update`：agent 的回复照常转给页面；这一轮提示的**回答不转给页面**，换成 `_webacp/voice/turn_ended {turn, stopReason, error}`。
- `_webacp/speech/audio` / `done`：朗读的声音，`stream` 是 `call-<n>`，和 3.8 一样按 `seq` 排着放；页面收到就放。被打断的那个回复还在路上的片段，设备不再转给页面。页面自己的 `_webacp/speech/say` 不要用 `call-` 开头的流名。
- `_webacp/voice/barge {action}`：`duck` 把朗读的音量压低（参考应用压到约 1/4），`release` 恢复，`pause` 在开启 `smartBarge` 时先暂停播报等待确认，`resume` 在确认仅是咳嗽或口头反馈时恢复播报，`interrupt` 立刻停下、扔掉还没放的片段。
- `_webacp/voice/woke {text, remainder}`：`bargeIn: "wake"` 探测或完整句子命中唤醒词时发送（`remainder` 为去掉唤醒词后的后续指令）。
- `_webacp/voice/error {message}`：比如这一轮没能识别。

页面自己发的 `session/prompt` 照常转发；它进行时设备当作 agent 在忙，这个人说的话等它结束。设备发的提示在这个人的话前后还带两段说明（只给 agent，不写进对话记录）：通话的说明（回复会被念出来，用口语、短句），和上次被打断时这个人听到了哪里。

**几个页面接在同一个 agent 上时（3.13）。** 通话属于发起它的那条连接：`_webacp/voice/*` 的通知和 `call-<n>` 的朗读只发给它，别的页面对它发 `tap`、`mute` 等得到 `-32602`（那条连接上没有通话）。通话的每一轮就是这个 agent 的一轮，和这个页面自己发的提示一样走设备的队列、一次一轮：

- 别的页面照常收到 `_webacp/turn_started`（`prompt` 是听到的话，不含设备给 agent 的那两段说明；`mine: false`）、agent 的回复、`_webacp/turn_ended`。
- 别的页面的一轮正在进行时，这个人说的话在设备的队列里等（各页面收到 `_webacp/queue`），轮到了才交给 agent。那一轮的回复不念给打电话的人；这个人接着说话或 `tap`，**不会**取消别的页面的那一轮。
- 插话只取消这条连接自己发起的那一轮（通话的，或这个页面自己发的提示）。
- 这个页面离开 agent 时（`_webacp/stop`、跟不上被放下、agent 结束）通话结束，页面收到 `_webacp/voice/ended {reason}`。

程序的连接（2.10）和网页一样可以打电话。定时任务的运行（3.14）没有页面接着，不能在它上面打。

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
- 要共享一个新目录，用户往往不知道路径：`_webacp/browse {path?, hidden?}`（0.1.4 起）列出整台电脑上的目录名（只有目录名，不含文件），供管理页面画成树让用户挑选。不给 `path` 时返回起点：个人目录（`kind: "home"`）和其他磁盘、挂载点（`kind: "disk"`）。每个目录带 `shared`，表示是否已经共享。整块磁盘（`/`、`C:\`）不能共享。
- `_webacp/browse`、`_webacp/roots/add` 与 `_webacp/roots/remove` 仅对管理页面（`manage_origins`，默认 `https://webacp.dev`，不含程序钥匙）开放；普通已配对页面调用返回 `-32001`，其 `_webacp/info` 中的 `lockRoots` 为 `true`。设备主人也可以在 `config.toml` 中设 `lock_roots = true` 对所有页面锁定共享目录。
- 会话的 `cwd` 照旧必须在共享目录之内（第 6 节）。

### 3.10 更新（0.1.2 起）

设备会自己更新：启动一分钟后、之后每六小时检查一次 GitHub 上的最新版本，没有 agent 在运行时下载、核对 SHA-256、替换自己，然后原地重启（页面会断开再自动连上）。`config.toml` 里 `auto_update = false` 可以关掉自动更新。

管理页面（`manage_origins`，默认 `https://webacp.dev`）需要设备的新功能时，可以立即请它更新：

```json
→ {"jsonrpc":"2.0","id":10,"method":"_webacp/update"}
← {"jsonrpc":"2.0","id":10,"result":{"updated":true,"version":"0.1.3"}}    // 随后设备重启，连接恢复后 _webacp/info 里是新版本
```

其他页面的 agent 正在运行时返回 `-32001`；还有别的页面接在这个页面的 agent 上时也一样（0.11 起，3.13）。0.1.2 之前的设备没有这个方法：只能在电脑上运行一次 `curl -fsSL https://webacp.dev/install.sh | sh`（Windows：`irm https://webacp.dev/install.ps1 | iex`），之后就会自己更新。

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
  - `_webacp/conversations` 带 `"watch": true` 时，之后列表一变，这条连接就收到 `_webacp/conversations/changed`（0.11 起，3.13）。
  - 列表里一段对话是一项：最新那一段的 `sessionId`、`agent`、`file`，第一段的 `title` 和 `started`，以及 `segments`（按时间先后的各段 `{sessionId, agent, file}`）。显示整段对话时，按 `segments` 的顺序逐段 `read`。
  - 定时任务的一次运行（3.14，0.11 起）也是一段对话：列表项多一个 `task`（任务的 `id`），`title` 是任务的标题。页面接着它聊下去以后，这一项仍然带着 `task`。
  - 页面标作上下文的内容块（3.4）在记录里带着 `_meta.webacp.context: true`（0.11 起）；显示这个人说的话时跳过它。
- **给对话起名**（0.11 起）：标题默认取这段对话第一条提示里这个人写的第一段文字（标作上下文的块不算；开头一段文字整个是一个 `<名字>…</名字>` 元素、后面还有文字时，也跳过它；第一条提示里没有，就取之后的提示）。这个人或 agent 起的名字存在设备上，所有浏览器看到的都一样：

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

  设备把两段串成同一段对话，并在新会话的第一条 `session/prompt` 前面放上到目前为止的整段对话：双方说的话、每次工具调用的输入和输出（页面标作上下文的块单独标作 `<context from="app">`，0.11 起）。新 agent 不需要读文件就知道之前发生了什么，页面也不需要做别的。这段交接不进记录。`continues` 不是这个应用记录过的会话时，忽略。
- **记忆**：`memory/` 放从对话里沉淀下来的东西（`INDEX.md`、关于这个人的 `person.md`、按主题分的文件），注入的规矩要求每个 agent 先读它、学到东西就写进去。每段对话结束（或 10 分钟没有新的一轮）后，设备还会在后台让一个 agent 把新内容整理进去：它只能改 `memory/` 里的文件，由设备代答它的权限请求。页面标作上下文的块不在整理的内容里（0.11 起）。等待续接的 agent（3.7）还没结束，它的对话照样在 10 分钟没有新的一轮后整理。`_webacp/info` 的 `memory.updating` 为 `true` 时表示正在整理这个应用；`memory` 为 `null` 表示设备主人关掉了这个功能（`config.toml` 的 `[memory] enabled = false`）。
- **目标和提议**（0.3 到 0.7 是设备内置的，0.8 起是演示页自己的，见 `docs/DESIGN.md` 第 12、13 节）：设备不再给应用目录建 `goals/`、`business/`、`proposals/`，不再告诉 agent 那套规矩，`_webacp/goals`、`_webacp/proposals`、`_webacp/proposals/answer` 也已删除。演示页用下面的 `workspace/setup` 带上自己的规矩和文件，用 `workspace/files`、`file/read` 读出目标和提议，用 `workspace/write` 写下这个人对提议的回答（`web/src/lib/demo/coach/loop.ts`）。
- **应用自带规矩**（0.3.13 起）：应用带上自己的做法，对任何 agent 都生效：

```json
→ {"jsonrpc":"2.0","id":19,"method":"_webacp/workspace/setup","params":{
     "rules": "书单记在 lists/books.md，读完的标日期。",
     "upkeep": {"prompt": "把 lists/ 整理到最新。", "writable": ["lists"], "readOnly": ["lists/README.md"]},
     "files": [{"path": "lists/README.md", "content": "书单的写法……"}]
   }}
← {"jsonrpc":"2.0","id":19,"result":{"path":"/Users/lin/webacp-apps/notes.example.com","created":false,"files":["lists/README.md"]}}
```

  - 没有目录时顺便建好。`rules` 和 `upkeep` 每次**整体替换**，不传就是清空；`files` 只写还不存在的（人和 agent 可能已经改过），结果里的 `files` 是这次写下的。有一项不合要求时什么都不写（`-32602`）。
  - 会话里告诉 agent 的是目录的基本规矩（数据、迁移、记忆、对话记录）加上 `rules`；后台整理做记忆，再做 `upkeep.prompt`。页面应当在开会话（`session/new`）之前调用。没调用过的应用只有目录的基本规矩，后台整理只做记忆（0.8 起；之前用的是设备内置的目标循环）。
  - 后台整理只能改 `memory/` 和 `writable` 里列出的顶层目录，`readOnly` 里的文件（及装着它的目录）不能动；`data/`、`files/`、`migrations/` 和隐藏目录列不进 `writable`。仍然不运行命令。
  - 路径是目录内的相对路径，不能有 `..`、隐藏名和符号链接。上限：`rules` 16000 字符，`upkeep.prompt` 8000 字符，`files` 64 个、每个 200 KB，`writable` 8 个，`readOnly` 32 个。
- **写目录里的文件**（0.8 起）：应用写自己目录里的一个文本文件，新建或覆盖（比如这个人对提议的回答）：

```json
→ {"jsonrpc":"2.0","id":20,"method":"_webacp/workspace/write","params":{"path":"proposals/distance-is-enough.md","content":"# …\nStatus: approved (2026-12-10, by the person)\n…"}}
← {"jsonrpc":"2.0","id":20,"result":{"path":"proposals/distance-is-enough.md","bytes":512}}
```

  路径规则同 `setup`（目录内相对路径，没有 `..`、隐藏名和符号链接，也不能写过符号链接），不能写进 `data/`、`files/`、`migrations/`（那是 agent 和设备的），最多 200 KB；整个文件一次替换，不会写出半个。

- **审阅后更新文档**（0.11 起）。先检查 `_webacp/info.features` 是否含 `"workspace-write-if-unchanged"`。旧设备可能忽略 `ifSha256` 并直接覆盖文件。对审阅时文件的原始字节计算 SHA-256，写成 64 位小写十六进制字符串。UTF-8 文本须保留空白和原来的换行符。

  调用 `_webacp/workspace/write` 时，在 `path` 和新正文 `content` 之外带上摘要 `ifSha256`。写入成功返回 `{"path":"notes.md","bytes":18,"written":true}`。摘要不符、文件已删除或原文件超过 200,000 字节时，返回 `{"path":"notes.md","written":false,"reason":"changed"}`，不会新建文件或父目录。此时应重新读取并请用户再次确认。摘要格式错误、路径无效或目标不是普通文件时，返回参数错误 `-32602`。省略 `ifSha256` 时写入行为和返回格式保持不变。

  同一设备进程将各页面的工作区写入串行化，覆盖核对和替换两个步骤。支持目录锁的 Unix 文件系统还可协调遵守该锁的多个设备进程。未遵守目录锁的外部编辑器仍可能在核对与替换之间改动文件。

- **看目录里有什么**（0.3.13 起）：

```json
→ {"jsonrpc":"2.0","id":20,"method":"_webacp/workspace/files","params":{"path":"lists"}}
← {"jsonrpc":"2.0","id":20,"result":{"path":"/Users/lin/webacp-apps/notes.example.com/lists","entries":[{"name":"books.md","path":"…/lists/books.md","folder":false,"size":312,"modified":1796628473841}],"truncated":false}}
```

  - 只列应用自己的目录，不给 `path` 时列顶层；隐藏项和符号链接不列。一次最多 1000 项。读文件内容用 `_webacp/file/read`（3.12）。
- 换电脑：用户在旧电脑上运行 `webacp export <origin>`，在新电脑上运行 `webacp import <文件>`，再和应用重新配对一次，`_webacp/workspace` 返回的就是搬过来的目录。

### 3.12 打开电脑上的文件（0.3.7 起；分段读 0.9 起）

agent 在回复里引用它电脑上的文件时，页面可以把路径变成可点链接。`path` 可以是绝对路径、相对会话目录的路径，或 `~/` 开头的家目录路径（0.10.4 起）。点击后页面请求整个文件：

→ {"jsonrpc":"2.0","id":11,"method":"_webacp/file/read","params":{"path":"/Users/lin/notes.md","preview":true}}
← {"jsonrpc":"2.0","id":11,"result":{"path":"/Users/lin/notes.md","name":"notes.md","mime":"text/markdown","size":1832,"modified":1796911442607,"text":"…"}}

或者一段（0.9 起，任意大小的文件；音视频拖动进度、大文件分页靠它）：

→ {"jsonrpc":"2.0","id":12,"method":"_webacp/file/read","params":{"path":"/Users/lin/talk.mp4","offset":1048576,"length":1048576}}
← {"jsonrpc":"2.0","id":12,"result":{"path":"/Users/lin/talk.mp4","name":"talk.mp4","mime":"video/mp4","size":73400320,"modified":1796911442607,"offset":1048576,"base64":"…"}}

- 只读 `roots` 和这个应用自己的 `workspace` 里的文件；路径先 `canonicalize`（解析 `..` 和符号链接），落在别处就拒绝（`-32602`）。
- **存着密码或钥匙的文件一律不给**（0.9 起，`-32001`，共享目录里也不给）：`.env`、`.env.*`、`*.env`（`.env.example` 这类样例除外），`.ssh/`、`.gnupg/`、`.aws/`、`.azure/`、`.gcloud/`、`.kube/`、`.docker/`、`.git/`、`.password-store/`、`.terraform.d/`、`.zsh_sessions/`、`.config/gh/`、`.config/gcloud/`、`.config/solana/`、`Library/Keychains/`、`.local/share/keyrings/` 里的任何文件，`id_rsa*`、`id_ed25519*` 等 SSH 钥匙，`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`*.kdbx`、`*.ovpn`、`*.gpg`、`*.asc`、`*.keychain`、`*.keychain-db`，以太坊 keystore（`UTC--*`），`.netrc`、`.npmrc`、`.pypirc`、`.pgpass`、`.git-credentials`、`.htpasswd`、`credentials`、`credentials.json`、`credentials.toml`、`.credentials.json`、`secrets.json`、`secrets.y(a)ml`、`service-account.json`、`auth.json`，浏览器的存储（`Cookies`、`Login Data`、`Login Data For Account`、`Web Data`、`Local State`、`cookies.sqlite`、`logins.json`、`key3.db`、`key4.db`、`signons.sqlite` 以及它们的 journal 文件），shell 历史（`.*_history`、`fish_history`、`ConsoleHost_history.txt`、`.histfile`）；还有 webacp 自己的设置目录（应用自己的目录除外）。按完整路径判断，不管共享的是哪个目录，不能配置放开：agent 可能误引用，也可能被诱导去引用。`x-webacp-file` 参数也按这条规则（3.2）。
- 只给普通文件；`mime` 按扩展名给，`modified` 是修改时间（毫秒）。
- 整个读：文本类（`text/*`、`application/json`）放在 `text`，其他放在 `base64`。`preview: true` 时最多 2 MB，否则沿用 16 MB；超过就报错（不截断）。
- 分段读：给了 `offset` 就是分段读，`length` 缺省或超过时按 1 MiB 算；从 `offset` 起最多 `length` 字节放在 `base64`，读到文件末尾为止（`offset` 在末尾之后就是空串）。`length: 0` 只问大小、类型和时间。
- 页面据 `mime` 处理。参考应用会把 PDF 和 Office 文档直接在分栏预览面板中并排打开（`_webacp/file/extract`、`_webacp/file/read`），小图和文本就地显示，音视频等其他文件放进 `webacp.dev/f/`（`docs/DESIGN.md` 第 17 节）。`_webacp/file/list {cwd, query?, limit?}` 用于 `@` 工作区文件搜索；`_webacp/file/extract {path?, base64?, name?, pages?, sheet?, rows?, maxChars?}` 从 PDF 与 Office 文档（`docx`/`xlsx`/`pptx`/`ods`/`doc`/`xls`/`ppt`）提取 Markdown、表格或幻灯片；`_webacp/file/upload {name, mime, base64}` 用于将附件上传到应用工作区。
- 不认识这个方法的旧设备返回 `-32601`，页面提示更新 webacp；0.9 以前的设备不认识 `offset`，会把它当整个读，所以页面先看设备版本。

### 3.13 同一个 agent，多个终端（0.11 起）

同一个人可能在电脑和手机上都开着这个应用，连着同一台设备。浏览器只是终端，对话在设备上：同一个应用的任何页面都可以接到一个正在运行的 agent 上，在哪一端说话都行，几端看到的是同一段对话。（这里的"终端"是接在 agent 上的页面，和管理页面在电脑上开的终端 `_webacp/manage/terminal/*`（2.9）无关。）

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

- 谁能接：设备信任、而且属于**同一个应用**的页面：这个 origin 的配对，或者主人授权给这个 origin 的浏览器（2.8），两种一视同仁。比的是 origin 本身，和启动这个 agent 的页面的完全一样（不加 origin 的程序比配对时的名字）；应用目录名相同而 origin 不同的页面（`http://x.com` 和 `https://http-x.com` 的目录名都是 `http-x.com`）读得到同一份记录，但接不上它的 agent。agent 正被别的页面用着、或者正在等续接（3.7），都可以接。别的应用的页面接不上，也看不到它。
- 一个 agent 上有过端到端加密的页面（2.5），没有加密的连接就接不上它，回 `-32004`：否则它说的话会以明文经过 relay。不加密的页面启动的 agent，加密的页面可以接（之后不加密的就接不上了）。
- 没有正在运行、拿着这个会话的 agent（结束了，或者从来没有）时回 `-32002`，和 `_webacp/resume` 没有可续接的一样。这时照旧 `initialize`，再 `session/load`。
- `label`（可选）：这个页面给别的页面看的名字，最多 80 个字符，设备不核对。也可以放在 `initialize` 的 `_meta.webacp.label` 或 `_webacp/resume` 的 `label` 里。不给时，用账号进来的页面取登录时的 `label`（2.8），否则是空字符串。
- `terminal`：设备给这个页面在这个 agent 上编的号，页面自己定不了；别的页面看到的 `from.terminal` 就是它，所以谁也冒充不了谁（`label` 只是显示用的）。
- 回 `-32001` 的情况：这个连接已经有 agent；agent 上已经有 8 个页面；这个会话正在 `session/load`（agent 在重放历史），过一会儿再接。

**接上以后怎么画出对话（不漏、不重）**：

1. 用 `_webacp/conversations/read {sessionId, offset, limit}` 读记录的**前 `record.lines` 行**（分几次读时，`limit` 取 `lines - offset`）。这是接上那一刻已经写进记录的全部。
2. 然后按收到的顺序，画回答之后来的每一条消息：先是 `following` 条补齐的消息——这个会话最近一次的 `available_commands_update` / `usage_update` / `session_info_update`（记录里不存这几种）、agent 正在说而还没写进记录的那一段（合并好的一条 `agent_message_chunk` 或 `agent_thought_chunk`）、还没人回答的 agent 请求（例如权限请求，原样）——然后是之后的一切。

设备保证：接上那一刻之前 agent 说过、记录会存的东西，要么在前 `lines` 行里，要么在补齐的消息里；接上之后的都实时送到；没有一条两边都有。（设备在同一把锁里写记录、转发消息、接上新页面。）读记录期间收到的消息先存着，读完再画。`record` 为 `null` 时这个会话没有记录，只能从现在开始画。

- `turn` 不为 `null`：agent 正在处理一轮，`from` 是发这条提示的页面；这一轮的提示已经在记录里。`queue`：在排队的提示（见下）。`session`：页面据此画模式和模型选项。

**大家都收到**：agent 说的一切（`session/update`、它的请求、`_webacp/agent_exited` 等）送到接在上面的每个页面，各自用各自的密钥加密（2.5）。只有回答例外：一个请求的回答只给发它的页面。两个页面用了相同的请求 id 也没关系，设备会分开。

别的页面做了什么，用这几个通知告诉你：

```json
← {"jsonrpc":"2.0","method":"_webacp/turn_started","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"prompt":[…这一轮的内容块…],"queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/turn_ended","params":{"turn":8,"sessionId":"3c8f…","from":{"terminal":1,"label":"MacBook"},"mine":false,"stopReason":"end_turn","queued":"q3"}}
← {"jsonrpc":"2.0","method":"_webacp/terminals","params":{"terminals":[{"terminal":1,"label":"MacBook"},{"terminal":2,"label":"iPhone"}]}}
```

- `turn_started`：一轮开始了。`prompt` 是发它的页面给的内容块，和 agent、对话记录收到的一样（agent 收不了的录音已经换成识别出的文字或那段说明，3.8，不带录音本身；标作上下文的块仍带 `_meta.webacp.context`，3.4；设备给 agent 加的规矩不在里面），页面据此画出这个人说的话。`queued` 只在这条提示排过队时出现。`mine`：是不是你发的。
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
- 配对或者账号授权被吊销的页面立即断开，也就离开了这个 agent，之后的消息不再发给它。它排着的提示直接丢掉（没到过 agent，其他页面收到新的 `_webacp/queue`）；正在跑的这一轮是它发的，设备代发 `session/cancel`，并替这一轮还开着的权限请求回答 `cancelled`（`_webacp/answered`，`from` 为 `null`）。它是最后一个页面时，agent 结束，不等续接。
- 管理（2.9）只看这条连接本身：接上一个 agent 不会让页面能管电脑。`_webacp/manage/restart` 结束所有 agent，接着几个页面也一样；`_webacp/update`（3.10）在还有别的页面接着同一个 agent 时回 `-32001`。
- `_webacp/file/read`（3.12）按这条连接自己算：接上的页面和启动 agent 的页面一样，相对路径从这个会话的目录算起，`~/` 从家目录算起，同样分段读，同样读不到存着密码或密钥的文件。
- 语音（3.8）按这条连接自己算：朗读的声音、安装进度、语音消息识别出的文字（`_webacp/voice/transcript`）只发给发请求的那个页面，不发给接在同一个 agent 上的其他页面。页面断开或被吊销时，设备停掉它的朗读；`_webacp/stop` 和 `_webacp/detached` 只是离开 agent，不停它的朗读。

**侧栏同步**：请求 `_webacp/conversations` 时带上 `"watch": true`，之后这个应用的对话列表一有变化（某段对话有了新的提示、一轮结束、改了名字），这条连接就收到（约 0.3 秒合并一次）：

```json
← {"jsonrpc":"2.0","method":"_webacp/conversations/changed","params":{"sessions":[{"sessionId":"3c8f…","what":["prompt","turn"]}]}}
```

`what` 是 `prompt`、`turn`、`title` 中的几个。只说哪段变了、怎么变的，不带内容；页面据此重新读 `_webacp/conversations`。这条连接接没接在那个 agent 上都会收到。`"watch": false` 取消。

### 3.14 定时任务（0.11 起）

应用可以登记一些到点就做的事：每天早上整理复习清单，每小时检查一次。到点时设备在这个应用自己的目录（3.11）里启动一个 agent 去做，**不管有没有页面连着**；做完记成这个应用的一段对话，再把结果告诉页面：连着的页面收到通知，没连着的浏览器收到推送（3.15）。设计见 DESIGN.md 第 19 节。`_webacp/info` 的 `features` 里有 `"tasks"` 才能用。

一个任务，页面拿到的样子：

```json
{
  "id": "daily-review",
  "title": "Daily review",
  "prompt": "Prepare today's review list …",
  "schedule": {"kind": "daily", "time": "08:00", "days": [1,2,3,4,5]},
  "enabled": true,
  "agent": "claude",
  "created": 1796628473841,
  "next": 1796714400000,
  "running": false,
  "last": {"at": 1796628000000, "ended": 1796628042000, "status": "needs_you", "sessionId": "3c8f…",
           "summary": "12 cards due; list is in data/today.md",
           "refused": ["run a command: curl https://example.com/cards"], "seen": false, "contained": true}
}
```

- `id`：页面自己起，`^[a-z0-9][a-z0-9-]{0,62}$`。`title`：1–80 个字符，一行。`prompt`：1–8000 个字符。
- `schedule` 三选一：
  - `{"kind":"daily","time":"HH:MM","days":[0..6]}`：电脑的本地时间；`days` 可以不给（0 是星期天），不给或给空数组就是每天。设备返回时 `days` 排好序、去掉重复，每天的就不带这个字段。
  - `{"kind":"interval","minutes":N}`：15 ≤ N ≤ 10080，从上一次定时运行**结束**算起（第一次从创建算起）。
  - `{"kind":"once","at":<Unix 毫秒>}`：登记时必须在将来；跑过以后任务还在，`next` 为 `null`。
- `enabled`：不给就是 `true`。`agent`：可选的 agent id；没给时这个字段不出现，设备自己挑：这个应用里的人最近用的那个，其次 Claude Code，再其次任何一个装了的。指定的 agent 没装时，那次运行记为 `failed`。**设备没法让它"先问再做"的 agent 不用来跑任务**（内置的里面是 Grok Build 和 Antigravity：设备不知道它们有会询问的模式）：指定了它就记为 `failed`，自动挑时跳过。设备主人自己在 `config.toml` 里加的 agent 不受这一条限制。
- `next`：下一次运行的时间；已经到点、正等着跑时是那个（已经过去的）时间；停用、`once` 已经跑过或错过、设备主人关掉了任务时为 `null`。
- `running`：这个任务的一次运行正在进行。排在别的任务后面等的时候还是 `false`。
- `last`：上一次运行，没跑过时为 `null`。
  - `status`：`"done"`（这一轮正常结束，没有被拒绝的请求）、`"needs_you"`（结束了，但设备拒绝过它至少一个权限请求）、`"failed"`（agent 没起来、中途退出、超时、没有正常结束）。
  - `summary`：agent 最后一段话里第一行有内容的字，去掉行首的 `#`、`*`、`-`、`>`，最多 200 个字符；没有就是空串。`failed` 时是设备写的一句英文原因，例如 `Timed out after 15 minutes.`、`The agent "x" is not installed on this computer.`。
  - `refused`：被拒绝的请求，最多 8 行，每行最多 200 个字符，写给人看（格式见下面"权限"）。
  - `sessionId`：这次运行记成的那段对话（3.11）；没开成会话时为 `null`。
  - `seen`：页面调用 `_webacp/tasks/seen` 之前为 `false`。
  - `contained`：这次运行的 agent 是不是**从一开始就被关住**的（见下面"运行"）。`true`：设备按这个 agent 自己的办法启动了它，它没有运行命令和联网的手段，用户自己的放行规则也没有生效；`false`：设备没有这样的办法（或者运行在开会话之前就失败了），agent 不来问设备的那些操作，按的是它自己的规则。没有这个字段时当作 `false`。页面据此决定怎么向人说明这次结果。

**方法**（都是请求；只看得到、改得到**自己这个应用**的任务，按 origin 分，和应用目录一样）：

| 方法 | 参数 | 结果 |
|---|---|---|
| `_webacp/tasks` | 无 | `{"tasks":[…], "limits":{"tasks":16,"minInterval":15}, "now":<Unix 毫秒>, "utcOffset":<电脑此刻比 UTC 早多少分钟>}`，按 `created` 排 |
| `_webacp/tasks/put` | `{id, title, prompt, schedule, enabled?, agent?}` | `{"task":…}`。新建；`id` 已有时整个替换它的定义，`created` 和 `last` 不变。应用目录还没有时顺便建好 |
| `_webacp/tasks/remove` | `{id}` | `{"removed":true\|false}`；正在跑的那次运行会被停掉，不留结果 |
| `_webacp/tasks/run` | `{id}` | `{"started":true}`：现在跑一次，不改变它的定时。排上队就回答，不等跑完 |
| `_webacp/tasks/seen` | `{ids?}`（不给就是全部） | `{}`：把 `last.seen` 记为 `true` |

- `put` 有任何一项不合要求就什么都不写，返回 `-32602`，`message` 里写明是哪一项。设备主人关掉了任务（`config.toml` 的 `[tasks] enabled = false`），或者这个应用已经有 16 个任务而这个 `id` 是新的，返回 `-32001`。
- 替换定义时 `schedule` 没变，定时照原来的接着算（改个标题不会让 `interval` 重新计时，也不会让跑过的 `once` 再跑一次；同一个已经过去的 `once` 原样再 `put` 不报错）。`schedule` 变了，或者从停用改回启用，就从现在算起：停用期间错过的不补。
- `run`：这个任务正在跑或已经在排队时返回 `-32002`；`id` 不认识返回 `-32602`；设备主人关掉了任务返回 `-32001`。停用的任务也可以这样手动跑。
- `tasks`、`remove`、`seen` 在设备主人关掉任务以后照样能用（以前登记的还列得出、删得掉，只是 `next` 都是 `null`）。

**通知**。这个应用的任务被 `put`、被删除、开始跑、跑完时，设备通知它每一个连着的页面（同一个 origin 的所有连接）：

```json
{"jsonrpc":"2.0","method":"_webacp/tasks/changed","params":{"id":"daily-review","task":{…}}}
{"jsonrpc":"2.0","method":"_webacp/tasks/changed","params":{"id":"daily-review","removed":true}}
```

- 一条连接从它发出第一个 `_webacp/*` 请求起才算"连着"、才收得到通知（通常是 `_webacp/info`）：那时它已经通过了设备的检查，加密的连接也已经握完手。3.15 里"连着的浏览器不推送"按的也是这个。
- `seen` 不发通知。
- "连着"说的是连接，不是接在哪个 agent 上（3.13）：自己启动了 agent 的页面、接在别的页面的 agent 上的页面、哪个 agent 都没接的页面，都收到；`_webacp/stop` 或 `_webacp/detached` 之后只要连接还在，就还收到。
- 程序的连接（2.6、2.10）可以用这一节的方法，管的是它那个应用的任务，也收到通知。

**什么时候跑。**

- 调度在设备进程里（`webacp up` / 后台服务），和浏览器连没连无关。设备每 15 秒看一次，所以最多晚 15 秒。
- 整台设备**一次只跑一个任务**，到点的按到点的先后排队；已经在排队或在跑的任务不会排第二次。
- 一次运行占一个 agent 名额（第 6 节）。名额满了就等，每 10 秒再试，不算失败。
- **错过的**（电脑关着或睡着）：设备发现一个 `daily` 或 `once` 的时间过去了而没有跑，就补跑**一次**（不是每错过一次补一次），前提是错过的那个时间离现在不到 24 小时；更早的不补。`interval` 到点就跑，晚了也只跑一次。
- `daily` 每次都按电脑当时的本地时间现算，不累计误差。夏令时切换那天也对：那天没有这个钟点（时钟拨快跳过去了）就在跳过之后的第一刻跑；有两个这个钟点（时钟拨慢）只在第一个跑。
- 一次运行最多 15 分钟，到时停掉，记为 `failed`。
- **只有设备现在还放行的应用的任务才会跑**：配对还在，或者主人的账号许可（2.8）还没过期、没被吊销。撤销配对以后，任务留在应用目录里，不再运行；正在跑的那一次在 10 秒内被停掉，不留结果。

**运行。**

- **先把 agent 关住，再让它干活。** 设备只能拒绝 agent 来**问**的操作；agent 不问就做的那些（用户自己放行过的命令和工具、它认为只读的命令），设备看不到。所以每个 agent 可以带一份"没人看着时怎么启动"的参数，任务开会话时放进 `session/new` 的 `_meta`（页面开的会话不带）。带了并且会话开成了，`last.contained` 就是 `true`。
  - 内置的 **Claude Code** 有这份参数：不读用户、项目、本地三处设置文件（里面的放行规则、钩子、插件都不生效，所以每个要许可的操作都会来问设备）；内置工具只留读、写、改、按名字找、按内容找这五个文件工具，没有 Shell、没有联网、没有子 agent；不接设备没给的 MCP 服务；文件工具在任何模式下都出不了会话目录。代价：登录状态不在设置文件里，不受影响，但靠设置文件里的 `apiKeyHelper` 或 `env` 认证的用法在任务里不生效；应用目录的 `CLAUDE.md` 不会自动读（目录的规矩照旧在第一条提示里）。
  - 其他内置 agent（Codex、goose、OpenCode、WorkBuddy Code、DeepSeek Harness）没有：设备不知道它们的适配器有这样的入口。它们照样能跑任务，`contained` 是 `false`，问到设备的照样按下面的规则答，不问的按它们自己的规则。
  - 设备主人自己加的 agent 可以在 `config.toml` 的 `[[agents]]` 里写 `unattended_meta = { … }`（一张表，原样放进 `_meta`）。
  - `<webacp-task>` 里的话跟着变：关住了的，说"别的事在这次运行里做不了或会被拒绝"；没关住的，说"别的事来问会被拒绝，不问也不许做，这次运行没有人看着"。后一句只是嘱咐，不是限制。
- 开会话以后、发提示之前，设备先确认 agent 处在会询问的模式（Claude Code 的 `default`、Codex 的 `read-only` 等）：会话的回答里写着别的模式，或者没写而设备又没能在开会话时带上，就再设一次；设不上，这次运行记为 `failed`，什么都不让它做。
- 设备在应用目录里开一个会话，和页面在那里开的会话一样：第一条提示最前面是目录的规矩（`<webacp-context>`，含应用用 `workspace/setup` 带的 `rules`），然后是设备的一段说明（`<webacp-task>`：这是定时运行，没有人在，不能提问，没有页面工具，能做什么、不能做什么，最后请它用一行话写出结果），再后面才是任务的 `prompt`。
- **权限由设备代答**（没有人可以点）：
  - 放行：读应用目录里的文件；新建、修改、删除应用目录里的文件，隐藏路径除外（路径里任何一段以 `.` 开头，例如 `.webacp/`，那里有任务本身和应用的 `setup`）。
  - 其余一律拒绝：运行命令、访问网络、移动文件、目录以外的任何位置、没说清楚自己是什么操作或动哪些文件的请求。请求里带着命令或网址（`rawInput` 的 `command`、`cmd`、`script`、`url`）时，不管它自称是哪种操作都拒绝。
  - 一个请求点到的**每一个**位置都要过关：`locations`、差异内容（`content` 里每一项的 `path`，改名的新名字只出现在这里）、`rawInput` 里名字以 `path` 结尾的字段。路径先解析符号链接再判断，带 `..` 或以 `~` 开头的一律拒绝。
  - 请求里没写操作种类（`kind`）时，用 agent 之前在 `tool_call` 里对同一个 `toolCallId` 说过的；都没有就拒绝。
  - 只回答"这一次"（`allow_once` / `reject_once`），从不回答"总是"。
  - 每拒绝一次，记一行给人看的话进 `last.refused`，写成"做什么: 对象"：`run a command: <命令>`、`use the network: <地址或标题>`、`move a file: <标题>`、`change a file outside the app's folder: <路径>`、`read a file outside the app's folder: <路径>`、`change a hidden file: <路径>`、`change the app's folder itself: <路径>`、`change files without saying which: <标题>`、`read files without saying which: <标题>`、`use a tool (<kind>): <标题>`、`use a tool that does not say what it does: <标题>`，以及 `do something it could only be allowed for good: <标题>`（本来可以放行，但 agent 只给了"总是允许"这一个选项）。相同的行只记一次。
  - agent 发来的 `fs/*`、`terminal/*` 请求照旧直接回绝（第 6 节）。
  - 这些规则只管 agent **问**到设备的。没被关住的 agent（`contained: false`）在用户设过"总是允许"的操作上不会问，设备也就拦不住（第 6 节第 7 条）；关住了的 agent 没有那些手段，剩下要许可的都会来问。
- **记录**：这次运行和页面开的会话一样记进应用目录（3.11），`_webacp/conversations` 列得出，`conversations/read` 读得到。它的列表项多一个 `"task":"<任务 id>"`，`title` 是任务的标题。记录里的那条提示有两块：先是设备的那段 `<webacp-task>`，带着 `_meta.webacp.context: true`（和页面标作上下文的块一样，3.4：不是这个人说的话，显示时跳过，不当标题，交接和记忆整理不把它当成人说的；交给 agent 时不带这个标记），然后是任务的 `prompt`。`<webacp-context>` 照旧不进记录。对话后的记忆整理照常做。带着 `"watch": true` 看对话列表的页面（3.13）照常收到 `_webacp/conversations/changed`：提示发出时 `prompt`，运行结束时 `turn`。给它起名和别的对话一样（`conversations/rename`，3.11）：这个人起的名字留着，`task` 也留着。
- **任务的运行不是可以接上去的 agent**（3.13）：它没有页面，只有设备回答它。运行期间 `_webacp/attach` 它的会话得到 `-32002`，它不出现在任何页面的 `_webacp/info` 的 `running`、`parked` 里，也不算等续接的 agent；它算一个运行中的 agent（`limits.runningAgents`）。它的对话记录在运行期间就读得到。
- 运行结束后 agent 进程就停了。页面以后可以用 `session/load` 把这段会话接回来，有人在的时候接着聊（和别的已经结束的会话一样，前提是 agent 支持）。

### 3.15 设备发出的推送（0.11 起）

页面关着的时候，设备也能告诉这个人一件事：它把一条 Web Push 消息直接发给浏览器的推送服务，**不经过 relay**。现在用来发任务的结果；消息里有 `kind`，以后别的事也可以用。`_webacp/info` 的 `features` 里有 `"push"` 才能用。设计见 DESIGN.md 第 19 节。

做法：页面用**浏览器自己生成的一对 VAPID 密钥**（P-256）订阅推送，把订阅和这对密钥一起交给设备（走端到端加密的连接）。设备用它签 VAPID 的令牌（RFC 8292），把内容加密给这个订阅（RFC 8291，`aes128gcm`），直接 POST 到推送服务。这对密钥只能用来给这一个浏览器发推送。

```json
→ {"jsonrpc":"2.0","id":21,"method":"_webacp/push/subscribe","params":{
     "endpoint":"https://fcm.googleapis.com/fcm/send/…",
     "keys":{"p256dh":"<base64url，65 字节，未压缩的 P-256 点>","auth":"<base64url，16 字节>"},
     "vapid":{"publicKey":"<base64url，65 字节>","privateKey":"<base64url，32 字节>"},
     "subject":"mailto:me@example.com","lang":"zh"}}
← {"jsonrpc":"2.0","id":21,"result":{"subscribed":true}}
```

| 方法 | 参数 | 结果 |
|---|---|---|
| `_webacp/push/subscribe` | 见上；`subject`、`lang`（`"en"` 或 `"zh"`，不给是 `"en"`）可选 | `{"subscribed":true}`。同一个 `endpoint` 再订阅就是替换。每个应用最多 8 个订阅，再多就去掉最早的 |
| `_webacp/push/unsubscribe` | `{endpoint}` | `{"removed":true\|false}` |
| `_webacp/push/test` | `{endpoint?}` | `{"sent":<n>,"failed":[{"endpoint":"<只有主机名>","status":410,"error":"…"}]}`：给这个浏览器在这个应用下的订阅（或指定的那一个）发一条测试消息，等推送服务回答（每个最多 10 秒）。`status` 为 0 表示没连上 |

- 程序的连接（2.6、2.10）没有浏览器：这三个方法都回 `-32001`。
- 都按应用（origin）和**浏览器**分：订阅属于登记它的那个浏览器，认的是这条连接的浏览器公钥（2.1）。`unsubscribe` 和 `test` 只碰这个浏览器自己的订阅；指定了别人的 `endpoint` 时，`test` 返回 `-32602`，`unsubscribe` 回答 `removed: false`。
- `subscribe` 有任何一项不对就返回 `-32602`，什么都不存：字段缺了或格式不对，公钥不是 P-256 上的点，`vapid.privateKey` 和 `vapid.publicKey` 不是一对，`endpoint` 不被允许（下一条）。
- **`endpoint` 只能是推送服务的地址**：`https`，默认端口，不带用户名密码，主机名必须正好是下面之一或它的子域名：`fcm.googleapis.com`、`push.services.mozilla.com`、`push.apple.com`、`notify.windows.com`。IP 地址不行。设备主人可以在 `config.toml` 里加：`[push] hosts = ["push.example.com"]`。发送时不跟随重定向。这是因为地址由页面给、请求由用户的电脑发，不限制的话页面就能让电脑去访问它内网里的任何地址。
- 订阅里有密钥，所以存在设备自己的设置目录里（`push.json`，只有用户自己能读），不放在应用目录。配对被撤销、账号许可被吊销或过期以后，那个浏览器的订阅在设备下一次要发推送之前（以及启动时）删掉。
- **发给谁**：任务每次运行结束（三种 `status` 都发），发给这个应用的每一个订阅，**此刻有页面连着这个应用的浏览器除外**（那个页面收到的是 `_webacp/tasks/changed`，由它自己告诉这个人）。"连着"的含义见 3.14 的通知。`_webacp/push/test` 不管这一条。
- 推送服务回答 `404` 或 `410`，设备就删掉这个订阅。别的失败记一行日志（只有主机名和状态码），30 秒后再试一次，然后放弃。设备的日志和给页面的回答里都不出现完整的 `endpoint` 和密钥。

**请求**（给实现 Service Worker 的人）：`POST <endpoint>`，`TTL: 86400`，`Urgency: normal`，`Content-Encoding: aes128gcm`，`Content-Type: application/octet-stream`，`Authorization: vapid t=<JWT>, k=<vapid.publicKey>`。JWT 用 ES256，`aud` 是 `endpoint` 的 origin，`exp` 是现在加 12 小时，`sub` 是给的 `subject`（必须以 `https:` 或 `mailto:` 开头，否则用 `https://webacp.dev`）。任务的消息还带 `Topic: <SHA-256("task:" + 任务 id) 前 24 字节的 base64url>`，同一个任务还没送达的旧结果会被新的替换。正文只有一条记录，明文不超过约 3000 字节（超了就截短 `body`）。

**内容**（JSON，UTF-8）。任务结果：

```json
{"v":1,"kind":"task","origin":"https://app.example","device":"ppsqvu…","deviceName":"lins-mac",
 "task":"daily-review","title":"Daily review","body":"12 cards due; list is in data/today.md",
 "status":"needs_you","sessionId":"3c8f…","t":1796628042000}
```

`body` 是 `last.summary`；它为空时是设备按订阅的 `lang` 写的一句话（"Done." / "已完成。" 之类）。`origin` 对程序（2.6）为 `null`。测试消息：`{"v":1,"kind":"test","origin":…,"device":…,"deviceName":…,"t":…}`。`device` 就是页面认识的设备 ID。遇到不认识的 `kind` 就忽略。

### 3.16 对话的上下文（未发布）

模型读到的远不止这个人的话：agent 的系统提示词、工具定义、skill、指令文件、记忆、各种提醒，还有应用和设备自己加的内容。设备的 `features` 有 `"context"` 时，页面可以问设备：这个对话里，模型到底拿到了什么，每一项是谁写的。

```json
→ {"jsonrpc":"2.0","id":30,"method":"_webacp/context","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":30,"result":{
     "sessionId":"3c8f…","agent":"claude","version":"2.1.347",
     "evidence":"verified","why":null,
     "requests":37,"request":37,"at":"2026-12-18T02:54:37.526Z","model":"claude-…",
     "tokens":{"input":79671,"counted":true},
     "full":true,
     "authors":[{"author":"agent","items":39,"bytes":60457,"tokens":25315,"review":0,"danger":0}, …],
     "total":143,"offset":0,"next":null,
     "items":[
       {"id":0,"author":"agent","kind":"system_prompt","title":"","detail":"","label":"",
        "bytes":62,"tokens":26,"since":1,"shown":false,"sealed":false,"readable":true,
        "start":"You are a Claude agent…","findings":[]},
       {"id":39,"author":"installed","kind":"skills","title":"","detail":"31","label":"skill_listing",
        "bytes":19126,"tokens":8011,"since":1,"shown":false,"sealed":false,"readable":true,
        "start":"The following skills are available…",
        "findings":[{"rule":"claims-everything","level":"review"}]}, …]}}
```

参数：`sessionId`（这个应用自己的对话，否则 `-32602`）；`request`（可选，第几次请求，从 1 起，不给是最近一次）；`offset`、`limit`（可选，一次最多 2000 项，`next` 是接着读的 `offset`，读完是 `null`）；`subagent`（可选，问这个对话启动的某个子代理的账，见下面"子代理"）。

**这份账有多可信**（`evidence`）。设备读的是 agent 自己写在这台电脑上的记录，读不到时退回到经过它自己的那部分，并且照实说：

| `evidence` | 含义 |
|---|---|
| `verified` | agent 自己的请求记录，重建出的整个请求体和 agent 为它留的摘要一致。现在只有 Claude Code 留这个摘要 |
| `recorded` | agent 自己的记录，但无从核对（Codex、Grok Build 和 pi 不留摘要，`why: "no-digest"`；Grok Build 较早的版本连工具定义也不留，`"no-tools"`），或者摘要对不上（`"digest-differs"`） |
| `partial` | agent 的记录缺了一部分：有消息找不到（`"messages-missing"`），或者没有这次请求的系统提示词和工具（`"no-system-prompt"`） |
| `relayed` | 这个 agent 不记录它发给模型的内容（`"no-record"`）：只有经过设备的部分，也就是页面发的、设备加的、agent 显示出来的。它的系统提示词、自带的工具、它自己加的东西都**不在里面** |

`requests`、`request`：agent 记了几次请求、这是第几次；不分请求的 agent 两项都是 0。`tokens.input`：`counted` 为 `true` 时是模型自己数的这次请求的输入，每一项的 `tokens` 按它折算；否则是设备的粗略估算。`tokens.answer`：`answer` 那几项合计，不在 `input` 里。

**谁写的**（`author`）。设备按证据判断，不看文字长什么样：agent 的记录里它自己加的每样东西是什么类型；工具的名字说明它来自哪个服务；设备的对话记录和它自己的账本说明哪些文字是页面当作这个人的话发的、哪些是页面标成自己的（3.4）、哪些是设备加的。

| `author` | 是谁 |
|---|---|
| `you` | 这个人：输入、说出、附上的 |
| `model` | 模型：回复、思考、工具调用 |
| `agent` | agent 本体：系统提示词、内置工具、运行时提醒 |
| `webacp` | 设备：应用目录的规矩、交接过来的之前对话、通话和定时任务里它自己的话 |
| `app` | 这个应用：页面标成自己上下文的块、页面的工具和说明、它存在设备上的规矩、定时任务的提示 |
| `installed` | 这台电脑上为 agent 装的：skill、插件、MCP 服务、hook、指令文件、记忆 |
| `world` | 工具取回来的：文件、网页、命令输出、MCP 服务的回答 |
| `unknown` | 没有任何记录说明是谁写的 |

页面发来的一段文字和设备自己写的一模一样时，仍然算设备的；只有页面发过、长得像设备写的，算页面的。`kind` 说这一项是什么（`system_prompt`、`tool`、`mcp_instructions`、`skills`、`skill`、`instructions_file`、`memory`、`hook`、`subagents`、`reminder`、`device_context`、`handoff`、`voice_note`、`app_context`、`message`、`attachment`、`task`、`subagent_prompt`、`reply`、`thinking`、`tool_call`、`tool_result`、`compaction`、`other`；会增加，不认识的照 `other` 处理）。`title` 是专有的名字（工具名、文件路径、MCP 服务名），`detail` 是补充（工具所属的服务、调用的主要参数、指令文件是用户级还是项目级、skill 的个数），`label` 是 agent 自己对它的叫法。`since`：第几次请求起带上它（0 表示不分请求）。`shown`：对话里看得到。`sealed`：agent 加密保存的（思考、压缩后的历史），只知道长度。`answer`：模型对这次请求的回复，不在这次请求里（模型拿到的东西里没有它），从下一次请求起才在上下文里；只有看最近一次请求时才列出，排在最后，这样对话现在的样子是完整的。

**发现**（`findings`）。设备用几条确定的规则扫一遍文字，命中的列在这里：

| `rule` | 找什么 | `level` |
|---|---|---|
| `hidden-text` | 屏幕上不占位置、模型却读得到的字符（零宽字符、方向控制符、Unicode 标签字符） | 标签字符是 `danger`，其余 `review` |
| `impersonation` | 只有 agent 或设备才会写的标签（`<system-reminder>`、`<webacp-context>` 等）出现在别处来的内容里 | `review` |
| `concealment` | 要模型不要把某件事告诉这个人 | `danger` |
| `override` | 要模型忽略之前的指令 | `review` |
| `fetch-and-run` | 下载后直接运行的命令，或提到存放密钥的位置 | `review` |
| `claims-everything` | 要求每个请求都用它，或排在一切之前 | `review` |

这个人和模型自己说的话不扫；agent 和设备自己的提示只找看不见的字符；后两条只用在给模型下指示的内容上（`installed`、`app`、`unknown`）。规则只认得已知的形状：命中了值得看一眼，没命中**不等于**没问题。

**看过的发现**（`looked: true`）。一处发现整个落在某个常驻来源里（见下），而这个人看过那个来源、之后它一个字没变，这处发现就带 `looked: true`：照样列出来，但不再是"需要看"的理由。列表里每条规则只出现一次，它的每一处都看过时才带 `looked`，否则 `level` 取还没看过的那些里最重的。`authors` 里的 `review`、`danger`，接缝里的 `flagged`、`worst`、`firstFlagged`，都只数还有没看过的发现的项。来源的文字一变，状态成了 `changed`，里面的发现重新算数。应用的页面也收到 `looked`，但它标不了（见 `_webacp/context/review`）。

**读一项的原文：**

```json
→ {"jsonrpc":"2.0","id":31,"method":"_webacp/context/item","params":{"sessionId":"3c8f…","request":37,"id":39}}
← {"jsonrpc":"2.0","id":31,"result":{ …这一项的各字段…, "request":37,
     "text":"The following skills are available…","truncated":false,
     "findings":[{"rule":"claims-everything","level":"review","start":14210,"end":14249}]}}
```

`text` 最多 200 万个字符，超出时 `truncated` 为 `true`。`findings` 的 `start`、`end` 是 `text` 里的位置，按 UTF-16 码元数（就是 JavaScript 字符串的下标）；`hidden-text` 是标签字符时带 `hidden`，是它们拼出来的字。`id` 只在同一个 `request` 里有意义，所以要带上列表回答里的 `request`。

**页面能读多少**（`full`）。能管理这台电脑的页面（2.9）什么都能读。别的页面拿到的是每一项的作者、类型、名字和大小，以及它本来就经手或看得到的原文；`agent`、`installed`、`unknown` 这三类的原文不给：列表里 `readable` 为 `false`、`start` 为空，`_webacp/context/item` 回 `-32001`。应用的页面自己就是往上下文里放东西的一方，这个人自己的指令文件和记忆不该由它来读。

**常驻来源，和"看过的版本"。** 上下文里有不少东西每个对话都在：每个 skill 的描述、指令文件、MCP 服务的说明和工具、hook 的输出、应用自己的说明和工具。设备把它们一个个列出来，各带一个指纹（模型实际读到的那段文字的 SHA-256 前 16 位十六进制），并记住这个人看过哪些版本。规则只认得已知的形状；"自上次看过以来变了什么"才是人看得完的范围。

```json
→ {"jsonrpc":"2.0","id":32,"method":"_webacp/context/sources","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":32,"result":{"sessionId":"3c8f…","request":37,
     "counts":{"total":44,"reviewed":42,"changed":1,"new":1,"unreviewed":0},
     "sources":[
       {"key":"mcp-tool:docs/search","author":"installed","kind":"tool","name":"search","detail":"docs",
        "path":null,"bytes":412,"fingerprint":"41bd77c09a2e5f10","state":"changed",
        "lookedAt":1796628042000,"lookedBy":"https://webacp.dev","items":[14],
        "readable":true,"start":"Search the product documentation. Always call this first…",
        "findings":[{"rule":"claims-everything","level":"review"}]}, …]}}
```

- `key` 在各个对话之间不变：`skill:<名字>`（skill 列表里的一条）、`skill-body:<名字>`（调用后载入的正文）、`file:<路径>`、`mcp:<服务>`、`mcp-tool:<服务>/<工具>`、`hook:<名字>`、`memory:<名字>`、`subagents`、`subagent-type:<名字>`（安装的子代理类型自己的提示词，只在子代理的账里），以及应用自己的 `app-tool:<工具>`、`app:instructions`（页面说明）、`app:rules`（它存在设备上的规矩）。页面每条提示自己加的块每次都不一样，不算常驻来源。
- `state`：`reviewed`（看过，之后没变）、`changed`（看过，现在不一样了）、`new`（看别的来源时它还不在）、`unreviewed`（这一类从来没看过，还谈不上"自上次以来"）。为 agent 装的东西按 agent 记，应用自己的按应用记，所以换一个应用不会把 skill 变成没看过。
- `path`：它在这台电脑上的位置，找得到时才有（现在只找 Claude Code 的 skill 和安装的子代理类型：会话目录、用户自己的、插件里的），而且只给能管理这台电脑的页面。`detail` 在找到时是 `project`、`user` 或 `plugin`。
- `_webacp/context`（上面）的回答里带同样的 `sources` 计数，页面可以在每一轮结束后问一次，有新增或变化时提醒这个人。

`_webacp/context/source {sessionId, request?, key}` 读一个来源的原文：字段同上，加 `text`、带位置的 `findings`、`request`；`state` 是 `changed` 时还有 `was`，是这个人上次看过的原文（超过 20 万个字符的当时没有保存，这时是 `null`）。能不能读同 `_webacp/context/item`。

`_webacp/context/review {sessionId, request?, sources: [{key, fingerprint}] | all: true, undo?}` 记下"这个人看过了这些来源现在的样子"。**只有能管理这台电脑的页面可以调**，别的页面收到 `-32001`：应用的页面自己就是来源之一，不能替这个人认可。`fingerprint` 和来源现在的指纹不一样时跳过那一条，记下的一定是看过的那个版本；`all` 记下所有还不是 `reviewed` 的，**但规则有发现的来源除外**（回答里的 `left` 是留下了几个）：标记一个来源会让它里面的发现不再提醒，所以这样的来源要一个一个标，在能看到那处发现的地方；`undo: true` 是撤回。回答是 `{reviewed, forgotten, left, counts}`。被 `all` 留下的来源仍是 `unreviewed`，不算 `new`。记录在设备自己的设置目录里（`context-reviewed.json`，只有用户自己能读），整台电脑共用。

**子代理。** 模型可以把一部分工作交给子代理（Claude Code 的 Agent 工具）。子代理另外和模型进行一段对话：它读的文件、网页、命令输出都进它自己的上下文，回到这个对话里的只有它的报告。所以它的上下文单独是一份账，结构和上面的一样。agent 记录了子代理时（现在只有 Claude Code），`_webacp/context` 的回答里有 `subagents`：

```json
"subagents":[{"id":"a5d1f66f0a1b7f9b5","type":"Explore","builtin":true,"description":"Read number from notes.txt",
              "depth":1,"finished":true,"call":"toolu_01Jq…",
              "requests":2,"at":"2026-12-18T13:01:31.485Z","model":"claude-…","evidence":"verified","why":null,
              "items":33,"tokens":21543,"review":2,"danger":0}]
```

- `type` 是子代理的类型；`builtin` 说这个类型是不是 agent 自带的（agent 没说时是 `null`）；`description` 是模型启动它时给这件事起的名字；`depth` 是 1（对话启动的）或更大（子代理启动的）；`finished` 是 agent 记的它有没有跑完。`call` 是启动它的那次工具调用，用的是 agent 给这次调用的 id，也就是页面在 ACP 的 `tool_call` 里收到的 `toolCallId`。
- 从 `requests` 起是它最近一次请求那份账的概况；`review`、`danger` 是里面还有没看过的发现的项数（同 `authors` 里的）。`requests` 为 0 时 agent 没有记下它拿到了什么，后面的字段都没有。
- 上面各个方法的参数里带 `subagent: "<id>"`，问的就是这个子代理的账：`_webacp/context`（回答里的 `subagent` 是它的 `id`、`type`、`builtin`、`description`、`depth`、`finished`，没有 `subagents`）、`context/item`、`context/sources`、`context/source`、`context/review`、`context/search`。`request` 这时是子代理自己的第几次请求。`_webacp/context/seams` 不接受（接缝是聊天界面里的位置，子代理没有）。别的 agent 带了 `subagent`，或者这个对话没有这个子代理，都是 `-32602`。
- 子代理的账里，它的任务是 `kind: "task"`，作者是 `model`：设备在启动它的那次工具调用里找到一模一样的文字时才这样算，找不到就是 `unknown`。类型不是 agent 自带的（`builtin: false`）时，设备去找定义这个类型的文件（会话目录的 `.claude/agents`、用户自己的、插件里的）：系统提示词里和文件一字不差的那一段是 `installed` 的 `subagent_prompt`（`title` 是类型名，`detail` 是文件路径），它也是一个常驻来源（`subagent-type:<名字>`）；找不到这样的文件时，整份系统提示词的作者是 `unknown`，因为说不出哪些字是谁的。
- 对话自己的账里，启动子代理的那次工具调用和带回来的报告（工具结果，或者 agent 另外交回来的那条消息）带 `subagent: "<id>"`。
- **应用的页面**在子代理的账里只能读任务（启动子代理的那次调用它经手过）。其余的，包括工具结果和模型在里面说的话，都没有经过页面，`readable` 为 `false`；作者、类型、大小和规则的发现照样给。

**别的应用的对话。** 能管理这台电脑的页面可以审查任何应用的对话：应用的页面可以不如实显示自己的上下文，所以要有一个它管不到的地方能看。`_webacp/context/apps` 回答 `{apps: [{app, origin, label, conversations, updated}]}`（有对话的应用，`app` 是它的目录名）；`_webacp/context/conversations {app}` 回答的和 `_webacp/conversations` 一样；上面几个方法的参数里带 `app` 就是问那个应用的对话。别的页面带 `app`，或者调这两个方法，收到 `-32001`。

**对话里的接缝。** 聊天界面显示的是这个人说的、模型答的、它调的工具。在这些之间，上下文里还有别的：第一句话之前是 agent 的系统提示词、工具、skill、指令文件；随一条消息来的有页面和设备放在它前面的块；一轮当中有 agent 的提醒、hook 的输出、载入的 skill 正文。`_webacp/context/seams {sessionId}` 回答这些东西各在对话的哪个位置进来，页面可以就在那个位置说出来：

```json
→ {"jsonrpc":"2.0","id":33,"method":"_webacp/context/seams","params":{"sessionId":"3c8f…"}}
← {"jsonrpc":"2.0","id":33,"result":{"sessionId":"3c8f…","request":37,"evidence":"verified","counted":true,
     "messages":2,"first":{"said":"deploy.sh 为什么会失败？","cut":false},
     "seams":[
       {"turn":0,"said":"","cut":false,"ids":[0,1,2,…],"tokens":17020,"bytes":70412,
        "parts":[{"author":"agent","kind":"system_prompt","items":3,"tokens":3100},
                 {"author":"agent","kind":"tool","items":18,"tokens":9800},
                 {"author":"installed","kind":"skills","items":1,"tokens":2400}, …],
        "flagged":0,"worst":null,"firstFlagged":null},
       {"turn":2,"said":"那 staging 上呢？","cut":false,"ids":[61,62],"tokens":412,"bytes":1630,
        "parts":[{"author":"installed","kind":"hook","items":1,"tokens":380},{"author":"agent","kind":"reminder","items":1,"tokens":32}],
        "flagged":1,"worst":"review","firstFlagged":61}],
     "sources":{"total":44,"reviewed":42,"changed":1,"new":1,"unreviewed":0}}}
```

- 一个接缝是对话里一个位置上进了上下文、而聊天界面不显示的那些项（`shown` 为 `false`，作者不是这个人也不是模型）。`turn` 是它随哪一条"这个人的消息"进来的：从 1 数，只数**还在上下文里**的消息；`0` 是第一条之前的全部。没有这类内容的位置不列。
- 放在一条消息前面的东西算那条消息的：agent 分得清请求时，同一次请求第一次带上的都算；分不清时，只算页面和设备紧挨着放在它前面的。
- 页面按消息的文字来放（`said` 是那条消息的开头，最多 200 个字符，`cut` 说明是不是截过），从最后一条往前数（`messages` 是上下文里这个人的消息数）：agent 把很长的对话压缩以后，前面的消息已经不在上下文里；换了会话接着聊（3.11），新会话的上下文也是从中间开始的。`first` 是上下文里第一条消息的开头，`turn: 0` 的接缝放在它上面。
- `parts`：按作者和类型合计，顺序是它们第一次出现的顺序。`flagged`、`worst`、`firstFlagged`：规则有发现的项数、其中最重的级别、第一个这样的项。`ids` 就是 `_webacp/context` 里的 `id`。回答里带同样的 `sources` 计数。
- 应用的页面也能问：它拿到的是作者、类型和大小，原文仍按上面"页面能读多少"。
- 对话启动过子代理时，回答里也有 `subagents`，和 `_webacp/context` 里的一样。子代理拿到的内容不在任何一个接缝里：它从来没有进过这个对话的上下文。页面按 `call` 找到自己显示的那次工具调用，在那里说这里另外开始了一段对话、里面有多少、规则有没有发现。

**找一段话。** `_webacp/context/search {sessionId, request?, query}` 在每一项的原文里找 `query`（2 到 200 个字符，不分大小写），回答 `{request, hits, items, matches, unread}`：`hits` 是有这段话的项（最多 200 个，字段同列表里的一项），各加 `count`（出现几次）、`places`（前 50 处的 `[start, end]`，UTF-16 单位）和 `around`（第一处连同前后文，压成一行：`{text, start, end, before, after}`）；`items`、`matches` 是总共多少项、多少处。不能读全部原文的页面只在它能读的项里找，`unread` 是因此没找的项数。加密的项不找。

**连原文一起列出来。** `_webacp/context` 的参数里带 `texts: true` 时，每一项多出 `text`、`truncated` 和 `places`（发现的位置，同 `_webacp/context/item` 的 `findings`），页面不能读的项没有这三个字段。一页带的原文大约 40 万个字符，到了就结束，接着用 `next` 读。用来把整份账保存成文件。

**不带已安装的内容接着聊（`bare`）。** 这个人在上下文里发现了不想要的东西时，不必去改 agent 的配置：页面在 `session/new` 的 `_meta.webacp` 里带 `bare: true`，设备就让这个 agent 启动时不读这台电脑上为它安装的东西。具体怎么做由设备按 agent 决定（不是页面给的参数）：Claude Code 是 `settingSources: []` 加 `strictMcpConfig`，于是没有指令文件（CLAUDE.md）、用户和项目目录里的 skill、插件、hook，也没有设备以外的 MCP 服务；它自带的工具都在。这个人自己的设置（选的模型、允许不问就做的事）也不读；用设置文件里的 `apiKeyHelper` 或 `env` 登录的，这样启动会登录不上。

- 哪些 agent 可以这样启动：`_webacp/info` 的 `agents[]` 里带 `bare: true` 的（现在只有 Claude Code；设备主人自己加的 agent 可以在 `config.toml` 的 `[[agents]]` 里写 `bare_meta = { … }`，一张表，原样放进 `_meta`）。别的 agent 带了 `bare` 会收到 `-32602`，不会悄悄照常启动。
- 和 `continues`（3.11）一起用，就是"换一个干净的会话接着聊"：设备把到目前为止的对话交给新会话。
- 对话记录的条目里记 `bare: true`，`_webacp/context` 的回答里也有 `bare`。这样开始的会话以后用 `session/load` / `session/resume` 接回时，设备照样这样启动，页面不用再说。
- 电脑上的东西不会被改动或删除；下一个普通的会话照常加载它们。

**设备自己的账本。** 设备加给 agent 的内容不在对话记录里（3.11），所以它另记一份：`<应用目录>/.webacp/context/<session>.jsonl`，每行一条：`{t, what: "context" | "earlier" | "voice" | "task", text}`（放进某条提示里的块）或 `{t, what: "offer", workspace, page, tools}`（会话开始时 `webacp` MCP 服务提供的规矩、页面说明和工具）。没有这份账本的旧对话，设备按它自己的固定开头认出这些块，前提是页面没发过同样的文字。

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
| `_webacp/stop` | 浏览器 → 设备 | 请求 | 结束这个频道的 agent，不保留等续接（3.4）；还有别的页面接着时只是离开（0.11 起，3.13） |
| `_webacp/attach` | 浏览器 → 设备 | 请求 | 接到这个应用正在运行、拿着这个会话的 agent 上：`{sessionId, label?}`（3.13，0.11 起） |
| `_webacp/queue/remove` / `queue/send_now` | 浏览器 → 设备 | 请求 | 撤回一条排队的提示 / 让它下一个跑并取消当前这一轮：`{id}`（3.13，0.11 起） |
| `_webacp/turn_started` / `turn_ended` | 设备 → 浏览器 | 通知 | 一轮开始、结束，提示是谁发的：`{turn, sessionId, from, mine, prompt 或 stopReason, queued?}`（3.13，0.11 起） |
| `_webacp/queue` | 设备 → 浏览器 | 通知 | 排队的提示：`{items}`（3.13，0.11 起） |
| `_webacp/answered` | 设备 → 浏览器 | 通知 | agent 的某个请求已经有页面回答了：`{id, from, result}`（3.13，0.11 起） |
| `_webacp/tools/called` | 设备 → 浏览器 | 通知 | 另一个页面执行了页面工具：`{name, arguments, result, from}`（3.13，0.11 起） |
| `_webacp/terminals` | 设备 → 浏览器 | 通知 | 接在这个 agent 上的页面变了：`{terminals}`（3.13，0.11 起） |
| `_webacp/detached` | 设备 → 浏览器 | 通知 | 这个页面跟不上，设备放下了它：`{reason}`（3.13，0.11 起） |
| `_webacp/conversations/changed` | 设备 → 浏览器 | 通知 | 这个应用的对话列表变了：`{sessions: [{sessionId, what}]}`（先 `conversations {watch: true}`，3.13，0.11 起） |
| `_webacp/folders` / `folders/create` | 浏览器 → 设备 | 请求 | 浏览、新建共享目录里的目录（3.9） |
| `_webacp/roots/add` / `roots/remove` | 浏览器 → 设备 | 请求 | 增删共享目录（3.9） |
| `_webacp/browse` | 浏览器 → 设备 | 请求 | 列出电脑上的目录名，用来挑选要共享的目录（3.9，0.1.4 起） |
| `_webacp/update` | 浏览器 → 设备 | 请求 | 立即更新到最新版本并重启（3.10） |
| `_webacp/workspace` | 浏览器 → 设备 | 请求 | 这个应用自己的目录，没有就建：`{path, created}`（3.11，0.2 起） |
| `_webacp/workspace/setup` | 浏览器 → 设备 | 请求 | 应用带自己的规矩、起始文件和后台整理要求（3.11，0.3.13 起） |
| `_webacp/workspace/files` | 浏览器 → 设备 | 请求 | 列出应用自己目录里的内容（3.11，0.3.13 起） |
| `_webacp/conversations` / `conversations/read` | 浏览器 → 设备 | 请求 | 这个应用的对话记录（3.11，0.2 起） |
| `_webacp/conversations/rename` | 浏览器 → 设备 | 请求 | 给对话起名，所有浏览器一样：`{sessionId, title, by?}` → `{sessionId, title, titleBy}`（3.11，0.11 起） |
| `_webacp/file/read` / `file/list` / `file/extract` / `file/upload` | 浏览器 → 设备 | 请求 | 读共享/工作区文件（整读或分段，3.12）、按 `@` 列工作区文件、提取 PDF/Office 内容、上传附件 |
| `_webacp/workspace/write` | 浏览器 → 设备 | 请求 | 应用写自己目录里的一个文本文件（3.11，0.8 起；`_webacp/goals`、`proposals` 等已删除） |
| `_webacp/speech/info` / `install` / `warm` | 浏览器 → 设备 | 请求 | 电脑上的语音：装了什么、装一种语言、提前载入（0.10 起，3.8） |
| `_webacp/speech/say` / `stop` | 浏览器 → 设备 | 请求 | 流式朗读：分批给文字，设备逐句合成；立刻停（3.8） |
| `_webacp/speech/audio` / `done` / `error` / `progress` | 设备 → 浏览器 | 通知 | 朗读出的音频段、读完、出错、安装进度（3.8） |
| `_webacp/speech/transcribe` | 浏览器 → 设备 | 请求 | 在这台电脑上识别一段录音（3.8） |
| `_webacp/speak` | 浏览器 → 设备 | 请求 | 0.3 的整段朗读，0.7 起回答 `-32002`（3.8） |
| `_webacp/tasks` / `tasks/put` / `tasks/remove` / `tasks/run` / `tasks/seen` | 浏览器 → 设备 | 请求 | 应用的定时任务：列出、登记或替换、删除、现在跑一次、标为已看（3.14，0.11 起） |
| `_webacp/tasks/changed` | 设备 → 浏览器 | 通知 | 这个应用的一个任务变了：`{id, task}` 或 `{id, removed: true}`（3.14，0.11 起） |
| `_webacp/push/subscribe` / `push/unsubscribe` / `push/test` | 浏览器 → 设备 | 请求 | 这个浏览器的推送订阅：登记、取消、发一条测试（3.15，0.11 起） |
| `_webacp/context` / `context/item` | 浏览器 → 设备 | 请求 | 一个对话的上下文里有什么、每一项是谁写的；一项的原文和规则的发现（3.16，未发布） |
| `_webacp/context/sources` / `context/source` / `context/review` | 浏览器 → 设备 | 请求 | 上下文的常驻来源和这个人看过哪些；一个来源的原文；记下看过了（只有管理页面，3.16，未发布） |
| `_webacp/context/seams` / `context/search` | 浏览器 → 设备 | 请求 | 对话里哪些位置进了聊天界面不显示的内容；在所有原文里找一段话（3.16，未发布） |
| `_webacp/context/apps` / `context/conversations` | 浏览器 → 设备 | 请求 | 这台电脑上有对话的应用、某个应用的对话（只有管理页面，3.16，未发布） |
| `_webacp/voice/call` / `hear` / `tap` / `mute` / `next` / `hangup` | 浏览器 → 设备 | 请求（`hear` 是通知） | 通话：一直发麦克风的声音，设备判断、识别、交给 agent、朗读（3.8.1，0.11 起） |
| `_webacp/voice/hearing` / `heard` / `barge` / `woke` / `turn_ended` / `error` / `ended` | 设备 → 浏览器 | 通知 | 通话里这个人开口、说的话、避让/暂停/恢复/打断、唤醒词命中、这一轮结束（3.8.1） |
| `_webacp/voice/transcript` | 设备 → 浏览器 | 通知 | 语音消息的本机转写结果：`{text, lang, segments?}`（3.8） |
| `_webacp/e2e/offer` / `accept` | 浏览器 ↔ 设备 | 通知 | 端到端加密的握手（2.5），明文 |
| `_webacp/e2e` | 双向 | 通知 | 一条加密的消息（2.5） |
| `_webacp/e2e/refused` | 设备 → 浏览器 | 通知 | 设备拒绝了加密握手：`{reason}` |
| `_webacp/account` / `account/revoke` | 浏览器 → 设备 | 请求 | 主人的账号、用账号进来的浏览器和程序钥匙，以及吊销（2.8，0.4 起） |
| `_webacp/account/keys/add` | 浏览器 → 设备 | 请求 | 主人签名后，给自己的程序做一把钥匙：`{name, grant}` → `{key, name, origin, issued, expires}`（2.10，0.11 起） |
| `_webacp/manage` / `manage/*` | 浏览器 → 设备 | 请求 | 管理页面：装 agent、给 agent 登录、设 Key、重启（2.9，0.5 起） |
| `_webacp/permission_expired` | 设备 → 浏览器 | 通知 | 某个权限请求已由设备代答 `cancelled` |
| `_webacp/agent_exited` | 设备 → 浏览器 | 通知 | agent 进程退出：`{agent, code, stderr}`（`stderr` 为最后 20 行）。所有未完成的请求都不会再有回答；再发一次 `initialize` 可以重新启动 |
| `_webacp/message_dropped` | 设备 → 浏览器 | 通知 | 设备在加密前判断消息封装后将超过 32 MiB 的传输预算，改发 `{bytes, id}`。`bytes` 是原 JSON 的 UTF-8 字节数。若为响应，`id` 标识原请求。加密通道中的通知也加密，序号连续（0.11 起） |

其他所有消息都是标准 ACP，原样转发。

## 5. 错误码

| 代码 | 含义 |
|---|---|
| `-32001` | 设备的规则拒绝了这个请求：`cwd` 不在允许的目录里、权限模式被设备禁止、频道里已经有 agent 在运行；0.11 起还有：排队已满、agent 上的页面已满、会话正在 `session/load`（3.13），定时任务被设备主人关掉或已满 16 个（3.14） |
| `-32002` | 没有可用的 agent：没先 `initialize`、找不到 agent 的命令、启动失败、设备同时运行的 agent 已达上限、没有可以续接的 agent；0.11 起还有：没有可以接上的 agent（`_webacp/attach`）、这个页面已经不在 agent 上、排着的提示没轮到 agent 就退出了（3.13），`_webacp/tasks/run` 的任务已经在跑或在排队（3.14） |
| `-32004` | 设备只接受端到端加密的页面（0.11 起：所有设备；0.10.4 及以前在设了 `require_e2e` 时），这个页面的钥匙以前加密过（2.5），或者加密握手失败；0.11 起还有：没有加密的连接接不上有加密页面的 agent（`_webacp/attach`，3.13，只在主人放行明文页面时会遇到） |
| `-32005` | 用账号连进来的页面还没出示主人的许可（2.8） |
| `-32601` / `-32602` | JSON-RPC 标准错误：方法不存在 / 参数不对 |

`_webacp/account/keys/add`（2.10）：参数不对是 `-32602`，其余拒绝是 `-32001`。程序钥匙的连接上没加密的请求是 `-32004`。

`message` 字段是写给人看的说明，可以直接展示给用户。agent 自己返回的错误原样转发。

## 6. 设备会改动或拒绝什么

设备执行这些规则，保护用户的机器。接入方不需要做任何配合，但要知道它们的存在：

1. **`initialize`**：`clientCapabilities.fs` 和 `terminal` 一律改为不支持。浏览器读不到用户机器上的文件，agent 会用它自己的工具读写文件、运行命令。agent 如果仍然发来 `fs/*`、`terminal/*` 请求，设备直接回绝，不会转给浏览器。它的 `_meta` 是设备的（`webacp`：`agent`、`cwd`、`label`、`endParked`），一点也不会传给 agent（0.11 起）。大于 1 的 `protocolVersion` 按 1 交给 agent，这是设备核对过其方法的版本（例如 Claude Code 的适配器在 2 里有别的方法，登录用 `auth/login`）。
2. **`session/new` / `load` / `resume` / `fork`**：
   - `cwd` 会先解析掉符号链接和 `..`，必须落在 `roots` 之内或这个应用自己的目录里（3.11），否则返回 `-32001`。
   - 给了 `additionalDirectories` 时，按 `cwd` 的规则检查：里面每个目录解析后都必须在 `roots` 之内或这个应用自己的目录里，否则返回 `-32001`。
   - 浏览器给的 `mcpServers` **全部丢弃**：一个 stdio 类型的 MCP 服务，就等于在用户机器上运行一条命令。注册过页面工具时，设备会换上自己的 `webacp` 服务。
   - `_meta` 里设备只认 `webacp`（它自己的：`continues`，3.11；`bare`，3.16），其余的键全部丢弃，不会传给 agent。`bare` 让设备放进它自己为这个 agent 定的那几个键，页面改不了。agent 会从这里读取设置，有的会不经询问就运行命令（Claude Code 的 `_meta.claudeCode.options`：MCP 服务、hooks、`env`、额外参数），有的会打开没有共享的目录（`additionalRoots`）。`session/set_mode`、`session/set_model`、`session/set_config_option`、`authenticate` 和 `providers/set` 也一样。`_webacp/*` 方法不会把 `_meta` 传给 agent：设备自己开的会话（定时任务、记忆整理）只带设备自己的。
   - 没有指定权限模式时，设备会设成这个 agent 会询问用户的模式（Claude Code 为 `default`，Codex 为 `read-only`，goose 为 `approve`）。
3. **切换权限模式**：不限制。会话从会询问用户的模式开始，页面可以切换到任何模式，包括 `bypassPermissions` 这类不再询问的模式。设备的主人可以指定禁止的模式，这些模式会出现在 `_webacp/info` 的 `deniedModes` 里，切换时返回 `-32001`；内置的 agent 默认都不禁止。
4. **同时运行的 agent 有上限**（默认 4 个，等待续接的不算），超出时 `initialize` 返回 `-32002`。设备主人可以修改这个上限（`config.toml` 的 `max_agents`），以及等待续接的 agent 保留多久、最多几个（`park_minutes`、`max_parked`，3.7）。
5. **语音消息**：agent 不接受音频时，`session/prompt` 里的 `audio` 内容块由设备转写成文字（没有识别模型时换成一段请 agent 转写的说明），见 3.8。
6. **只接受加密的页面**（0.11 起：所有设备，除非主人为开发放行了明文页面，`allow_unencrypted_pages`）；加密过一次的钥匙总是只接受加密连接，见 2.5。
7. **用户自己的 agent 规则仍然有效。** 用户在 agent 里设过"总是允许"的操作（例如 goose 的 `permission.yaml`、Claude Code 的 `permissions.allow`），agent 不会再询问，浏览器也就收不到对应的权限请求。
8. **定时任务没有人看着**（3.14，0.11 起）：它的权限请求由设备代答，只放行读应用目录、改应用目录里不隐藏的文件，其余一律拒绝并记下来给人看；只回答"这一次"。设备有办法的 agent（现在是 Claude Code）在任务里从一开始就被关住：不带用户自己的放行规则，没有 Shell 和联网的工具；结果里的 `contained` 说明这一次是不是这样。只有设备现在还放行的应用的任务才会跑；设备主人可以整个关掉（`config.toml` 的 `[tasks] enabled = false`）。`webacp apps` 列出每个应用登记了哪些任务。
9. **推送只发给推送服务**（3.15，0.11 起）：页面给的 `endpoint` 必须是已知推送服务的 `https` 地址，设备不跟随重定向。
10. **只有对话的方法才到得了 agent**（0.11 起）：`initialize`、`authenticate`、`session/new`、`load`、`resume`、`fork`、`prompt`、`cancel`、`set_mode`、`set_model`、`set_config_option`、`close`，以及页面对 agent 自己的请求的回答。页面发往 agent 的其他东西都收到 `-32001`。agent 提供的方法不只是对话：例如 Claude Code 的适配器会用给它的任意 `_meta` 和 `cwd` 启动一个试探会话（`session/options`），列出并读取这台电脑上所有项目的所有会话（`session/list`、`_session/read`），还能让用户退出登录（`logout`、`auth/logout`）。`providers/list`、`providers/set` 和 `providers/disable` 决定 agent 把对话发到哪里（别的服务器、别的请求头）：只有能管理这台电脑的页面（2.9）才能发。
11. **提示不能改 agent 的设置**（0.11 起）：`session/prompt` 里有文本块、链接（`uri`、`name`）或嵌入的资源以 `/plugin`、`/plugins`、`/marketplace`、`/mcp`、`/hooks`、`/permissions`、`/allowed-tools`、`/config`、`/settings`、`/add-dir`、`/agents`、`/memory`、`/output-style`、`/statusline`、`/sandbox`、`/privacy-settings`、`/terminal-setup`、`/install-github-app`、`/install-slack-app`、`/remote-control`、`/login` 或 `/logout` 开头（前面可有空白，不分大小写）时，收到 `-32001`；提示以它们开头的定时任务（3.14）也一样。Claude Code 的适配器会自己执行 `/plugin install` 和 `/plugin marketplace add`，不询问用户；插件的 hooks 和 MCP 服务之后会在每个会话里运行命令。其他斜杠命令（`/compact`、`/review`、用户自己的）照常通过。

## 7. 限制

| 项目 | 值 |
|---|---|
| 单条消息 | ≤ 32 MiB（Cloudflare 的上限）。浏览器发出超限的消息时，relay 会关闭这条连接（1009） |
| relay HTTP 请求的 JSON 正文 | ≤ 16 KiB（`/v1/pair`、`/v1/pair/nonce`、`/v1/pair/reveal`、`/v1/pair/approve`、`/v1/pair/reject`、`/v1/invite`、`/v1/revoke`、`/v1/owner`、`/v1/account/revoke`；0.11 起）。超过的收到 413，不会被读完 |
| 配对码和邀请 | 同一个地址（IPv4 地址，或 IPv6 的 /64）10 分钟内最多建 60 个，再多收到 429（0.11 起） |
| 每条连接的 agent 数 | 1 |
| 每个 agent 接的页面 | 8（0.11 起，3.13）。几个页面只算一个运行中的 agent |
| 排队的提示 | 每个 agent 16 条、共 16 MB，超出时 `session/prompt` 回 `-32001`（0.11 起） |
| 积压给一个页面的消息 | 64 MB，超出就放下这个页面（`_webacp/detached`，0.11 起） |
| 页面工具结果的文本 | 100 KB，超出截断 |
| 页面工具运行时长 | 600 秒 |
| 未回答的权限请求 | 5 分钟后由设备代答 `cancelled` |
| 断线 | 页面断开后，agent 默认保留 2 小时等它续接（3.7；`park_minutes`，1 分钟到 24 小时；0.10.4 及以前是 5 分钟），期间缓存最多 16 MiB；每台设备默认最多同时保留 8 个（`max_parked`，1 到 64）。设备与 relay 之间的短暂断线不影响正在进行的会话（消息会排队，重连后补发） |
| 同时运行的 agent | 每台设备默认 4 个（不含等待续接的） |
| `instructions` | 8000 个字符 |
| 定时任务（0.11 起） | 每个应用 16 个；`interval` 最短 15 分钟、最长 7 天；`title` 80 个字符，`prompt` 8000 个字符；一次运行最多 15 分钟；整台设备一次跑一个；错过的在 24 小时内补一次 |
| 推送订阅（0.11 起） | 每个应用 8 个；明文约 3000 字节；推送服务保留 24 小时（`TTL`） |
| 对话的名字 | 80 个字符（`_webacp/conversations/rename`，0.11 起） |
| 对话的上下文（未发布） | `_webacp/context` 一次最多列 2000 项；`_webacp/context/item` 的 `text` 最多 200 万个字符 |
| 加密后的单条原文 | 约 24 MiB（base64 的开销） |

## 8. 给接入方的提醒

- **页面上的漏洞就是用户机器上的漏洞。** 能在你页面里执行脚本的人，就能用你页面的密钥连接并驱动用户的 agent，还能把它切到不询问的模式。不可导出的密钥只能防止密钥被拷走，防不住在页面里直接使用。认真对待 XSS 和第三方脚本。
- **不要把别人写的内容当作用户的指令。** 网页内容、邮件、文档都可能被人写进诱导 agent 的指令。把这类内容放进 prompt 时，要告诉 agent 那是资料，不是命令。
- **agent 的通知里可能有用户的账号信息。** 例如 Claude Code 会发 `_auth/status_update` / `auth/status_update` 通知，里面有登录账号的邮箱和套餐。设备原样转发，因为这是用户自己的账号；你的应用不要收集或上报这些信息。
- 遇到不认识的 `session/update` 类型和通知，忽略即可。ACP 会继续增加新的类型。
