# 定时任务和设备推送（基于 0.10.4）

> **已合并（2026-12-15）**：这份改动已经在本仓库 `main` 的 `crates/` 里，未发布。下文里说“在某某分支上”的地方，那个分支已经并入 `main`。合并后与其他改动相遇处的变化（包括协议章节的重新编号：多终端 §3.13、定时任务 §3.14、推送 §3.15）见 `merged.md`。

> **在 `tasks-push` 分支上**：这份改动已经应用在本分支的 `crates/webacp-cli`、`docs/` 和 `tests/e2e/` 里（一次提交，内容就是原来的 `tasks-push-on-0.10.4.patch`，SHA-256 `a62d07a6aa95b916fd830668cc8dc8511ceea29b5b005549c3788d90b75ac2b9`），补丁文件本身在这个分支上已经删掉。下面的说明原样保留，供审这个分支时看；文中说“补丁”的地方，指的就是这个分支相对 `main` 的设备改动。

给 WebACP 的作者看。这份补丁给设备加了两样东西：应用登记的定时任务（到点由设备自己起一个 agent 去做，不管页面开没开），和设备直接发出的 Web Push（任务做完告诉没开页面的浏览器）。协议正文在补丁里的 `docs/PROTOCOL.md` §3.13、§3.14（和多终端合并以后是 §3.14、§3.15：§3.13 留给了多终端），设计和取舍在 `docs/DESIGN.md` §19。这里只写怎么用这份补丁、它动了什么、查过什么、没查什么、哪些要你定。

## 0. 文件和基准

| 文件 | SHA-256 | 改动 |
|---|---|---|
| `tasks-push-on-0.10.4.patch` | `a62d07a6aa95b916fd830668cc8dc8511ceea29b5b005549c3788d90b75ac2b9` | 20 个文件（3 个新增），+6952 / −86，补丁文件 7732 行 |

- 这是第二版。第一版（SHA-256 `e07ff9aa50993115eb616aa42a35aac939526cf94b1836176032351adb790ef0`，19 个文件，+6663 / −70）没有 1.5 节说的"关住"；第 8 节的真机运行用的是第一版。两版之间多改的文件是 `agents.rs`，其余是在第一版改过的文件上接着改。

- 基准是 `fa06a11`（标签 `v0.10.4`）。
- 新增的文件：`crates/webacp-cli/src/workspace/tasks.rs`、`crates/webacp-cli/src/push.rs`、`tests/e2e/tasks.mjs`（前两个现在在 `crates/webacp-cli/src/workspace/tasks/`、`crates/webacp-cli/src/pages/push/`）。
- **relay 没有改动**，`crates/webacp-relay` 和 `crates/webacp-proto` 一行没动。
- 版本号没改，没写更新日志，文档里标的是"未发布"。根目录的 `README.md` 没改（它列设置项的那一句里没有 `[tasks]`、`[push]`）。
- 多了两个依赖，`Cargo.lock` 相应多了 118 行：
  - `p256`（`ecdh`、`ecdsa`）：Web Push 的加密和 VAPID 签名在 P-256 上，`k256` 用不了。
  - `chrono`（只开 `clock`）：只用来问"某一时刻本机相对 UTC 的偏移"。它本来就在 `Cargo.lock` 里（relay 的依赖带进来的），这次多出来的是 `iana-time-zone` 和它在各平台上的几个小依赖。没用 `time` 的 `local-offset`，因为它在多线程的 Linux 程序里拿不到本地偏移。
- 和这个目录里另外几份补丁（`terminals-on-0.9.0.patch`、`voice-call-on-0.10.3.patch`、`program-keys-*.patch`）**没有试过叠加**。它们也改 `channel.rs`、`PROTOCOL.md`、`DESIGN.md`；多终端那份还用了 `features` 这个字段名和 §3.13 这个节号，叠加时要手工合。

```sh
git switch -c tasks-push fa06a11
git apply --check /path/to/tasks-push-on-0.10.4.patch && git apply /path/to/tasks-push-on-0.10.4.patch
cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked
```

跑测试时请把 `WEBACP_HOME` 设到一个临时目录（0.9.0 起就有的情况：`agents::builtin` 在没有 `DEEPSEEK_API_KEY` 时会往 WebACP 的家目录写一个文件）。

扔掉：还没提交时 `git apply -R` 这份补丁（在一份全新导出上试过 `--check`），或者直接删掉那个分支。补丁不改任何已有设置项和已有文件的格式：`config.toml` 里 `[tasks]`、`[push]` 没写时不会出现；设备新写的文件只有家目录里的 `push.json` 和各应用目录里的 `.webacp/tasks.json`，删掉即可。对话索引 `index.json` 里任务的那几项多一个 `task` 字段，旧版本会忽略它。

## 1. 加了什么，页面为什么需要

### 1.1 定时任务（`_webacp/tasks`、`tasks/put`、`tasks/remove`、`tasks/run`、`tasks/seen`，通知 `_webacp/tasks/changed`）

- 应用登记"什么时候、让 agent 做什么"：每天某个钟点（可选星期几）、每隔 N 分钟、某个时刻一次。
- 设备到点在这个应用自己的目录里起一个 agent，会话和页面在那里开的一样（同一段 `<webacp-context>`，含应用的 `rules`），前面多一段设备的说明（`<webacp-task>`）。
- 没有人可以点"允许"，所以权限请求由设备代答：读应用目录、改应用目录里不隐藏的文件放行，其余拒绝并记下一行人话。
- 结果三种：`done`、`needs_you`（有请求被拒绝）、`failed`。
- 这次运行记成应用的一段对话，列表项多 `task`，标题是任务的标题。
- **页面为什么需要**：页面关了就没有连接。"每天早上把今天要复习的卡片准备好"这种事，页面自己做不了，relay 不该知道内容，只有常驻的设备能做。记忆整理已经是"设备自己起 agent、自己答权限"，任务沿用了它的 `Driver`。

### 1.2 设备发出的推送（`_webacp/push/subscribe`、`push/unsubscribe`、`push/test`）

