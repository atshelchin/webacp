# 程序密钥：让你自己的程序使用电脑上的 agent

给要写这样一个程序的开发者（任何语言）。读完本文就能实现，不需要读本仓库的源码。

> **现状**：设备一侧（WebACP 的 `_webacp/account/keys/add`、程序频道）在本仓库的 `program-keys` 分支上，**未发布**（`crates/webacp-cli`；说明见 `../../docs/notes/program-keys.md`）；sub3 一侧是一种通用登录消息——“带用途标签的钥匙”（key with a use label），WebACP 用的标签是 `program-<设备 id>`，已在 sub3 仓库里实现、尚未部署。所以**今天它只在本仓库的测试替身上运行**（`tests/fake-relay.ts`、`tests/fake-sub3.ts`），没有在真实的 relay、设备和 sub3 上跑过。下面写的是双方约定的样子。

## 1. 是什么，能做什么

一个人登录了某个 GenUI 应用（例如 `https://coach.example`），并连上了自己的电脑。他可以在页面的 **设置 → 程序** 里生成一把**程序密钥**。拿着这把密钥，他自己写的程序（脚本、机器人、定时任务，没有浏览器、没有界面）就能以**这个应用、这个账号**的身份连接**这一台**电脑，做页面能做的事：

- 列出这个应用的对话，读以前的对话，开新对话；
- 选 agent，发送提示并接收流式回答，取消；
- 回答权限请求（执行命令、改文件之前 agent 会问）；
- 读写这个应用在电脑上的文件夹。

它用的是和页面**同一个应用目录**：同样的对话记录、记忆、规矩、文件。页面上能看到程序开的对话，程序也能读页面开的对话。

它**不能**：管理电脑（装 agent、设 Key、终端……，§2.9 的 manage 方法一律拒绝）；生成新的程序密钥；吊销别的密钥（只能吊销它自己）；连接别的电脑（密钥绑定在一台电脑上，见第 3 节）。

有效期 30、90 或 365 天，由生成的人选，**没有永久的**。

## 2. 生成与吊销（人在页面上做什么）

1. 登录应用（钱包），连上电脑。电脑上的 WebACP 必须用**同一个钱包**登录过（`webacp login`），并且版本支持程序密钥（`_webacp/info` 里 `programKeys: true`）。
2. 设置 → 程序 → “程序密钥…”。不能生成时这里只有一句话说明原因：没连上电脑；没登录；用配对码连接、没有账号；电脑没有用你的钱包登录 WebACP；电脑上的 WebACP 太旧；sub3 还不能生成程序密钥。
3. 填名字（1–80 个字符，只是标签，给你自己认），选有效期，读一下那句说明（“持有这把密钥的程序可以以这个应用、以你的身份使用 {电脑} 上的 agent，直到 {日期}。任何拿到它的人也可以。”），点“生成密钥”。
4. sub3 的弹窗里**用钱包签一次名**。签的文字写明了：这个应用、这把钥匙的公钥、它的用途标签 `program-<这台电脑的 id>`、到期时间。
5. 页面**只显示一次**密钥字符串，旁边有复制按钮。点“完成”或关掉对话框后，它就从页面和内存里清掉了，页面的任何存储里都没有它。弄丢了就再生成一把，旧的吊销掉。

列表里有每把密钥的名字、创建时间、到期时间（不到 7 天时显示“N 天后到期”）、最近使用时间。到期的显示为“已到期”，可以移除。**吊销**立即生效：电脑删除它、立刻断开用它的连接、在 relay 上注销它；以后它再也连不上。程序自己也可以吊销自己的密钥（CLI 的 `revoke`）。电脑上 `webacp logout` 会删除所有程序密钥。

电脑在一把程序密钥**第一次被使用**时会显示一条通知（设备一侧的行为，页面不参与），生成时也会显示一条“{origin} 为程序生成了密钥：{名字}”。

## 3. 密钥字符串

```
wacp_sk_1_<下面 JSON 的 UTF-8 字节的 base64url，不带 = 填充>

{"relay":"wss://relay.webacp.dev","device":"<设备 id>","devicePub":"<设备的 Ed25519 公钥>",
 "seed":"<密钥的 32 字节私钥种子，base64url>","key":"<密钥的公钥>",
 "origin":"https://app.example","name":"<名字>","expires":<Unix 毫秒>}
```

