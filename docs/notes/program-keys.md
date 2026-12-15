# 程序钥匙补丁（基于 0.9.0）

> **已合并（2026-12-15）**：这份改动已经在本仓库 `main` 的 `crates/` 里，未发布。下文里说“在某某分支上”的地方，那个分支已经并入 `main`。合并后与其他改动相遇处的变化（包括协议章节的重新编号：多终端 §3.13、定时任务 §3.14、推送 §3.15）见 `merged.md`。

## 在 `program-keys` 这个分支上（2026-12-15）

这份改动已经从 0.9.0 移到现在的代码上，**直接在 `crates/` 里**，不再是补丁文件。分支 `program-keys` 的基准是 `82d6da5`（`v0.10.4` 加上搬进来的 `genui/`）；改动是工作区里没有提交的修改，等你看过再提交。原来的两个补丁文件（`program-keys-on-0.9.0.patch`、`program-keys-device-only.patch`）已经从这个分支删掉，它们的内容就是这个分支。下面第 0 到第 6 节是 0.9.0 时写的，除了这里说到的地方，仍然成立；第 0 节讲的文件和 `e404a0f` 上的命令是当时的情况。

**移过来的是设备那一份**（`program-keys-device-only.patch`）。10 个文件（1 个新增，`tests/e2e/program-key.mjs`），+2598 / −176。

**relay 上可选的那一处改动**（第 3 节）单独放在 `program-keys-relay.patch` 里，是对着这个分支的文件树生成的（1 个文件，+8 / −1，SHA-256 `3846fc4bf53885118773f21bf0b913b96d6813ab5eab38f3fd931ad747e68ef1`），**没有应用在工作区里**。relay 是单独部署的，要不要它由你另定。

### 移植时遇到的

- 用的是三方合并（`git apply --3way`，补丁里记着 `e404a0f` 上每个文件的原样），不是照着抄。`e404a0f` 到 `v0.10.4` 之间 `crates/webacp-cli/src` 改了 6 个文件（语音、文件链接）。
- 9 个文件自动合上，**只有一处冲突**，在 `channel.rs`：补丁把 `_webacp/info` 的回答搬进了 `info_answer()`，而 0.10 改了其中 `speech` 那一行（设备又有了自己的语音）。解决办法：用补丁的结构，`info_answer()` 里的 `speech` 用 0.10 的写法。
- 0.10 在 `channel.rs` 里新加的东西（语音的几个方法、`~/` 开头的文件路径）没有新的"按 origin 或钥匙做决定"的地方，所以补丁里抽出来的那几个决定函数不用再补。程序连接用语音、读文件，和签发它的那个网页一样。
- 节号没有变：PROTOCOL §2.10、DESIGN §14.8，和 0.10.4 里已有的不冲突。和 `tasks-push` 分支以后合并时：那边给 `_webacp/info` 加了 `features`、给 PROTOCOL 加了 3.13 / 3.14，这边加的是 `programKeys: true` 和 §2.10，位置不同，但两边都改 `channel.rs` 的 `_webacp/info` 和方法分发，没有试过合并。
- **和 0.9.0 的补丁相比，行为上的差别只有一处**：`_webacp/info` 的 `speech` 是 0.10 的值（`{"engine":"webacp-speech","languages":[…]}`），不再是 `{"engine":null}`。这是 0.10 自己的变化。
- 顺手改了测试的一处错（不是设备的错）：`tests/e2e/program-key.mjs` 里"名字全是控制字符"用的名字是 `" \u001b[2J "`，去掉控制字符以后还剩 `[2J`，设备按规定收下了它；测试却期待被拒绝，后面几步也跟着错。改成了真正只有控制字符的名字。设备的做法（去掉控制字符，剩下的留着；一个不剩才拒绝）和它的单元测试一致，没有动。

### 这次实际跑过的

都在这个工作区里，`WEBACP_HOME` 和 `TMPDIR` 设在临时目录。macOS 27.2（arm64），rustc 1.100.0。