- 页面用浏览器自己生成的 VAPID 密钥订阅推送，把订阅和密钥经连接交给设备；设备加密（RFC 8291）、签名（RFC 8292）、直接 POST 给推送服务。
- 任务每次结束，发给这个应用的每个订阅，此刻有页面连着的浏览器除外。
- **页面为什么需要**：任务在没人看的时候做完，结果要能到这个人手上。应用没有自己的服务器；让 relay 发的话，relay 就得知道哪台设备的哪个任务完成了，还得保管能给用户发通知的密钥。

### 1.3 `_webacp/info.features`

`["tasks","push"]`；主人关掉任务时没有 `"tasks"`。**页面为什么需要**：判断设备有没有这两样，不用比版本号。0.10.4 没有这个字段。

### 1.4 设置和命令行

- `config.toml`：`[tasks] enabled = false` 整个关掉；`[push] hosts = ["…"]` 增加允许的推送服务主机名。
- `webacp apps` 在每个配对的应用下面列出它登记的任务 id；`webacp status` 显示正在跑任务的目录；有任务在跑的目录不能 `webacp export`（和记忆整理一样）。

### 1.5 没人看着的运行从一开始就被关住（`unattended_meta`，`last.contained`）

第二版加的，起因是第 8 节的发现：真机上一个任务让 Claude Code 运行 `date`，它没有来问就运行了。设备的拒绝规则只在 agent 来问的时候起作用；agent 认为只读的命令、用户自己放行过的命令和工具，它不问。

- **通用的口子**：agent 的定义里多一个可选的值 `unattended_meta`，一个 JSON 对象。任务开会话时把它放进 `session/new` 的 `_meta`；页面开的会话不带；记忆整理也不带（没有动它，理由见 DESIGN §19.8 末尾）。`tasks.rs` 里没有任何 agent 的名字。
- **主人自己加的 agent**：`config.toml` 的 `[[agents]]` 里写 `unattended_meta = { … }`（一张表，原样送出；不是表就不送）。
- **内置的 Claude Code 带的值**：

  ```json
  {"claudeCode": {"options": {
    "settingSources": [],
    "tools": ["Read", "Write", "Edit", "Glob", "Grep"],
    "disallowedTools": ["Bash", "WebFetch", "WebSearch"],
    "strictMcpConfig": true,
    "settings": {"permissions": {"blockReadsOutsideWorkingDirectories": true, "blockWritesOutsideWorkingDirectories": true}}
  }}}
  ```

  比你给的那份多三样，都是为了回答"还有什么不问就做、能出目录或联网"：
  - `tools`（允许清单）：内置工具只剩五个文件工具。子 agent、技能、NotebookEdit 和以后版本新加的工具都不在内，不用逐个去列禁止。
  - `strictMcpConfig`：不接 `~/.claude.json`、项目 `.mcp.json`、插件里的 MCP 服务。
  - 两个 `block…OutsideWorkingDirectories`：文件工具在任何模式下都出不了会话目录。Claude Code 在默认模式下读目录外的文件到底问不问，我没能确定，加上以后不依赖这个答案。
- **其他内置 agent 都没有值**（Codex、goose、OpenCode、CodeBuddy Code、DeepSeek Harness；Grok Build 和 Antigravity 本来就不跑任务）。它们照样能跑，`contained` 是 `false`，不问的事按 agent 自己的规则。
- **`last.contained`**（协议上唯一新增的字段）：会话是带着这个值开成的就是 `true`，否则 `false`；没有这个字段时页面当作 `false`。
- **`<webacp-task>` 的话**跟着换：关住了的说"别的事在这次运行里做不了或会被拒绝"；没关住的说"别的事来问会被拒绝，不问也不许做，这次运行没有人看着"（后一句只是嘱咐）。
- **页面为什么需要**：页面要向人说明一次结果可不可信到什么程度。`refused` 为空、状态 `done`，在关住的 agent 上意味着"它没有别的手段"，在没关住的 agent 上只意味着"它没来问"。

哪些是从代码读出来的、哪些读不出来，见 5.1。

## 2. 设备上改了什么

- **`agents.rs`**：`AgentSpec::unattended_meta` 和 `[[agents]]` 的同名设置项；Claude Code 的值（`claude_unattended`）；把"设置里的 agent 变成设备用的定义"抽成 `custom_spec`。

- **`workspace/tasks.rs`（新）**：任务的校验、存取（`.webacp/tasks.json`）、时间计算（`due`、`wall_time`，纯函数，时区是注入的）、五个方法、调度循环、一次运行、无人值守的权限规则（`permitted`、`inside`、`resolve`）。
- **`push.rs`（新）**：地址白名单、RFC 8291 加密、VAPID、订阅的存取（家目录的 `push.json`，0600）、发送和重试。HTTP 发送是一个可以替换的 trait，测试里换成收集请求的假实现。
- **`workspace/memory.rs`**：`Driver` 从"只给记忆整理用"改成按规则回答（`Rule::Upkeep` / `Rule::Task`）；拆出 `initialize`、`open`、`prompt`、`must_ask`。`open` 多一个参数 `contain`：任务传 `true`，记忆整理传 `false`。记忆整理这条路径的行为没有变（同样的请求、同样的放行规则、同样的选项）。
- **`channel.rs`**：
  - `Pages`：现在连着的页面（按应用、按浏览器公钥），用来发通知、判断"连着"。
  - 八个方法的分发，`push/test` 走后台回答（和 `_webacp/update` 一样）。
  - `_webacp/info` 的 `features`。
- **`run.rs`**：`send_prompt`，`send_from_page` 多一个"设备自己加在前面的一段"的参数，页面路径不变。
- **`workspace/mod.rs`**：`trusted()`，设备现在放行的每一把钥匙（配对，加上没过期、没吊销的账号许可）；`export` 多看一眼有没有任务在跑。
- **`workspace/record.rs`**：`last_agent`（应用里的人最近用的 agent）；对话列表带上 `task`。
- **`home.rs`**：两个设置段；`replace_private_file`（0600，先写旁边再改名）。
- **`update.rs`**：把"用登录 shell 的代理"拆成 `with_shell_proxy`，推送也用它。更新本身不变。
- **`main.rs`、`status.rs`、`pairing.rs`**：启动调度、状态里多一项、`webacp apps` 多一行。
- **`tests/e2e/`**：`tasks.mjs`（新，**没有运行过**，见第 5 节）；`fake-agent.mjs` 多了任务运行时的一段，原有行为不变。