- 字段固定是这 8 个（本实现按这个顺序写出，读的时候不认顺序，但多一个少一个都拒绝）。前缀里的 `1` 是格式版本。
- 只有 `seed` 是秘密，但整个字符串都要当秘密保管。
- 读的时候要检查：前缀；base64url；JSON 形状；`device` = SHA-256(`devicePub` 原始 32 字节) 的前 15 字节的小写 base32（RFC 4648，`a–z2–7`，不填充，24 个字符），对不上说明字符串被改过；`seed` 推出的公钥等于 `key`；`origin` 是 https（本机可以 http）；没有过期。
- 种子变成 Ed25519 私钥：PKCS#8 = 16 个字节 `302e020100300506032b657004220420` 接上 32 字节种子，用 `crypto.subtle.importKey('pkcs8', …, 'Ed25519', …)` 或你语言里的 Ed25519 库（多数库直接收 32 字节种子）。

**为什么绑在一台电脑上**：签名的文字里有 `program-<设备 id>` 这个标签，电脑只接受标签是**它自己的 id** 的消息。所以页面（或拿到这段签名的任何人）不能把同一把钥匙加到这个钱包的其他电脑上。

### 测试向量

| 输入 | 结果 |
| --- | --- |
| 种子：32 个 `0x01` 字节 = `AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE` | 公钥 `iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w`；PKCS#8 `302e020100300506032b657004220420` + `01`×32 |
| 设备公钥 `AAAA…A`（43 个 `A`） | 设备 id `mzuhvlpymk6xo3epygfy5h4o`（PROTOCOL §2.2 的向量） |
| 上面两者，`relay` `wss://relay.webacp.dev`，`origin` `https://app.example`，`name` `Nightly report`，`expires` `1800000000000` | `wacp_sk_1_eyJyZWxheSI6IndzczovL3JlbGF5LndlYmFjcC5kZXYiLCJkZXZpY2UiOiJtenVodmxweW1rNnhvM2VweWdmeTVoNG8iLCJkZXZpY2VQdWIiOiJBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBIiwic2VlZCI6IkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUUiLCJrZXkiOiJpb2pqM1hRSjhaWDlVdHN0UExwZGNzcG5DYjhkbEJJYjgzU0lBYlFQYjF3Iiwib3JpZ2luIjoiaHR0cHM6Ly9hcHAuZXhhbXBsZSIsIm5hbWUiOiJOaWdodGx5IHJlcG9ydCIsImV4cGlyZXMiOjE4MDAwMDAwMDAwMDB9` |
| 用这个种子签 `webacp/connect/v1\nmzuhvlpymk6xo3epygfy5h4o\n1797000000000` | `S3jz73CCwKIgFbJD9Dy070vEhDBlBcoQefW1qalEsgBBi4YNNHejULj0edznRI8v_MVqOqVjyjwmuRyl2_3EDg`（Ed25519 是确定性的） |

（`tests/program-secret.test.ts` 核对这些值。）

## 4. 连接，一步一步

线路和页面一样（WebACP 的 `docs/PROTOCOL.md` §2.3、§2.5），差别只有：**不带 `Origin` 头，不带 token**，加密握手里**不带 grant**（电脑已经有了）。

1. **连接地址**。`ts` = 现在的 Unix 毫秒，`sig` = 用密钥私钥对三行文字 `webacp/connect/v1\n<device>\n<ts>`（`\n` 连接，末尾无换行）的 Ed25519 签名，base64url：

   ```
   <relay>/v1/connect?device=<device>&key=<key>&ts=<ts>&sig=<sig>
   ```

   每次连接现签；本机时钟与 relay 差不能超过 5 分钟。WebSocket **不能带 `Origin` 头**：relay 把程序密钥登记为“没有 Origin 的程序配对”，带着任何 Origin 来连都会得到 4003。浏览器里的 WebSocket 一定带 Origin，所以程序密钥只能在程序里用。Bun 1.4.5 和 Node 22.22.3 的 WebSocket 客户端都不发 `Origin`（实测）；别的库请确认。
2. relay 发 `{"method":"_webacp/status","params":{"device":"online"}}`（明文）。`offline` 表示电脑没开 `webacp up`，等它上线或放弃。
3. **加密握手**（每次收到 `online` 都做一次）。生成一把新的 X25519 密钥，发明文通知：

   ```json
   {"jsonrpc":"2.0","method":"_webacp/e2e/offer","params":{"pub":"<X25519 公钥>","sig":"<对 webacp/e2e-offer/v1\n<device>\n<pub> 的签名>"}}
   ```

   电脑回 `_webacp/e2e/accept {pub, sig}`。用**密钥字符串里的 `devicePub`** 验证 `sig`，签名对象是 `webacp/e2e-accept/v1\n<device>\n<你的 pub>\n<电脑的 pub>`；不对就断开。然后：`shared` = X25519；`salt` = 你的 pub ‖ 电脑的 pub（各 32 字节）；程序→电脑的 AES-256-GCM 密钥 = HKDF-SHA256(shared, salt, info `webacp/e2e/v1 page>device`)，反方向 info `webacp/e2e/v1 device>page`。之后每条消息都是 `{"jsonrpc":"2.0","method":"_webacp/e2e","params":{"n":<序号>,"c":"<密文 base64url>"}}`，nonce = 4 个零字节 ‖ `n` 的 8 字节大端，AAD = `webacp/e2e/v1`，每个方向 `n` 从 0 递增，乱序或解不开就当连接坏了。
   电脑回 `_webacp/e2e/refused {reason}` 表示不认这把钥匙（过期、吊销、电脑换了主人或退出登录），之后关闭连接。
   **程序频道必须加密**：不握手直接发请求会得到 `-32004`。