| 检查 | 结果 |
|---|---|
| `cargo fmt --check` | 通过 |
| `cargo clippy --all-targets --locked -- -D warnings` | 无警告 |
| `cargo test --locked` | cli 72 个、proto 10 个通过，0 失败（基准 `82d6da5` 是 57 + 10；多出来的 15 个就是补丁带的那 15 个） |
| `tests/e2e/program-key.mjs` | **这次跑了，第一次**：改掉上面那一处以后 40 项全部通过，连跑两遍结果相同。用的是本地 relay（现成的已发布构建，wrangler 4.171.0，`127.0.0.1:8797`，带 `--var SUB3:http://127.0.0.1:8799 --var SUB3_PRODUCT:webacp/test`）、测试自己起的替身 sub3、假 agent，钱包签名用 Foundry 的 `cast` |
| relay 那一处改动：`git apply --3way` 到这个分支，再 `cargo clippy -p webacp-relay --target wasm32-unknown-unknown --locked -- -D warnings` | 干净地合上（relay 的代码从 `e404a0f` 到现在没有变过）；无警告。之后撤掉了，工作区里没有它 |

基准（`82d6da5` 上的 57 + 10、clippy 无警告）这次没有重跑，用的是交给我时说的数。

### 仍然没有验证的

- **relay 那一处改动没有运行过。** 只编译过（wasm 的 clippy）。`worker-build` 在这台机器上是坏的，没有构建出带这处改动的 relay，所以"电脑离线期间吊销的钥匙，电脑回来后 relay 先挡住"这件事没有跑过。上面的端到端测试用的是不带这处改动的 relay。
- 真实的 relay、真实的 sub3（替身 sub3 认每个人都是会员）、智能账户（ERC-1271 / ERC-6492）的签名。
- 真实的 agent：测试里是假 agent。
- `pairing::Registry` 里真正发 HTTP 的那几行仍然没有单元测试；这次端到端测试经过了它们（登记、撤销都走了本地 relay）。
- Windows 和 Linux。
- 和 GenUI 的页面（`genui/src/chat/program-keys.ts`）、无界面客户端（`genui/headless/`）连起来跑。看了一眼它们用的东西：`_webacp/info` 的 `programKeys`、`_webacp/account/keys/add {name, grant}`，和这个分支一致，按理不用改；没有运行。
- 和 `tasks-push`、`terminals` 分支合并以后的结果。

---

给 WebACP 的作者看。这份补丁让用户在网页里给自己的程序签发一把钥匙，程序凭它不经浏览器直接连这台电脑，身份是同一个应用、同一个账号。协议正文在补丁里的 `docs/PROTOCOL.md` §2.10 和 `docs/DESIGN.md` §14.8，这里只写怎么用这份补丁、它动了什么、查过什么、没查什么。

## 0. 文件和基准

| 文件 | SHA-256 | 改动 |
|---|---|---|
| `program-keys-on-0.9.0.patch` | `d47de13ec275f2ac0d99ead75c47c054e5d68aaeb1b8d00376b2ea981ad0becc` | 11 个文件（1 个新增），+2605 / −177 |
| `program-keys-device-only.patch` | `3942ad9d791db409cae3eb293cce184fc7e56be5938ce662280a3ce64c56f61f` | 10 个文件（1 个新增），+2597 / −176 |

- 两份的差别只有 `crates/webacp-relay/src/lib.rs` 里的一处改动（第 3 节）。只想动设备、relay 保持线上版本，用 device-only 那份。
- 基准是 `e404a0f`（`v0.9.0` 之后第三个提交，`crates/` 与 0.9.0 相同）。
- 版本号没改，没写更新日志，文档里标的是"未发布"。
- **和 `terminals-on-0.9.0.patch` 不能直接叠加**：两份都改 `channel.rs`、`DESIGN.md`、`PROTOCOL.md`，`git apply --check` 在这三个文件上失败，要手工合并。两份各自在 `e404a0f` 上验证过，叠加后的结果没有验证过。

```sh
git switch -c program-keys e404a0f
git apply --check /path/to/program-keys-on-0.9.0.patch && git apply /path/to/program-keys-on-0.9.0.patch
cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked
```

跑测试时请设 `WEBACP_HOME` 到一个临时目录：`agents::builtin` 在没有 `DEEPSEEK_API_KEY` 时会往 WebACP 的家目录写 `deepseek-harness-account.yml`，不设的话写的是真实的 `~/.config/webacp/`（0.9.0 本来就这样，不是补丁带来的）。

## 1. 它依赖 sub3 的什么

签发要主人用钱包现签一次名，签的是 sub3 的一种新的通用登录消息："带用途标签的钥匙"。

- 请求：`/login?key=ed25519:<公钥>&use=<标签>[&days=<1..366>]`
- 那句话：`Sign in to {origin} with sub3, and let its "{use}" key, which may be used outside this browser, act for you there until {到期时间}.`
- 资源三条：origin、`urn:sub3:key:ed25519:<公钥>`、`urn:sub3:key-use:<标签>`