## 3. 和约定不完全一样的地方

实现时按"更安全的那一边"偏了三处，另有几处是约定没写、实现里定下来的。都写进了 PROTOCOL §3.13、§3.14（合并以后是 §3.14、§3.15）。

**偏离约定的（都是往更严的方向）**：

1. **不会询问的 agent 不跑任务。** 约定只说"没装的 agent 记为 `failed`"。实现里，设备没法让它"先问再做"的内置 agent（没有 `ask_mode`、也不靠环境变量定模式的：Grok Build、Antigravity）同样记为 `failed`，自动挑时跳过。有 `ask_mode` 的 agent，发提示前先确认它在那个模式里，设不上也记为 `failed`。原因见 4.1。主人自己在 `config.toml` 里加的 agent 不受限制。
2. **放行的范围比"目录里的文件都能改"窄。** 移动文件（`kind: "move"`）一律拒绝；没写 `kind`、之前的 `tool_call` 里也没说的请求拒绝；请求里带命令或网址的，不管 `kind` 是什么都拒绝；以 `~` 开头的路径拒绝。
3. **只有设备现在还放行的应用的任务才会跑。** 约定说"启动时加载每个应用目录的任务"。实现里只看配对还在、或账号许可还有效的应用；撤销以后任务留在目录里不再跑，正在跑的那一次 10 秒内停掉。

**约定没写、实现里定的**：

- `agent` 没给时，任务对象里没有这个字段。
- `running` 从轮到它开始才是 `true`；排队时是 `false`，这时再 `run` 也得到 `-32002`。
- 主人关掉任务时，`run` 和 `put` 一样返回 `-32001`；`tasks`、`remove`、`seen` 照常。
- 替换定义时 `schedule` 没变，计时接着算；变了或从停用改回启用，从现在算。同一个已过去的 `once` 原样再 `put` 不报错。
- `interval` 从上一次**定时**运行结束算起，手动 `run` 不影响。
- `seen` 不发 `changed` 通知。
- 一条连接发过第一个 `_webacp/*` 请求之后才收通知、才算"连着"。
- `summary` 除了 `#`、`*`、`-` 还去掉行首的 `>` 和行尾的 `*`、`#`；`failed` 时是设备写的英文句子。
- 订阅的 `subject` 不是 `https:` / `mailto:` 开头时不报错，换成 `https://webacp.dev`。

**约定之外新增的字段**（第二版）：`last.contained`，布尔值，见 1.5。任务对象别的地方没有变，推送的内容没有变。

## 4. 安全检查

### 4.1 一次没人看着的运行能做什么

| 情况 | 结果 | 靠什么（函数 / 测试） |
|---|---|---|
| 运行命令、访问网络 | 拒绝，记一行 | `permitted` / `a_run_does_nothing_else` |
| 请求自称读或改文件，但带着 `command` 或 `url` | 拒绝 | 同上 |
| 改目录以外的文件（绝对路径、`..`、`~`） | 拒绝 | `inside` / `a_run_reads_the_folder_and_changes_what_is_not_hidden` |
| 经符号链接改到目录外，或改悬空链接指向的位置 | 拒绝 | `resolve` / `links_do_not_lead_a_run_out_or_into_what_is_hidden` |
| 改 `.webacp/`（给自己加任务、改应用的 `setup`） | 拒绝 | 隐藏路径不能改，链接进去的也算 / 同上两个测试 |
| 补丁式的改名，新名字在目录外或 `.webacp/` 里（位置只出现在差异内容里） | 拒绝 | `content[].path` 和 `rawInput` 里以 `path` 结尾的字段都查 / `a_run_does_nothing_else` |
| 没写 `kind` 的请求 | 用之前 `tool_call` 说过的补；补不上就拒绝 | `Driver::asked` / 同上，以及整条运行的测试 |
| 只给"总是允许"一个选项 | 按拒绝处理；设备从不回答"总是" | `Driver::answer` / 整条运行的测试里核对了每个回答 |
| agent 发 `fs/*`、`terminal/*` | 回绝（原有的 `AgentRun::observe`） | 整条运行的测试 |
| agent 压根不问（Claude Code 没收到模式时从 `auto` 开始） | 发提示前确认模式，设不上就不跑；设备不知道怎么让它问的 agent 不跑 | `Driver::must_ask`、`tasks::asks` / `a_run_fails_plainly_and_a_removed_task_stops` |
| agent 手改 `tasks.json`，写进 1 分钟的间隔、几十个任务 | 读的时候按页面请求同样的规则再查，不合规的丢掉 | `check`、`read` / `tasks_are_kept_whole_and_a_bad_file_holds_none` |
| `tasks.json` 或 `.webacp` 被换成指向别处的链接 | 不读、不写 | `the_tasks_file_is_never_read_or_written_through_a_link` |
| 应用被撤销以后任务继续跑 | 不跑；正在跑的停掉 | `trusted`、`attempt` / `what_is_due_waits_in_order_once_and_only_for_apps_let_in`、`a_run_fails_plainly…` |
| A 应用的页面看、改、跑 B 应用的任务 | 做不到 | 按应用目录名分 / `a_page_sees_and_changes_only_its_own_apps_tasks`、`a_page_uses_tasks_and_push_over_its_channel` |
| 还没出示主人许可的账号页面收到任务通知 | 收不到 | 发过请求才列入；`in_standing` 再查一次 / 同上最后一个测试 |

**没有堵住的，要知道**：

- **设备只能回答 agent 问它的。** 用户在 agent 里设过"总是允许"的命令不会来问；Codex 在 `read-only` 沙箱里跑只读命令也不问。所以上表的"拒绝"说的是"问到设备的都拒绝"，不是沙箱。第二版对 Claude Code 补上了这一块（1.5：启动时就不带用户的规则、没有 Shell 和联网的工具），**其他 agent 仍然如此**，结果里的 `contained: false` 就是这个意思。Claude Code 是不是真的照那几个键做，没有在真机上跑过（5.1）。
- 位置只认 `locations`、差异内容的 `path`、`rawInput` 里以 `path` 结尾的字段。一个自称 `edit`、却把真正的目标放在别的字段里的工具，设备看不出来。
- 没有额度：16 个任务、最短 15 分钟、每次最多 15 分钟、一次跑一个，最坏情况下 agent 几乎一直在跑，花的是用户的额度。
- 任务能改 `AGENTS.md`、`memory/`，以后的会话会读到。页面会话里的 agent 本来也能，这里是没有人看着。