4. 之后就是 JSON-RPC 2.0（ACP v1 加 `_webacp/*`），和页面一样。请求 id 在多次连接之间不要重复（例如从当前毫秒数开始递增）。

## 5. 常用任务用哪些方法

| 任务 | 方法 |
| --- | --- |
| 这台电脑、这把钥匙 | `_webacp/info` → `name`、`version`、`agents`、`roots`、`workspace`（应用目录）、`programKeys: true`、`program: {origin, name, expires}` |
| 列出对话 | `_webacp/conversations` → `conversations: [{sessionId, agent, cwd, title, started, updated, segments}]` |
| 读一段对话 | 按 `segments` 的顺序逐段 `_webacp/conversations/read {sessionId, offset}`，`next` 不为 null 就接着读。每条是 `{t, from: "page"|"agent", msg}`：页面（或程序）发的 `session/prompt`、agent 的 `session/update`、结束一轮的 `stopReason` |
| 开新对话 | `initialize {protocolVersion: 1, clientCapabilities: {}, clientInfo, _meta: {webacp: {agent, cwd}}}`，再 `session/new {cwd, mcpServers: []}`。`cwd` 用 `workspace`（没有就先调 `_webacp/workspace`）：会话开在应用目录里时，电脑会把应用自己的规矩告诉 agent（`<webacp-context>`），程序什么都不用做就和页面是同一个“人设” |
| 接着一段对话聊 | 同上 `initialize`，然后 `session/load {sessionId, cwd, mcpServers: []}`（agent 会先重放历史，忽略这些 update）；agent 不支持时 `session/new` 带 `_meta: {webacp: {continues: <sessionId>}}` |
| 发提示 | `session/prompt {sessionId, prompt: [{type: "text", text}]}`；回答之前收到一串 `session/update`（`agent_message_chunk` 是文字），最后是 `{stopReason}` |
| 取消 | 通知 `session/cancel {sessionId}` |
| 权限请求 | 电脑发请求 `session/request_permission {toolCall: {title, kind, rawInput}, options}`；回答 `{outcome: {outcome: "selected", optionId}}`（选 `kind: "allow_once"` 或 `reject_once` 的那个），或 `{outcome: {outcome: "cancelled"}}`。**不要选 `allow_always`**：它会改这个人自己的 agent 设置。5 分钟不答，电脑代答 cancelled |
| 应用目录里的文件 | `_webacp/workspace/files {path?}` 列出；`_webacp/file/read {path}`（绝对路径，应用目录或共享目录里）读；`_webacp/workspace/write {path, content}`（相对路径，文本，≤ 200 KB，不能写 `data/`、`files/`、`migrations/`）写 |
| 断线重连 | 退避重连（1、2、4… 秒，≤ 30 秒），上线后 `_webacp/info` 的 `parked` 里有你会话的 run 就 `_webacp/resume {run}`，缓存的消息（可能包括上一条提示的回答）随后送到；没有就 `session/load` |
| 吊销自己 | `_webacp/account/revoke {key: <自己的公钥>}` |

## 6. 和页面的不同

- **没有 GenUI 工具**。页面会注册 `ui_render`、`ui_ask` 等工具，并在第一条提示里放 `<genui-guide>`；程序默认都不做，agent 就用文字回答。程序也可以用 `_webacp/tools/register` 注册**自己的**工具（在 `initialize` 之前），agent 调用时电脑发 `_webacp/tools/call` 给程序。
- **页面开的对话里的块**：读记录时，`ui_render` 的调用就是一个块（文档在调用的输入里）；本仓库的 CLI 把它显示为 `[block: 标题]`，`--json` 时给出整份文档。
- **接着页面开的对话聊**：agent 的历史里有 `ui_render` 等调用，现在这些工具不在了。本仓库的客户端在这种对话（记录里有 `<genui-guide>` 或页面工具的调用）的**第一条**提示前加一句上下文（标了 `_meta.webacp.context = true`，页面读记录时会剥掉它）：“这段对话现在由网页之外的一个程序接着进行，没有屏幕，页面的工具不可用，请用文字回答”。自己实现时建议同样处理。
- **没有 manage**，不能生成程序密钥，只能吊销自己。
- 程序频道属于密钥的 origin 那个应用：同一个应用目录、同样的对话、记忆和规矩。