标签由接入方定，sub3 不管含义。WebACP 用 `program-<设备 ID>`，正好 32 个字符，是标签的上限。设备的解析器接受任何合法标签，但 `keys/add` 只认 `program-` 加自己的设备 ID。

sub3 这一侧已经在 sub3 仓库的工作区里实现（未提交、未部署）。现有的两种消息（普通登录、浏览器钥匙）在 sub3 和设备两边都没有改动。

## 2. 设备上改了什么

- **`account.rs`**：
  - 消息多一种形式（`Form::Use`，`SignIn::key_use()`）。
  - `Grant` 多了 `kind`（`browser` / `program`，旧文件没有这个字段，按 `browser` 读）和 `name`。
  - `add_program_key` 做全部核对。
  - 浏览器许可的核对现在拒绝带标签的消息，反过来 `keys/add` 拒绝浏览器钥匙的消息。
  - `grants.json` 的每次读改写都在一把进程内的锁下进行。
- **`channel.rs`**：
  - 连接多了一种身份（程序钥匙）。
  - 凡是按 origin 做的决定都抽成了小函数，可以单独测试：`channel_origin`、`app_of`、`trusted_page`、`manage_allowed`、`may_add_keys`、`may_revoke`。
  - 新方法 `_webacp/account/keys/add`。
  - `_webacp/info` 多了 `programKeys: true`，程序连接上还多了 `program: {origin, name, expires}`。
  - `_webacp/account` 的每条许可多了 `kind` 和 `name`。
- **`relay.rs`**：`authorized` 先看配对（和以前一样），然后才看程序钥匙。程序钥匙只在没有 `Origin`、没有账号的连接上被接受。
- **`pairing.rs`**：向 relay 登记和注销一把程序钥匙，用的是现有的程序配对接口（`POST /v1/pair` 不带 `Origin`，再 `/v1/pair/approve`；注销用 `/v1/revoke`）。
- **`main.rs`、`status.rs`**：
  - `webacp apps` 多一段"Keys for programs"。
  - `webacp revoke` 能按名字吊销。
  - `webacp logout` 和换钱包 `login` 会删掉全部程序钥匙，并尽力在 relay 上注销。
  - 运行中的 `webacp up` 每小时清一次过期的。
- **文档和测试**：PROTOCOL §2.10、DESIGN §14.8 和 §14.7 的表；15 个新单元测试；`tests/e2e/program-key.mjs`（没有运行过，见第 5 节）。

程序连接和网页连接的差别只有四条：

1. 永远不能用管理方法（§2.9），哪怕签发它的是管理页面。
2. 必须端到端加密，明文请求得到 `-32004`。
3. 不能签发钥匙，吊销只能吊销自己。
4. 过期、被吊销、主人变了，10 秒内断开。

其余和签发它的那个 origin 的网页一样：同一个应用目录、对话记录、记忆、规矩、文件。

## 3. relay

**不改 relay 就能用。** 设备替钥匙走一遍程序配对，relay 看到的是一条普通的程序配对。电脑有主人时，relay 本来就对每条连接检查免费期和会员。

可选的那处改动（只在完整版补丁里）：不带 `Origin` 的配对连接，也拿它的钥匙去查账号的吊销名单。作用是电脑离线期间主人吊销的钥匙，电脑回来后 relay 仍然挡得住。两个边界：

- 没有这处改动时，电脑离线期间从网页发的吊销只到了 relay 的吊销名单，而配对连接不查这个名单。电脑回来后，这把钥匙在有人再吊销一次之前仍然能用。电脑在线时吊销没有这个问题，`webacp revoke` 也没有。
- 有这处改动时，relay 的吊销名单只保留 31 天（`REVOKED_KEEP_MS`），程序钥匙最长 366 天。电脑连续离线超过 31 天才会漏。补丁没有改这个常量，只在文档里写了。

## 4. 安全检查