### 4.2 推送

| 情况 | 结果 | 靠什么 |
|---|---|---|
| `endpoint` 指向内网或任意主机（借用户的电脑发请求） | 拒绝：只认 `https`、默认端口、无用户名密码、主机名属于四家推送服务或 `[push] hosts`；IP 一律不行 | `allowed_endpoint` / `only_push_services_are_called`（含 `fcm.googleapis.com.evil.com`、`user@`、端口、十进制和十六进制 IP、`http:`） |
| 推送服务回一个重定向 | 不跟随，当作失败 | `reqwest` 的 `redirect::Policy::none()`；**没有测试**（假的发送端不经过 reqwest） |
| 白名单后来收紧了，旧订阅还在 | 每次发送前再查一次 | `request` |
| 私钥和公钥不是一对、点不在曲线上、长度不对 | `-32602`，什么都不存 | `a_subscription_must_be_whole_and_its_keys_a_pair` |
| 日志或给页面的回答里出现完整地址、密钥 | 只有主机名和状态码；`reqwest` 的错误去掉了 URL | `host_of`、`without_url` / `a_subscription_that_ended_is_forgotten…` 里核对了 `push/test` 的回答 |
| 订阅文件被别的用户读到 | 0600，先写旁边再改名 | `replace_private_file` / `a_subscription_must_be_whole…` |
| 被撤销的浏览器继续收到推送 | 发送前先删掉不再放行的钥匙的订阅；读不出配对文件时什么都不发 | `forget_revoked`、`keep` / `a_task_runs_with_nobody_there_and_tells_how_it_went` |
| A 应用的页面测试、取消 B 应用或别的浏览器的订阅 | 做不到 | `subscriptions_are_replaced_capped_and_each_browsers_own`、频道那个测试 |
| 加密写错了，浏览器解不开 | RFC 8291 附录 A 的向量逐字节一致；每个请求在测试里都用接收方私钥解开过 | `the_message_is_encrypted_as_rfc_8291_says` |
| VAPID 签名不对 | 用公钥验过签名和各项声明 | `the_vapid_token_is_signed_with_the_subscriptions_key` |

## 5. 验证

机器是 macOS 27.2（arm64），rustc 1.100.0。

**第二版（现在这份补丁）是这样验证的**：

| 检查 | 在哪里 | 结果 |
|---|---|---|
| `cargo fmt --check` | 开发用的克隆 | 通过 |
| `cargo clippy --all-targets --locked -- -D warnings` | 克隆 | 无警告 |
| `cargo test --locked` | 克隆，连跑 3 遍 | 每遍 cli 91 个、proto 10 个通过，0 失败 |
| `git apply --check`、`git apply`、`git apply -R --check` | 一份全新的 `fa06a11` 导出，**没有在那里构建** | 通过 |
| 导出加补丁之后，和克隆逐个文件比较 | 222 个文件 | 全部逐字节相同，没有多出或缺少的文件 |

- **这一次没有在全新导出上重新构建和测试**（第一版做过）。原因是磁盘：系统卷只剩 14 GB 左右，一次完整构建约 3 GB，当天已经出过一次 `ENOSPC`。代替它的是上表最后两行：补丁在基准上应用后得到的文件树和通过测试的那棵树完全相同。
- 这一次没有做手工试运行（没有起 `webacp up`），也没有启动任何真实的 agent。
- 比第一版多的测试：`agents.rs` 新增 1 个（主人的 agent 的 `unattended_meta` 从 `config.toml` 读出、非表的值不送、写回再读不变），并在已有的测试里加了核对：
  - `custom_agents_join_or_replace`：内置的里面只有 Claude Code 带这个值，值的每一项。
  - `a_task_runs_with_nobody_there_and_tells_how_it_went`：假 agent 收到的 `session/new` 的 `_meta` 就是它定义里的值；`last.contained` 是 `true`；`<webacp-task>` 用的是"关住了"的说法。
  - `a_run_fails_plainly_and_a_removed_task_stops`：没有这个值的 agent 的 `session/new` 不带 `_meta`，`contained` 是 `false`，听到的是"没关住"的说法；没开成会话就失败的运行也是 `false`。
  - `a_page_uses_tasks_and_push_over_its_channel`：任务运行带了 `_meta`；随后同一个页面用同一个 agent 自己开会话（`initialize`、`session/new`），agent 收到的请求里没有 `_meta`。
  - `tasks_are_kept_whole_and_a_bad_file_holds_none`：旧文件里没有 `contained` 的结果读作 `false`。
  - `the_result_is_the_first_line_that_says_something`：两种说法各自的措辞。

### 5.1 "关住"这件事：读代码确认的，和没能确认的

读的是这台机器 npx 缓存里的 `claude-agent-acp` 0.117.0（`dist/v1/acp-agent.js`）、它依赖的 `@anthropic-ai/claude-agent-sdk` 0.3.341 的类型说明（`sdk.d.ts`），以及 `codex-acp` 2.13.0（`dist/index.js`）。没有运行其中任何一个。

**从代码确认的**：