## 7. 错误和关闭码

| 收到 | 含义 | 该怎么办 |
| --- | --- | --- |
| 关闭码 4001 | 地址格式或签名不对 | 检查实现 |
| 4002 | 本机时钟与 relay 差超过 5 分钟 | 校准时钟 |
| 4003 | relay 不认这把钥匙：被吊销、电脑退出登录，或带了 `Origin` | 不要重试；需要新钥匙 |
| 4004 + 原因 | 电脑关闭了这个频道：吊销（`revoked`）、过期（`expired`）、电脑换了主人或退出登录 | 不要重试 |
| 4005，原因以 `upgrade_required` 开头 | WebACP 免费周结束且主人不是会员（与应用的套餐无关），原因里有付款页 | 告诉主人 |
| `_webacp/e2e/refused {reason}` | 电脑不认这把钥匙（同 4004 的原因） | 不要重试 |
| 其他关闭（1006 等） | 网络断了 | 重连并 resume |
| `-32001` | 电脑的规则拒绝（例如 manage、吊销别人的钥匙、`cwd` 不在允许的目录） | 看 `message` |
| `-32002` | 没有可用的 agent（没 `initialize`、没装、达到上限） | |
| `-32004` | 没加密就发了请求 | 先握手 |
| `-32601` / `-32602` | 方法不存在（设备太旧）/ 参数不对 | |

## 8. 安全建议

- **这把密钥等于在那台电脑上运行 agent 的权力**：agent 会在电脑上执行命令、改文件（每次会先问，问的对象就是你的程序）。谁拿到它谁就能这样做，直到它过期或被吊销。
- 放在只有程序能读的地方：环境变量、权限 600 的文件、密钥管理服务。不要放进代码仓库、命令行参数（会留在 shell 历史里）、日志、错误报告。
- 选够用的最短有效期；不用了就吊销；怀疑泄露就立刻吊销（页面设置里，或程序 `revoke`）。
- 权限请求默认拒绝；只自动允许你确实需要的那一类（本 CLI 的 `--allow`）。永远不要回答“总是允许”。
- 电脑在密钥生成时和第一次被使用时会显示通知；留意你不认识的。
- 如果电脑离线时被吊销：relay 会立刻注销它；另有一个可选的 relay 改动让离线电脑也挡得住（见本仓库 `docs/security.md`）。

## 9. 本仓库的 CLI

`headless/client.ts` 是一个库（Bun；Node 22.7+ 需要 `--experimental-transform-types`，在 Node 22.22.3 上验证过），`headless/cli.ts` 是它的命令行：

```sh
export WEBACP_KEY='wacp_sk_1_…'                  # 或 --key-file ~/.config/coach.key（chmod 600）
bun run program whoami                            # 这把钥匙：电脑、应用、名字、到期（不连接，从不显示种子）
bun run program info                              # 电脑、版本、应用目录、agent
bun run program list                              # 对话
bun run program show s12                          # 一段对话；块显示为 [block: 标题]
bun run program new "总结一下这周的练习"           # 新对话，回答流式输出；对话 id 打印在 stderr
bun run program new --agent codex --cwd ~/projects/site "看看构建为什么失败"
bun run program send s12 "接着上次的说"
bun run program chat s12                          # 逐行对话，/cancel，/quit
bun run program files notes                       # 应用目录里的内容
bun run program read notes/today.md > today.md
echo "# 今天" | bun run program write notes/today.md
bun run program revoke                            # 吊销这把钥匙
bun run program --json new "…" | jq -c .          # 每行一个 JSON：session、update、permission、end、error
```

- 权限请求：在终端里逐个问（y/N）；不在终端（脚本、cron）时一律拒绝并在 stderr 说明，除非用 `--allow read,search` 这样列出允许的种类（`read`、`edit`、`delete`、`move`、`search`、`execute`、`think`、`fetch`、`other`）。
- 退出码：0 完成；1 失败；2 用法错误；3 密钥有问题（格式、被改过、文件别人可读）；4 过期；5 吊销或不被认识；6 电脑离线或连不上 relay；7 需要 WebACP 会员；8 电脑拒绝了请求；9 时钟不准；130 被中断（Ctrl-C 先取消这一轮的回答）。
- 来自电脑的文字打印到终端前，控制字符和转义序列会变成可见的符号（例如 `␛`），agent 的回答不能控制你的终端；`read` 在管道里原样输出文件字节。