| 攻击 | 结果 | 靠什么（函数 / 测试） |
|---|---|---|
| A 站的网页给 B 站签钥匙 | 挡住 | 消息里的站点必须是这条连接的 origin / `making_a_program_key` |
| 网页把同一把钥匙加到主人的其他电脑 | 挡住 | 标签必须是 `program-<本机 ID>` / `a_program_key_is_for_this_computer_only` |
| 重放旧的签名 | 挡住 | 10 分钟内有效；钥匙不能是已知的或吊销过的，写入前在锁内再查一次 |
| 拿浏览器登录的签名当程序钥匙，或反过来 | 挡住 | 两边都检查消息形式 / `a_signature_for_one_purpose_never_passes_for_another` |
| 电脑没有主人，或签名人不是主人 | 挡住 | `add_program_key` 要求有主人，并验钱包签名 |
| 程序连接去签钥匙、吊销别人、用管理方法 | 挡住 | `may_add_keys`、`may_revoke`、`manage_allowed` / `a_program_key_never_manages` 等 |
| relay 给程序钥匙的连接加上 `Origin` 或账号 | 挡住 | `authorized` 拒绝 / `program_keys_connect_only_as_programs` |
| relay 谎报 origin | 无效 | 程序连接的 origin 取自设备自己存的许可，不取 relay 说的 |
| relay 自己开一条假的程序连接 | 拿不到东西 | 加密握手要用程序钥匙签名，明文一律 `-32004` |
| relay 扣住吊销 | 挡住 | 设备本地就拒绝（`program_grant`、`still_allowed`） |
| 过期后继续连着 | 10 秒内断开 | 决定函数有测试，10 秒的循环本身没有 |
| 名字里放控制字符、终端转义、双向文字控制符 | 挡住 | 存的时候清一次，显示时再清一次 / `labels_are_shown_without_escapes`；零宽字符和形近字母没有处理 |
| 无限签发 | 挡住 | 每个 origin 每个主人最多 20 把活着的钥匙 |

**补丁没有缩小的权限**：程序钥匙有网页的全部能力，包括添加共享目录（`roots/add`）、浏览磁盘上的目录（`browse`）、把 agent 切到不询问就执行命令的模式。所以这串字符泄露，等于那台电脑上的命令执行权，直到过期或被吊销。补丁做的是让它可见：签发时和首次使用时各弹一条通知，`webacp apps` 和网页里都能列出并吊销。要不要给程序钥匙单独收窄权限，由你定。

## 5. 验证

在一份全新的 `e404a0f` 导出上应用补丁后运行，`WEBACP_HOME`、`TMPDIR`、`CARGO_TARGET_DIR` 都在临时目录里。完整版由实现者和审查者各跑过一遍，结果一致。

| 检查 | 结果 |
|---|---|
| `git apply --check` 和 `git apply` | 通过（两份） |
| `cargo fmt --check` | 通过 |
| `cargo clippy --all-targets --locked --offline -- -D warnings` | 无警告 |
| `cargo test --locked --offline` | cli 71 个、proto 10 个通过，0 失败（基准是 56 + 10） |
| relay 的 wasm clippy（`-p webacp-relay --target wasm32-unknown-unknown`） | 无警告（只由实现者跑过） |
| sub3 网站代码写出的 `program-<设备 ID>` 消息交给设备的 `parse` | 解析成功，按字段重拼后与原文相同 |

**没有验证的**：

- `tests/e2e/program-key.mjs` 没有运行。它需要本地 relay（`wrangler dev`）和 Foundry 的 `cast`。relay 地址做成了参数（`WEBACP_E2E_RELAY`、`WEBACP_E2E_SUB3_PORT`）。
- 真实的 relay、真实的 sub3、智能账户（ERC-1271 / ERC-6492）的签名。
- `pairing::Registry` 里真正发 HTTP 的那几行没有单元测试，周围的决定是用假的登记器测的。
- Windows 和 Linux。
- 和 GenUI 的网页、无界面客户端连起来跑。那两者只对着 GenUI 自己的测试替身跑过。

## 6. 顺带发现的 0.9.0 问题

1. **过期的浏览器钥匙不会被断开。** 账号连接的 `still_allowed` 不看过期时间，已经连着的页面在许可到期后继续可用，直到断线重连。补丁没有改这一点。
2. **`grants.json` 会丢更新。** `admit` 读文件，等一次链上调用，再写回，这期间别的连接的改动会被盖掉。补丁加的锁顺带修了这一点。副作用是 `grants.json` 读不出来时，现在是拒绝放行，不再用空列表覆盖它。
3. **`webacp apps` 原样打印页面给的 `label`**，可以带终端转义。补丁在显示时清理了。
4. **DESIGN §14.4 写的方法名是 `_webacp/account/grants`**，代码里是 `_webacp/account`。
5. **`cargo test` 会写真实的家目录**（见第 0 节）。