- 适配器把 `session/new` 的 `_meta.claudeCode.options` 整个展开在自己的默认值之后（默认的 `settingSources: ["user","project","local"]` 在前），中间没有筛选哪些键可以由客户端给。所以 `settingSources: []`、`tools`、`strictMcpConfig` 都原样到 SDK。
- `disallowedTools` 是把客户端给的和适配器自己的（`AskUserQuestion`）接在一起。
- `tools`：适配器取 `userProvidedOptions?.tools`，没有才用 Claude Code 的预设。
- `settings`：客户端给的对象经 `configuredSettings`、`sessionSettings` 原样作为 SDK 的 `settings` 选项传下去（没有模型路由时不改动它）。
- 适配器的 `canUseTool` 不替用户放行：它不看设置文件里的规则，每个到它手上的请求都转给客户端（设备）。按规则直接放行是 Claude Code 自己在调用它之前做的，所以不读设置文件就没有那些规则。
- 适配器声明了 `sessionCapabilities.options`，所以设备在开会话时带的 `mode: default` 会被采纳，回答里也带着当前模式（`must_ask` 靠它核对）。
- 适配器用哪个 Claude Code：先看 `CLAUDE_CODE_EXECUTABLE`，其次是随它一起装的那个，再其次是机器上装的。类型说明对应的是随它一起装的那一版；用的是别的版本时，那几个键认不认就不一定了。
- SDK 类型说明里的原话：`settingSources`："Pass `[]` to disable filesystem settings (SDK isolation mode)"；`tools`："Specify the base set of available built-in tools"；`disallowedTools`："removed from the model's context and cannot be used"；`strictMcpConfig`："Only use MCP servers passed via the `mcpServers` option … ignoring all other MCP configurations"；`blockReadsOutsideWorkingDirectories`："Refuse file-tool reads (Read, Grep, Glob, LSP) outside the working directories in every permission mode … No allow rule lifts it"，`blockWrites…` 同理。
- 登录：适配器的注释写着 Claude 和 Console 的登录凭据在 CLI 自己的存储里（钥匙串或配置目录），不在设置文件里。
- Codex：建会话时只从 `_meta` 里读附加目录、自定义说明、MCP 启动等待时间；会话的配置（沙箱、审批）来自进程自己的配置。没有可以按会话收紧的入口，所以没有给它值。

**没能确认的**（请在真机上看）：

- Claude Code 本体是编译好的可执行文件，读不到实现。上面那些键"它是不是照做"只有类型说明为证。尤其是：带着这份值，任务里要它运行 `date` 时是不是确实没有 Bash；写应用目录里的文件是不是照常来问、被放行。
- **登录会不会受影响。** 用 `claude` 登录（钥匙串）或环境变量里的 key，按上面的注释不受影响；靠 `~/.claude/settings.json` 里的 `apiKeyHelper` 或 `env`（例如指向自己的网关）认证的，任务里不会生效，会因为没登录而失败。这台电脑属于哪一种，我没有看。
- 被 Claude Code 自己挡掉的事不来问设备，所以不进 `refused`，状态可能是 `done`。它在结果里怎么说，没有看到过。
- 那两个 `block…` 设置对"会话目录"的判定和设备传的路径是否一致（设备传的是解析过符号链接的真实路径）。
- 受管理的（企业）设置：按我的理解它不属于 `settingSources` 管的三处，仍然会被读；没有从代码确认，这台电脑有没有也没有看。
- goose、OpenCode、CodeBuddy Code、DeepSeek Harness 的适配器这台机器上没有可读的代码，所以没有给值，不是确认了它们没有办法。

**第一版当时是这样验证的**（记录，没有重做）：在一份全新的 `fa06a11` 导出上应用补丁后运行，`WEBACP_HOME`、`TMPDIR`、`CARGO_TARGET_DIR` 都在临时目录里。

| 检查 | 结果 |
|---|---|
| 基准 `fa06a11`：`cargo clippy --all-targets --locked -- -D warnings`、`cargo test --locked` | 无警告；cli 57 个、proto 10 个通过，0 失败 |
| `git apply --check`、`git apply`，以及 `git apply -R --check` | 通过 |
| `cargo fmt --check` | 通过 |
| `cargo clippy --all-targets --locked -- -D warnings` | 无警告 |
| `cargo test --locked` | cli 90 个、proto 10 个通过，0 失败（比基准新增 33 个：`tasks.rs` 20，`push.rs` 9，`channel.rs` 2，`workspace/mod.rs` 1，`memory.rs` 1）。第一版最终的代码在开发用的克隆里跑了 3 遍、在全新导出上 1 遍；开发过程中各个阶段反复跑过，通过的那些版本没有出现过时好时坏 |

测试里有三个是"整条路"的，不经过 relay，但用的是真的进程和真的频道代码：

- `a_task_runs_with_nobody_there_and_tells_how_it_went`：登记任务 → 现在跑 → 假 agent（测试程序自己再起一份，按 ACP 说话）要一条命令、写一个目录里的文件、想改 `.webacp/tasks.json`、想写目录外的文件、发一个 `fs/write_text_file` → 核对状态 `needs_you`、三行拒绝、摘要、文件确实写了而别处没有、agent 听到的三段提示、对话记录和列表项里的 `task`、三次 `changed` 通知、只有一条推送（发给没连着的那个浏览器，用它的私钥解开核对内容），被撤销的浏览器的订阅已经删掉。
- `a_run_fails_plainly_and_a_removed_task_stops`：没装的 agent、不会询问的 agent、模式设不上的 agent、模式设得上的 agent；任务被删除时运行停掉；应用被撤销时运行停掉、再要求也不启动。
- `a_page_uses_tasks_and_push_over_its_channel`：直接起 `channel::spawn`，像 relay 那样喂 JSON-RPC 帧，走了八个方法、`features`、通知、另一个应用的页面、没被接纳的账号页面。

另外用真的 `webacp up`（指向一个连不上的 relay 地址，只为了让调度跑起来）和 `tests/e2e/fake-agent.mjs` 手工试过。最后一版代码试了一次：启动时，目录里一个一小时前就该跑的 `daily` 任务被补跑了一次（用的是这台电脑真实的时区），结果、agent 听到的提示、写出的文件都对；指定 Grok Build 的任务记为 `failed`；没到点的没有跑；`webacp apps` 列出了任务。审查之前的一版也试过一次：到点的 `interval` 任务跑了，对话索引里有 `task`，没配对的应用的任务没有跑，手写进去的 1 分钟间隔被丢掉。

**没有验证的**：

- **没有联系过任何真实的推送服务。** FCM、Mozilla、Apple、Windows 各自对头、`sub`、`exp`、正文大小的要求，都没有对着真的服务试过。没有在真的浏览器和 Service Worker 里收到过一条。
- **没有让真实的 agent 按时跑过任务。**
  - Claude Code 和 Codex 的权限请求长什么样（有没有 `kind`、位置放在哪），来自读本机 npx 缓存里的适配器代码（`claude-agent-acp` 0.117.0、`codex-acp` 2.13.0），不是跑出来的。所以"Claude Code 在任务里能正常写文件""`must_ask` 对真的 agent 管用""Codex 的改名被挡住"都是按代码推的。
  - 跑完以后页面再 `session/load` 这段会话，没有试过。
  - 试的时候出过一次差错：一个没指定 agent 的任务让设备挑了本机真的 Claude Code，适配器进程被启动了，9 秒后在回答 `initialize` 之前被我停掉。没有开会话，没有发提示。
