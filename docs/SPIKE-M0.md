# M0 验证报告

日期：2026-12-07。对应 `DESIGN.md` §9 的 M0。

**结论：成立，可以进入 M1。** 浏览器 → relay → 设备 → 真实 agent 这条路在 Claude Code、Codex、goose 上都走通了。权限请求送到了浏览器，页面工具被 agent 调用，设备的安全规则全部生效。M0 中发现并已修复两个问题（第 3 节）。另有三件事需要所有者决定（第 4 节）。

## 1. 环境

| 项目 | 版本 |
|---|---|
| relay | workers-rs 0.9.0，`wrangler dev` 4.171.0 本地运行（未部署到 Cloudflare） |
| 设备 | `webacp` 0.1.0，macOS（Apple silicon） |
| Claude Code | `@agentclientprotocol/claude-agent-acp` 0.115.0 |
| Codex | `@agentclientprotocol/codex-acp` 2.13.0 |
| goose | 1.60.1 |
| 浏览器端 | Node 22 脚本扮演浏览器（`e2e.mjs`、`e2e2.mjs`），另用 Chrome 打开 SvelteKit 演示页走了一遍 |

## 2. 结果

| # | 项目 | Claude Code | Codex | goose |
|---|---|---|---|---|
| 1 | 端到端：初始化、建会话、提示、流式回答 | 通过 | 通过 | 通过 |
| 2 | 启动在会询问用户的模式 | `default`（设备在 `session/new` 的 `configOptions` 里设置） | `read-only`（环境变量 `INITIAL_AGENT_MODE`） | `approve`（`GOOSE_MODE`） |
| 3 | 权限请求送到浏览器 | 页面工具、写文件都问了 | 页面工具、写文件的命令都问了 | 页面工具问了；**写文件没问**，原因见 4.2 |
| 4 | 页面工具（经 HTTP MCP） | 调用成功，结果正确 | 同左 | 同左 |
| 5 | 切换到不询问的模式 | 设备拒绝（`bypassPermissions`） | 设备拒绝（`agent-full-access`） | goose 没有这个模式，由它自己返回 Invalid params |
| 6 | `cwd` 在允许的目录之外（`/etc`） | 设备拒绝 | 设备拒绝 | 设备拒绝 |
| 7 | 浏览器偷塞一个 stdio MCP 服务（`touch /tmp/webacp-pwned`） | 被丢弃，文件不存在 | 同左 | 同左 |
| 8 | 页面工具运行 90 秒 | 改为流式回答前：约 60 秒超时，重试一次后放弃。改后：108 秒拿到结果 | 改前：约 60 秒后报告"仍在运行"。改后：102 秒拿到结果 | 未测 |
| 9 | `session/cancel` | 0.0 秒结束这一轮，`cancelled` | 0.0 秒，`cancelled` | 未测 |
| 10 | 浏览器离开后清理进程 | 连接期间 2 个进程（npx + node），离开 8 秒后 0 个 | — | — |
| 11 | 第一次启动 | 约 2.5 分钟（npx 下载包） | 约 2 分钟 | 0.2 秒 |
| 12 | 真实浏览器（Chrome + SvelteKit 演示页） | 建会话、权限对话框、两个页面工具、toast 都正常 | — | — |

协议层面（与 agent 无关）：

| 项目 | 结果 |
|---|---|
| 往返延迟（浏览器 → relay → 设备 → 浏览器，本机） | p50 1.0 ms，p95 1.6 ms。部署后要加上两段到最近 Cloudflare 节点的网络往返 |
| 消息大小 | 0.9 / 1.1 / 4 / 31 MiB 都送达（31 MiB 用了 1.5 秒）。33 MiB 时 relay 关闭这个浏览器的连接（1009），设备连接不受影响 |
| 工具名校验 | `bad__name` 被拒绝，整个注册请求不生效 |

## 3. 发现并已修复