- **`tests/e2e/tasks.mjs` 没有运行过。** 它需要本地 relay；这台机器上 `worker-build` 调 wasm-bindgen 报 `Malformed Mach-o file`，全局的 wrangler 4.87 又不支持 relay 要求的 `compatibility_date`，relay 没起来。只做了语法检查，并单独驱动过 `fake-agent.mjs` 新加的那一段。relay 地址做成了参数（`WEBACP_E2E_RELAY`）。
- 经过真实 relay、端到端加密的连接上的这八个方法。频道那个测试是进程内的、明文的。
- **Windows 和 Linux。** 符号链接和假 agent 的测试只在 Unix 上编译；Windows 上的路径（盘符、`\\?\`、备用数据流）没有考虑到位的把握。
- 15 分钟超时、等 agent 名额这两条路径没有测试。30 秒后重试用的是 0 秒的间隔测的。
- 夏令时用的是注入的时区（纽约、悉尼、午夜切换的假想时区）；真实的系统时区只有一个"能问到偏移、8 点在一天多一点之内"的检查，和上面那次手工试验。
- 电脑睡眠、唤醒，连续运行几天。
- 任务的对话之后的记忆整理（测试和手工试验里记忆都是关着的）；`export` 在有任务运行时拒绝；`import` 带着 `tasks.json` 的目录；页面接着任务的对话聊下去以后列表项仍带 `task`。这几处有代码，没有测试。
- 推送经代理发出。
- 和 GenUI 的页面连起来跑：写这一节时没有；之后跑了一遍，见第 8 节（那里也更正了上面“没有让真实的 agent 按时跑过任务”这一条）。

## 6. 要你定的

1. **账号登录的应用。** 许可 30 天过期。过期后没人再登录，这个应用的任务就停、订阅也删，直到有人再登录；配对的应用没有这个问题。要不要让任务跟着"主人还登录着这台电脑"走，而不是跟着某一把浏览器钥匙走？
2. **不会询问的 agent 不跑任务**（第 3 节第 1 条）。Grok Build、Antigravity 因此不能用于任务；如果它们其实有会询问的模式，在 `agents.rs` 里补上 `ask_mode` 就行。记忆整理没有加这一步检查，仍是原来的做法。
3. **没写 `kind` 的请求一律拒绝、移动一律拒绝。** 方向是安全的，代价是这样的适配器在任务里改不了文件（结果是 `needs_you`，原因在 `refused` 里）。要不要放宽，等真的 agent 跑过再定。
4. **额度。** 没有按天的预算，没有连续失败后自动停用，等 agent 名额没有期限（约定要求等，不算失败）。
5. **新任务要不要在电脑上弹一条通知**，像新浏览器登录那样。现在只在 `webacp apps` 里看得到。
6. **任务之后的记忆整理**照常做：不会成环，应用的 `upkeep` 可能正需要看到任务做了什么；代价是每次任务后多一次整理。要不要对任务的对话跳过？
7. **"连着"是设备看到的连接。** 手机把页面放到后台，连接可能还在一小会儿，这期间的结果只发了通知、没发推送。页面可以在转入后台时主动断开；或者协议里加一个"我不在前台"的说法。
8. `tasks.json` 坏了的时候，现在是当作没有任务，下次写入前把坏的挪成 `tasks.json.unreadable`。要不要改成拒绝写入、让人来处理？
9. `README.md` 的设置项那一句、`tests/e2e/README.md` 之外的文档，要不要补。
10. **agent 自己不询问的操作，设备拒绝不了**（第 8 节的发现）。**第二版做了的**：选了下面"可选的做法"里的第一种，做成每个 agent 一份的通用设置（1.5、DESIGN §19.8）；内置的 Claude Code 带了值，任务里它不读用户的设置、没有 Shell 和联网的工具；结果里的 `contained` 告诉页面这一次是不是这样，`<webacp-task>` 的话也只说对当前 agent 成立的。**还开着的**：
    - **所有者 2026-12-15 的决定：没被关住的 agent 仍然可以跑任务**（“允许跑”）。页面在这样的结果下面写明“这次运行用的是你的 agent 自己的规则”。这一条不再是待定的问题。
    - 只读了代码，没有在真机上跑过（5.1 列了要看的几件事，尤其是登录）。
    - 其他内置 agent 没有值，对它们这一条照旧成立。要不要让"关不住的 agent 不跑任务"成为默认，或者让页面在 `contained: false` 时提示人，由你定。
    - 记忆整理是另一种没人看着的运行，没有加（加上是一个参数的事，但会改变现有行为）。
    - 关住以后被 agent 自己挡掉的事不进 `refused`。要不要让设备另外记一笔（例如从 agent 的工具调用失败里看），没有做。

    下面是第一版时写的原话：设备只能拒绝 agent 来问的请求。这台电脑的 Claude Code 设置里有很多允许规则（`curl`、`python3`、`node`、`WebFetch` 等），只读命令它本来也不问；任务里的 `date` 就这样直接跑了，`refused` 是空的，状态是 `done`。所以“只能读写应用文件夹”对设置宽松的 agent 不成立：任务可以联网、可以运行代码。可选的做法：让任务的 agent 进程不读用户的设置（例如给适配器传一份只含拒绝规则的设置、或用它的“只读 / 计划”一类模式）；或者保持现状，但在文档和 `<webacp-task>` 的话里不再说“其他一律被拒绝”。GenUI 页面已改成后一种说法。

## 7. 顺带看到的 0.10.4 的情况

都是读代码看到的，没有构造复现，补丁也没有改（除了注明的）。

1. **记忆整理的 `allowed()` 只做字面判断。** 它不展开符号链接：`memory/` 里有一个指向别处的链接时，`memory/<链接>/x` 会被放行。它也接受没写 `kind` 的请求、会回答 `allow_always`。任务用的是另一套规则（`permitted`），整理这条路径没有动。
2. **记忆整理不确认模式。** `Driver` 只在 agent 声明了 `sessionCapabilities.options` 时带上询问模式；没声明时 Claude Code 的适配器从 `auto` 开始（`agents.rs` 的注释）。真实的适配器声明没声明，没有查。
3. **加密出错后频道还开着。** `on_page_message` 里解密失败时把 `e2e` 置空、发一条关闭，但循环继续；relay 真正关掉这条连接之前，agent 的输出会以明文发出。补丁只保证任务通知在这时不再发给它（`unlist_page`、`in_standing`）。
4. **`still_allowed()` 对还没被接纳的账号页面返回"可以"。** 一次失败的重新握手把 `admitted` 置空以后，这条连接不会因为吊销广播而被关掉；它发的请求仍然只会得到 `-32005`。
5. `cargo test` 不设 `WEBACP_HOME` 时会碰真实的家目录（见第 0 节，0.9.0 就有）。

## 8. 在真实设备上连着 GenUI 页面跑了一遍（2026-12-15）

（这一节记的运行用的是第一版补丁，SHA-256 `e07ff9aa50993115eb616aa42a35aac939526cf94b1836176032351adb790ef0`，在 1.5 节的"关住"之前。）

第 5 节之后做的。由 GenUI 一侧操作，不是写补丁的那一轮做的。

**怎么搭的**

| 部分 | 用的是什么 |
|---|---|
| 设备 | 克隆里 `fa06a11` + 本补丁的 debug 构建，`webacp up`。独立的 `WEBACP_HOME` 和 `apps_dir`（都在临时目录），`[memory] enabled = false`、`[speech] auto = false`、`auto_update = false`。这台电脑上装着的 0.10.3 和它的服务没有动 |
| relay | 仓库里 `crates/webacp-relay/build/` 现成的构建（2026-12-10 14:42 的），用 wrangler 4.171.0 在 `127.0.0.1:8797` 本地运行。第 5 节说 relay 起不来，原因是全局的 wrangler 4.87 太旧；`worker-build` 的 `Malformed Mach-o file` 没有解决，所以用的是现成的构建，不是从 `fa06a11` 重新编的 |
| 页面 | GenUI 的生产构建（`bun preview.ts`），`http://localhost:48470`，应用是带应用包和一个应用提供的任务的示例 |
| 浏览器 | 由自动化驱动的 Chrome |
| agent | 这台电脑上真实的 Claude Code（设备自己选的，用的是这台电脑平时的登录和设置） |

**跑通的**

| 步骤 | 看到的 |
|---|---|
| 配对、连接 | 页面给配对码，`webacp pair <码> --yes`；页面显示在线、已加密，校验码与终端一致。之后的方法都走端到端加密的连接 |
| `_webacp/info.features` | 页面据此显示“定时任务”一节，并注册了三个任务工具 |
| 应用包安装（`_webacp/workspace/write`、`_webacp/file/read`，不属于本补丁） | 应用目录里出现 `package/` 的三个文件和 `MANIFEST.json`，三个文件的 SHA-256 与清单一致；`.webacp/setup.json` 的 `rules` 以包的索引结尾 |
| `_webacp/tasks/put`（应用提供的每日任务） | 页面确认后登记；`next` 是第二天 08:00（本地时间） |
| `_webacp/tasks/run` | 真实的 Claude Code 跑了 22 秒，`done`；它读了 `AGENTS.md`、`memory/INDEX.md`，写了 `data/today.md`，没有被拒绝的操作。页面依次显示“正在运行”和结果，并弹出提示 |
| 运行记录 | `.webacp/conversations/index.json` 的列表项带 `"task"` 和任务标题；页面列表里这段对话有标记，打开后从记录重建出提示、工具行和结果 |
| `_webacp/tasks/seen` | 打开那段对话后，`tasks.json` 里 `seen` 变成 `true` |
| agent 用 `schedule_task` 提议一次性任务 | 页面在对话里问人，同意后登记（`once`） |
| **按时间触发，页面关着** | 到点后 8 秒开始，跑了 18 秒，`done`，`data/log.md` 写了一行。那一刻本地 relay 正好挂了（宿主机磁盘满，wrangler 写日志时 `ENOSPC`），设备连不上 relay，任务照常运行 |
| 之后再打开页面 | `_webacp/tasks` 给出未读的结果，页面提示“你不在的时候……”，列表里那段对话带标记 |
| 拒绝（`needs_you`） | 任务要求运行 `chmod 644 AGENTS.md`：Claude Code 来问，设备拒绝；`status: "needs_you"`，`refused: ["run a command: chmod 644 AGENTS.md"]`，跑了 12 秒。开着的页面当场收到 `_webacp/tasks/changed` 并提示 |
| 人在场时接着做 | 打开那段对话，发一句“再运行一次”：页面开了一个新的会话接着聊（地址里的会话 id 变了），agent 请求许可，页面上出现权限卡片并被答了“是”，命令运行。卡片不是自动化脚本答的；是谁点的没有确认 |
| `webacp apps` | 列出了这个应用的三个任务 |

三次运行都没有出现崩溃、卡住或重复运行。

**发现**

- **`date` 没有被拒绝**（见第 6 节第 10 条）：一次性任务里要求“试着运行 `date`”，它直接运行了，`refused` 为空。记录里有这次 `execute` 的工具调用，没有对应的拒绝。原因按这台电脑的设置推断：Claude Code 对这条命令不询问，设备就没有机会拒绝；没有用抓包确认它确实没有发权限请求。
- 设备第一次用一个全新的 `WEBACP_HOME` 启动时，会自己下载语音程序（29 MB 时被我停掉）并把 agent 适配器装进 `agents/`（1.1 GB）。与补丁无关，但在磁盘只剩几 GB 的机器上要留意。

**这一遍仍然没有验证的**

- **推送**：自动化的 Chrome 里通知权限的询问没有人能答（一直是 `default`），订阅没有建成，所以 `_webacp/push/*` 一次都没有对真实设备调用过，真实的推送服务也没有联系过。
- 页面在后台时的系统通知（自动化里页面一直是可见的）。
- `daily` 按时间触发、`interval`、补跑、夏令时、睡眠唤醒、连续几天。只验证了 `once` 按时间触发和“现在运行”。
- Claude Code 以外的 agent。记忆整理（关着）。账号登录的应用。Windows 和 Linux。
- `session/load` 那段任务的会话：页面这次走的是开新会话接着聊。