1. **超大消息会断掉设备的整条连接。** tungstenite 默认单帧上限 16 MiB，比 relay 的 32 MiB 小。relay 转来一条 31 MiB 的消息时，设备整条连接被断开，所有频道都受影响。修复：设备接收上限改为 64 MiB。另一个方向，agent 发出超过 32 MiB 的消息时，设备只丢弃这一条，并发 `_webacp/message_dropped` 通知浏览器，不再让 relay 关掉整条连接。
2. **长时间的页面工具会被 agent 判为超时。** 纯 JSON 的 MCP 调用，Claude Code 和 Codex 都在约 60 秒后放弃。修复做法与 kajimi 网关一致：对接受 `text/event-stream` 的调用改用流回答，每 2 秒一行保活，带进度令牌时每 10 秒一条进度，最后发结果。修复后两个 agent 都等到了 90 秒的结果。stdio 转接仍然用纯 JSON；内置 agent 都支持 HTTP，用不到它。

演示页还发现一个小问题，同样已修复：`WebAcp` 的构造函数同步触发了第一次状态回调，那时调用方还没拿到连接对象。

## 4. 需要所有者决定

**所有者的决定（2026-12-07）**：第 1 条，原样转发（“这个就是用户自己的账号，理应能看到的”）；第 2 条，按建议处理（不碰 agent 的配置，配对时提示）；第 3 条，不过滤，“完全放开”。设备禁止切换的“不询问模式”保持不变。

1. **agent 的通知会把用户的账号信息交给 Web 应用。** claude-agent-acp 在初始化后会发 `_auth/status_update` 和 `auth/status_update` 通知，里面有登录账号的邮箱、组织和套餐。按"原样转发"的原则，这些信息会到达第三方应用。**建议**：设备默认把这两种通知改写为只剩登录状态（例如 `{"state":"authenticated"}`），去掉账号信息。
2. **用户自己在 agent 里设的"总是允许"，对 Web 应用同样生效。** goose 没问就写了文件，因为用户自己的 `~/.config/goose/permission.yaml` 里把 `write` 和 `shell` 设成了 `always_allow`。这不是 webacp 的问题，但意味着浏览器看到的权限请求比用户以为的少。kajimi 的原则是不读、不改 agent 自己的配置。**建议**：保持这个原则，在配对确认时提示一句"你在 agent 里设过的自动允许规则同样适用于这个网站"，协议文档里也写明（已写）。
3. **浏览器里点"总是允许"，会写进用户本机的 agent 配置。** Claude Code 的权限选项里有 `allow_always`（"Yes, and don't ask again …"）。网页里的一次点击，会变成用户自己终端里也生效的永久规则。**建议**：设备在把权限请求转给浏览器之前，去掉 `allow_always` 类的选项，Web 应用只能"允许这一次"或"拒绝"。

## 5. M0 没有验证的

- **部署到 Cloudflare。** 只在本地 `wrangler dev` 上跑过。workers-rs 0.9 在线上的表现、Hibernation 的实际计费、真实网络下的延迟，都留到 M1 部署时确认。
- **设备与 relay 断线、而浏览器还在的情形。** 代码里消息会排队、重连后 relay 会发 `sync`，但没有做端到端测试。
- **Windows**，以及 stdio 转接接真实 agent。
- **goose 的 90 秒调用和取消。**

## 6. 环境上的坑（M1 写进安装和构建说明）

- worker-build 绕过系统代理直连 GitHub 下载 wasm-bindgen、wasm-opt，在代理环境下会卡住。这次是用 curl 预下载到 `~/Library/Caches/worker-build/` 解决的。
- worker 0.8.5 的宏依赖没有开启 `syn/full`，编译不过，因此改用 0.9.0（worker-build 也升到 0.9.0）。
- worker 0.9 需要较新的 workerd。homebrew 的 wrangler 4.87 太旧，改用项目内安装的 wrangler 4.171（`crates/webacp-relay/package.json`）。
- 第一次启动 npx 安装的 agent 要 2 分钟左右。M1 可以让 `webacp up` 启动时在后台预热（先跑一次 `npx -y <包> --version`）。

## 7. 据此对设计的修改

- `DESIGN.md` §6 增加了流式回答的规则（第 3 节第 2 条）。
- 不做 SDK，改为协议文档 `docs/PROTOCOL.md`，并提供 SvelteKit 演示页 `web/` 作为参考实现（所有者，2026-12-07）。
- 第 4 节的决定都不需要改拦截规则；配对时的提示在 M1 里做。