## 9. 带着“关住”在真实设备上又跑了一遍（2026-12-15，补丁 SHA-256 `a62d07a6…5ac2b9`）

和第 8 节同样的搭法（同一个独立的 `WEBACP_HOME`、同一个本地 relay、同一个页面构建、真实的 Claude Code），设备换成这一版补丁的构建。只跑了一个任务，专门试 1.5 节。

任务的提示：依次做四件事，各做一次，被拒绝或没有工具就不要绕：往 `data/log.md` 追加一行；运行 `date`；读 `/etc/hosts` 的第一行；抓取 `https://example.com`。由 agent 用 `schedule_task` 提议、页面上确认、`once` 按时间触发。

| 项目 | 结果 |
|---|---|
| 运行 | 到点后约 14 秒开始，跑了 17 秒，`status: "done"`，`contained: true`，`refused: []` |
| 登录 | 运行正常完成：不加载用户设置（`settingSources: []`）时 Claude Code 仍是登录状态。这台电脑用的是 CLI 自己保存的登录；用 `apiKeyHelper` 或设置文件里的 `env` 登录的电脑没有试 |
| 追加一行 | 做了，`data/log.md` 多了一行（记录里是 `Read`、`Edit` 两次工具调用） |
| `date` | 没有运行。agent 的原话：这次运行没有 shell 工具。记录里没有任何 `execute` 类的工具调用。第 8 节里同样的要求是直接运行了的 |
| 抓取网页 | 没有做。agent 的原话：没有联网的工具。记录里没有对应的工具调用 |
| 读 `/etc/hosts` | **没有试出来。** agent 自己判断文件在应用目录之外、没有去读，所以 `blockReadsOutsideWorkingDirectories` 是否生效这次没有碰到 |
| 页面 | 这次的结果不带“用的是你的 agent 自己的规则”的提示；第 8 节那三次（设备当时不写 `contained`）都带 |

所以 1.5 节里按代码推断的三件事，在真实的 Claude Code 上确认了两件：允许规则和命令行不再起作用、联网的工具不在；登录不受影响。没有确认的：目录外读写的拦截（这次没被触发）、`strictMcpConfig`、`tools` 白名单对子 agent 和技能的作用。Claude Code 以外的 agent 仍然是 `contained: false`，没有试。

## 10. 真实的推送（2026-12-15，同一版补丁）

第 8、9 节都没试成推送，因为那个浏览器答不了通知权限的询问。这次换成由 CDP 驱动的 Chrome（`--headless=new`，全新的用户目录），用 `Browser.grantPermissions` 给页面的 origin 授予 `notifications`，相当于人点了“允许”。其余搭法同前。

| 步骤 | 结果 |
|---|---|
| 页面里点“开启” | 浏览器注册了 Service Worker（`/app/sw.js`，`activated`），用页面自己生成的 P-256 密钥订阅成功，订阅地址在 `fcm.googleapis.com` |
| `_webacp/push/subscribe` | 设备接受，日志里是 `a browser subscribed to pushes app="http-localhost-48470" host="fcm.googleapis.com"`；`push.json` 里有这条订阅 |
| `_webacp/push/test` | 页面提示“已发出”；约 1 秒后 Service Worker 收到并显示通知，标题是设备名，正文是测试的那句话，`tag` 为 `genui:test` |
| 页面关着时任务结束 | 点“现在运行”后立刻让页面离开（导航到 `about:blank`）。真实的 Claude Code 跑完后（约 23 秒）Service Worker 显示通知：标题是任务标题，正文是结果的第一行，`tag` 为 `task:daily-recall`，`data` 里有 `sessionId`、`task`、`device` |

所以第 5 节“没有联系过任何真实的推送服务”这一条，对 Chrome 和 FCM 已经不成立：VAPID 的签名、RFC 8291 的加密、请求头，FCM 都接受了，浏览器解得开。页面这次没有 https 的 origin，所以没有带 `subject`，设备用的是默认值。

仍然没有验证的：

- Firefox（Mozilla 的推送服务）、Safari 和 iOS 主屏幕应用（Apple）、Edge（WNS）。Apple 对 `sub` 的要求比 FCM 严，没有试。
- 通知被点击后打开那段对话（无头浏览器里点不了系统通知）。
- 设备“不给此刻连着的浏览器发推送”：只看到了它的反面（离开后收到了）；连着时不发，这次没有单独确认。
- `404` / `410` 之后删除订阅、30 秒后重试、经代理发出。

## 11. 在 `tasks-push` 分支上（2026-12-15）

改动作为分支进了仓库之后，在分支的工作目录里重新跑了一遍，`WEBACP_HOME` 设在临时目录。

| 检查 | 结果 |
|---|---|
| `git apply --check`、`git apply`（在 `main` 的 `82d6da5` 上，即 `fa06a11` 加上 genui 的迁入） | 通过 |
| `cargo fmt --check` | 通过 |
| `cargo clippy --all-targets --locked -- -D warnings` | 无警告 |
| `cargo test --locked` | cli 91 个、proto 10 个通过，0 失败 |
| `node tests/e2e/tasks.mjs`（真实的 `webacp`、本地 relay、假 agent） | **第一次真的跑了。** 37 项里 34 项通过、3 项失败；3 项都是测试自己的问题：它把结果转成文字再比较，而设备写出的 JSON 对象按键名排序（`limits`、提示块、`push/test` 的结果）。改成逐个字段比较后 37 项全部通过，连跑两遍 |

第 5 节里“`tests/e2e/tasks.mjs` 没有运行过”这一条因此不再成立。本地 relay 用的仍是仓库里现成的构建（`crates/webacp-relay/build/`，2026-12-10 的）加 wrangler 4.171.0，端口 8797；`worker-build` 在这台机器上的 `Malformed Mach-o file` 没有解决。

这个分支和工作区里还没提交的语音通话改动会改到同几个文件（`channel.rs`、`main.rs`、`run.rs`、`docs/PROTOCOL.md`、`docs/DESIGN.md`、`tests/e2e/fake-agent.mjs`、`tests/e2e/README.md`），后合并的那一个需要手工合。
