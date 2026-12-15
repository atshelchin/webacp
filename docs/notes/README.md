# 多终端补丁：移植到 0.9.0 之后

> **已合并（2026-12-15）**：这份改动已经在本仓库 `main` 的 `crates/` 里，未发布。下文里说“在某某分支上”的地方，那个分支已经并入 `main`。合并后与其他改动相遇处的变化（包括协议章节的重新编号：多终端 §3.13、定时任务 §3.14、推送 §3.15）见 `merged.md`。

> **在 `terminals` 分支上（基础 `82d6da5`，即 v0.10.4 `fa06a11` 加上 `genui/` 那一个提交）：这份改动已经直接改在 `crates/` 和 `docs/` 里，没有提交，等你审。**
>
> - 补丁文件 `terminals-on-0.9.0.patch` 已从这个分支删掉，它的内容就是这个分支的改动。要看原文件：`git show 82d6da5:genui/docs/webacp/terminals-on-0.9.0.patch`。
> - 第 0–8 节是 0.9.0 那一版的记录，原样保留（其中的"怎么应用""怎么扔掉"、SHA-256、测试数字都指那个补丁文件和 `e404a0f`）。
> - 移植到 0.10.4 的经过、和 0.10 的语音怎么一起工作、检查结果，在第 9 节。

给 WebACP 的作者看，由你决定这些东西要不要进核心。这里有：补丁加了什么，删了什么，为了适配 0.8 和 0.9 改了什么，安全检查，测试结果，和 GenUI 页面的差异，以及每一部分对照 DESIGN §13 的取舍。

## 0. 这份补丁是什么、基于哪个提交

- 文件：`terminals-on-0.9.0.patch`
  - SHA-256 `d4280eaaa0a4e417546529c75f4bb1f4a6c72b0501fa195ff21572f69e62d58a`。
  - 改了 13 个文件，+5345 / −336 行（`git diff --stat` 的计数），补丁文件本身 6415 行。
  - 新增一个文件：`crates/webacp-cli/src/testdata/single-page-trace.txt`（现在在 `crates/webacp-cli/assets/testdata/single-page-trace.txt`）。
- **在哪个提交上做、在哪个提交上验证**：`e404a0f`（"console: the membership card links to the user's page on sub3"）。
  - 它是 `v0.9.0`（`a22fbb4`）之后的第三个提交。
  - `a22fbb4` 到 `e404a0f` 之间，`crates/` 和 `Cargo.*` 没有任何改动，只改了 `README.md` 和 `docs/DESIGN.md`。所以设备代码就是 0.9.0。
  - 补丁在 `a22fbb4` 上也能通过 `git apply --check`，但没有在那里构建和测试过。
- 来源：`main` 工作区里没提交的那份改动（基于 0.4.0，`8104282`）。
  - 先移植到 `v0.8.0`（`311ec6a`），再变基到 `e404a0f`。
  - 中间那一版留在我的临时目录里，没有交付，也没有在全新导出上验证过。
- 版本号没改，也没写更新日志。文档里凡是旧补丁写"0.4 起"的地方，都改成了"未发布"。

### 怎么应用

```sh
git switch -c terminals e404a0f        # 或者任何以 e404a0f 为基础的分支
git apply --check /path/to/terminals-on-0.9.0.patch
git apply /path/to/terminals-on-0.9.0.patch
cargo clippy --all-targets --locked -- -D warnings && cargo test --locked
```

### 怎么扔掉

- 还没提交：`git checkout -- . && rm -r crates/webacp-cli/src/testdata`，或者 `git apply -R` 这份补丁。
- 已经在单独的分支上：删掉那个分支即可。
- 补丁不改配置格式的已有字段：只新增可选的 `park_minutes` 和 `max_parked`，没写时不会出现在 `config.toml` 里。所以不需要做任何迁移。

## 1. 补丁加了什么（每项一节，写明页面为什么需要）

### 1.1 `park_minutes`、`max_parked`

页面离开后，agent 保留多久、最多保留几个。

- 默认值：`park_minutes` 120 分钟（原来是 5 分钟），范围 1–1440；`max_parked` 8 个，范围 1–64。
- `_webacp/info.limits` 里多了 `parkSeconds` 和 `maxParked`。
- **页面为什么需要**：手机切走几分钟再回来，或者笔记本合上开会，5 分钟后进程就没了。回来时只能 `session/load`，等 agent 重放一遍，而 agent 正在干的活已经断了。

### 1.2 `_meta.webacp.context`

页面可以在内容块上标 `"_meta":{"webacp":{"context":true}}`，表示"这是页面注入的上下文，不是这个人说的话"。设备对这种块的处理：

- 不拿它当标题；
- 交接给另一个 agent 时，单独标成 `<context from="app">`；
- 后台整理记忆时不看它；
- 转给 agent 时去掉这个标记；
- 记录里保留这个标记。

**页面为什么需要**：GenUI 每段对话的第一条提示前面都有一大段 guide。没有这个标记时，三件事都会出错：

- 对话标题变成"<genui-guide>…"；
- 换 agent 时，guide 被当成"这个人说的"；
- 记忆把 guide 写进 person.md。

### 1.3 `_webacp/conversations/rename`、`titleBy`

- 对话名字存进 `index.json`，所有浏览器看到的都一样。
- `by` 取值 `person` 或 `agent`，agent 改不掉 person 起的名字。
- 默认标题跳过"开头一整段 `<名字>…</名字>`"。
- **页面为什么需要**：标题以前存在每个浏览器的 localStorage 里。换一台设备打开，看到的就是第一句话的前 80 个字。

### 1.4 多终端（PROTOCOL §3.13，DESIGN §15）

同一个应用的多个页面，共用设备上的同一个 agent 进程。

- `_webacp/attach {sessionId, label?}`：接上以后，按"记录前 `record.lines` 行 + 之后收到的消息"画出对话，不漏也不重。
- `turn_started` / `turn_ended`：告诉每个页面，这一轮是哪个页面发起的。
- **设备端排队**：`_webacp/queue`、`queue/remove`、`queue/send_now`。
- **请求只认第一个回答**：`_webacp/answered`。
- **页面工具**：由发起这一轮的页面执行，其他页面通过 `_webacp/tools/called` 照着画；标了 `x-webacp-person` 的工具，发给所有页面，先答的算。
- `_webacp/terminals`、`_webacp/detached`：慢页面积压超过 64 MB 就被放下。
- `_webacp/conversations {watch:true}` + `_webacp/conversations/changed`：侧栏同步。
- `features: ["terminals"]`，`limits.terminals`（8）、`limits.queued`（16）。

**页面为什么需要**：同一个人在电脑上说一句、在手机上说一句，要能接着聊。不靠设备的话，第二个浏览器只能把同一个会话 `session/load` 进第二个 agent 进程。结果是：

- 两个进程各说各的；
- 记录交错；
- 两边同时发，两条 `session/prompt` 会同时进 agent，ACP 没有定义这种情况会怎样；
- 权限请求只有一个页面看得到。

## 2. 从 0.4.0 版本里去掉的

- **`_webacp/speak {words, lang}`、词的时间、`features` 里的 `"speak-words"`**：整个 `speech.rs` 部分（旧补丁约 650 行）。0.7.0 已经把语音移出核心。`features` 现在只有 `["terminals"]`，测试也检查了这一点。
- **语音转写结果在终端之间镜像**：旧补丁把 `_webacp/voice/transcript` 转发给其他终端。0.7 起设备不再转写，这个通知也不存在了，所以这部分删掉（`Live::tell_others` 一并删除）。
- **目标和提议**：旧补丁里 `_webacp/goals`、`proposals` 与多终端相关的上下文，都随 0.8.0 删除了，冲突时以 0.8.0 为准。
- **旧补丁 PROTOCOL 里的说法**：3.8 的语音段落、3.13 里"`_webacp/voice/transcript` 也发给所有页面"这一句，都删了。

## 3. 为了适配 0.8 / 0.9 改了什么

### 合并本身

- `run.rs`（0.4→0.8 只加了 4 行 `secret_env`）、`record.rs`、`handoff.rs` 合并时没有冲突。
- `channel.rs` 有 7 处冲突：频道状态（0.6 的 `terms`、`push_tx` 与补丁的 `label`、`watching` 并存）、`run_loop` 的参数、`_webacp/info`、`conversations`、语音、`speak`。都是手工合的，取 0.8 的行为，再接上补丁的。
- 测试夹具的 `Config` 去掉了 speech 相关字段，加上了 `jobs`。

### 单页面收发记录

`testdata/single-page-trace.txt` 是旧补丁拿来证明"单个页面的收发一个字节都没变"的录制。

- 在 0.8.0 上重新生成后，只有 1 行变了：注入给 agent 的 `<webacp-context>` 规矩变短了，因为 0.8.0 删掉了目标循环那几条。这是 0.8.0 自己的改动，与补丁无关。
- 在 `e404a0f` 上没有任何变化。

### 语音消息（0.7）

agent 收不了的音频，0.7 起由设备存成文件，内容块换成一段说明（"saved at /tmp/webacp/voice/…"）。

- 换成说明发生在排队和转发之前。所以其他终端在 `turn_started.prompt` 里看到的，和 agent、记录里的是同一段说明，不带录音数据。
- 有测试：`a_voice_message_reaches_the_other_pages_as_the_agent_got_it`。

### 管理（0.5/0.6）

- `may_manage` 只看当前这条连接。
- 接上一个 agent，不会让页面获得管理权限：`_webacp/manage*` 仍然返回 −32001。
- 控制台（`https://webacp.dev`）接不上应用的 agent，返回 −32002。
- 控制台的 PTY 终端 `_webacp/manage/terminal/*` 与 §3.13 的"终端"无关，两份文档里都写明了，避免混淆。
- `_webacp/manage/restart` 照旧结束所有 agent。没改：这是电脑主人的操作。

### `_webacp/update`

- 旧补丁里，一个页面接在共享的 agent 上时，"其他 agent"算出来是 0，于是可以直接更新和重启，把别的页面的 agent 一起断掉。
- 现在，还有别的页面接在同一个 agent 上时返回 −32001。

### `_webacp/workspace/write`、`workspace/setup`（0.8）

- 它们只操作应用目录，不经过 agent，哪个终端发都一样。
- 写不到 `.webacp/`，所以不会弄坏记录，也不会影响接上时的 `record.lines`。
- 改过的规矩从下一个会话起生效。
- 有测试。

### `_webacp/file/read`（0.9）

- 逐个请求、按连接处理（`shared_file` 用的是这条连接自己的 `cwd`、`workspace()`、`roots`）。
- 接上的页面拿到的 `cwd`，就是这个 agent 会话的 `cwd`（`Attached.cwd`）。所以相对路径、分段读（`offset`/`length`）、拒绝存有密钥的文件（−32001），都和启动 agent 的页面一样。
- 别的应用的页面读不到这个应用的目录。
- 有测试：`an_attached_page_reads_files_as_the_page_that_started_the_agent`。

### 代码格式

0.8/0.9 的代码本来就是 rustfmt 干净的。补丁也跑过 `cargo fmt`，`cargo fmt --check` 通过。

## 4. 安全检查

检查方法：逐条对照 0.9.0 已有方法的检查，再看补丁新增的每一条路径。

### 4.1 新方法和相邻方法走同一道门

所有新增的 `_webacp/*` 方法，都在 `on_page_message` 之后才处理，和 0.9.0 的相邻方法一样：

- 账号页面没有出示许可时，一律返回 −32005；
- `require_e2e` 时，明文请求返回 −32004；
- 加密频道上的明文帧直接丢掉。

各方法按什么认应用：

- `attach`、`rename`、`conversations{watch}` 和 `conversations/read` 一样，按本连接的应用认。
- `queue/*` 只能操作本连接所在的 run（`self.run`）。

### 4.2 只能接到自己 origin 的 run（移植时新加的）

- 发现了一个 0.8/0.9 已有的问题：应用目录名由 origin 算出（`workspace::dir_name`），会撞名。
  - 例如 `http://x.com` 和 `https://http-x.com` 都得到 `http-x.com`。
  - 两个页面因此共用同一个目录和同一份对话记录。
- 旧补丁按目录名匹配 run，会把这个问题扩大到正在运行的 agent。
- 现在 `Live.scope` 存的是启动这个 run 的页面的确切 origin（程序则存 `program:<配对名>`），`attach` 比对的是它。
- 测试 `only_pages_of_the_same_origin_attach_not_of_the_same_folder_name` 同时演示了：目录仍然共用，但 agent 接不上。
- **建议你另外修 `dir_name`**（不在本补丁里）。

### 4.3 加密不降级（移植时新加的）

- 一个 run 上有过端到端加密的页面后，明文连接 `attach` 返回 −32004。
- 反过来可以：明文页面启动的 run，加密页面能接上；之后明文页面就不能再接了。
- `resume` 不受影响（同一把密钥，行为和 0.9 一样）。
- 理由：否则加密页面的 agent 说的话，会以明文经过 relay 发给另一个终端。
- 代价：关掉 e2e 的页面接不上别人加密的 run，只能自己 `session/load`。
- 测试：`a_page_that_does_not_encrypt_cannot_attach_to_an_encrypted_agent`。

### 4.4 吊销（移植时加强）

被吊销的页面：

- 立刻断开，离开 run，之后不再收到任何镜像帧（测试同时覆盖配对吊销和账号授权吊销）；
- 排着的提示直接丢掉；
- 正在跑的那一轮如果是它发起的，设备代发 `session/cancel`；
- 它如果是最后一个终端，run **结束，不再挂起**。

最后这一条改变了 0.9.0 单页面的行为：0.9.0 里被吊销页面的 agent 会挂起 5 分钟。补丁把挂起改成了 2 小时，再去等一个被吊销的页面就没有道理了。你可以不要这条。

测试：`a_revoked_page_is_let_go_at_once`、`a_revoked_page_takes_back_what_it_asked_and_the_others_go_on`、`a_revoked_page_alone_on_its_agent_ends_it`、`an_account_page_attaches_under_its_grant_and_is_let_go_when_revoked`。

已知的界限：key 被吊销时，它名下已经挂起、没有终端的 run，不会立刻结束；要等到 `park_minutes` 到期，期间只有同 origin 的可信页面能 attach。

### 4.5 镜像帧发给谁

- 镜像帧只发给 `Live.terminals` 里的终端。能进这个列表的只有三条路，都过了上面的门：`initialize`（start）、`resume`（同一把 key）、`attach`（同一 origin，并通过加密规则）。
- 每个频道各自加密，同一行发给两个终端是两份不同的密文（有测试）。

### 4.6 请求 id 改写（修了旧补丁的 bug）

- 两个页面用同一个 id 时，设备把后来的那个改写成 `webacp:t<n>:<id>`。
- 旧补丁没有检查改写后的 id 是否已经被占用：页面 A 自己发一个 id 为 `"webacp:t2:900"` 的请求，就能抢走页面 B 的回答。
- 现在改写时会避开已占用的 id，测试为 `a_page_cannot_take_the_id_the_device_gives_another_pages_request`。

### 4.7 队列不能跨 origin 用

- 跨 origin 用不了：只能操作自己所在的 run，而 run 只接同一 origin。
- 同一 origin 的页面之间按设计互相信任：任何一个都能撤回、提前别人的排队项，也能回答别人那边弹出的权限请求。它们本来就能读全部记录，也能自己 `session/load` 同一个会话。

### 4.8 上限

| 项 | 上限 |
|---|---|
| 每个 run 的终端 | 8 个 |
| 队列 | 16 条 / 16 MB |
| 每个终端的积压 | 64 MB（超过就 `detached`） |
| 挂起时的缓存 | 16 MiB |
| `max_parked` | 1–64 |
| `park_minutes` | 1–1440 |
| 名字长度 | 80 字 |

注意最坏情况下的内存：

- 单个 run 的积压可能达到 8 × 64 MB；
- 默认挂起 8 个 run × 2 小时，进程一直占着内存。

### 4.9 小的信息暴露

- 语音说明里有本机临时文件路径，其他终端也看得到。记录里本来就有这条路径。
- `tools/called` 把页面工具的参数和结果发给同应用的其他终端。

### 4.10 0.9.0 已有的问题，补丁没有扩大（建议另修）

- `_webacp/file/read` 不给存有密钥的文件，但页面工具的文件参数（`x-webacp-file`，`attach_files`）既没有做 `sensitive()` 检查，也没有做 webacp 自身目录的检查。agent 把 `.env` 当作文件参数传过去，内容就会发到页面。
- 多终端下，文件内容只发给执行这次调用的那个页面；`tools/called` 镜像的是原始参数（路径），所以补丁没有扩大这个问题。

## 5. 测试结果（全部离线，`--locked --offline`，每个工作树用自己的 `CARGO_TARGET_DIR`）

| 树 | webacp-cli | webacp-proto | clippy `--all-targets -D warnings` | fmt |
|---|---|---|---|---|
| `e404a0f` 原样 | 56 通过 | 10 通过 | — | — |
| `e404a0f` + 补丁（全新 `git archive e404a0f` 导出，`git apply` 后） | **102 通过，0 失败** | 10 通过 | 0 警告 | 干净 |
| 中间版：`311ec6a`（v0.8.0）+ 补丁 | 100 通过 | 10 通过 | 0 警告 | 干净 |

- `e404a0f` 原有的 66 个测试，补丁后全部存在、全部通过（按测试名逐个比对过）。
- 补丁后的全新导出连续跑了 6 遍，全部 102/102。
- 新增测试 46 个：
  - **从 0.4.0 补丁移植 36 个**：`channel::wire` 1、`channel::terminals` 21、`run::tests` 8、`home` 1、`workspace::record` 5。
  - **移植时新写 10 个**：
    - 语音消息镜像
    - 加密不降级
    - 按 origin 而不是按目录名 attach
    - 吊销后丢队列、取消当前轮
    - 最后一个页面被吊销时 run 结束
    - 账号授权页面的标签与吊销
    - attach 不带来管理权限、控制台接不上 app 的 run
    - 任何终端发 workspace/write 和 setup 都不影响 agent
    - attach 后的 0.9 分段读文件与密钥文件拒绝
    - 请求 id 改写防冒用
  - `the_info_says_what_the_device_can_do` 另外加了检查：`parkSeconds`、`maxParked`、`speech.engine:null`、`manage:false`、没有 `speak-words`。

**没有测试的**：

- `_webacp/update` 的新拒绝条件：写错的话测试会真的去 GitHub 下载并安装，所以只做了代码审查。
- `manage/restart` 和控制台真正开 PTY：后者会在本机起一个 shell。
- Windows：多终端测试都是 `cfg(unix)`，脚本化 agent 由 `cat` 进程充当。
- **没有运行任何真实设备、relay、agent 或浏览器**，这是按要求有意不做的。和页面的兼容性只来自读代码。

## 6. 和 GenUI 页面的差异

读的是 `src/chat/{conversation,hub,info}.ts`、`../clients/ts/connection.ts`，以及假设备 `tests/fake-relay.ts`。

总体上兼容：

- 名字、参数、结果字段、错误码都对得上，包括页面靠匹配 `/load/i` 重试的那条 −32001。这条的消息是 "That conversation is being loaded…"，能匹配上。
- 页面的门槛只看 `features.includes('terminals')`。

逐条差异：

| # | 差异 | 在哪一侧改 |
|---|---|---|
| 1 | 移植新加的 **−32004**（明文页面 attach 加密的 run）：页面不认识这个码，当作 `'failed'` 处理（`#reattach` 重试 5 次，`#revive` 退回 `session/load`）。页面默认开 e2e，平时碰不到。 | 页面：把 −32004 当 `'none'` 处理 |
| 2 | `_webacp/resume` 页面只发 `{run}`，不带 `label`。续接后设备给它的标签是空串（账号页面则用授权的 label），而页面在 initialize/resume 后靠 label 找"我是哪个终端"。 | 页面：resume 时带上 `label`（设备已支持） |
| 3 | `turn_ended.error`（agent 回了错误）页面不读：别的浏览器那一轮失败时，这里没有提示。 | 页面 |
| 4 | `following` 页面不读，而是把 attach 发出后收到的全部消息缓存起来再回放。结果等价，兼容。 | 不用改 |
| 5 | resume 结果里的 `queue`、`limits.maxParked` 页面不读；`parkSeconds`、`terminals`、`queued` 解析了但没用上。 | 不用改 |
| 6 | 排队项的 `at`、`sessionId`、`bytes`、`resource.truncated` 页面不读：只有图片的排队提示，预览是空的。 | 页面（可选） |
| 7 | `conversations/changed` 的参数页面不读，只是 300 ms 后重新拉列表。兼容。 | 不用改 |
| 8 | 语音：页面没能识别、发了 `audio` 时，其他浏览器在 `turn_started` 里看到的是设备换好的英文说明（"[The person sent a voice message instead of typing. It is saved at …]"），页面会把它当成这个人的话显示出来。0.7 之后只能这样（设备不再转写）。 | 页面：识别这段说明，显示成"语音消息" |
| 9 | 吊销后的新行为（丢队列、取消当前轮、最后一个时 run 结束）页面感觉不到：被吊销的页面会直接断开，其他页面收到的是已有的 `queue`、`terminals`、`answered` 通知。 | 不用改 |
| 10 | `#terminal` 只从 attach 的结果里拿；initialize/resume 之后，之前 attach 留下的旧编号不会清掉（页面自己的问题）。 | 页面 |
| 11 | 假设备与真设备不一致的地方：不会发 `_webacp/detached`；不会返回 −32001 "load"；不会返回 −32004；不认 `_meta.webacp.context`（标题照取第一个文本块）；`conversations/changed` 不按应用过滤；不模拟吊销、加密不降级和请求 id 改写。 | 假设备（测试覆盖缺口） |
| 12 | 设备版本号：补丁不改版本，打了补丁的设备报的是 `0.9.0`。页面的 `LATEST = '0.8.0'`，不会触发自动更新提示。页面只按 `features` 判断，版本号不影响。 | 不用改 |

没有哪一条是 0.8/0.9 逼着页面必须改的。第 1 条来自移植时新加的安全规则；第 8 条来自 0.7 去掉语音。

## 7. 对照 DESIGN §13 的核心规则逐项衡量

§13 的规则是："给核心加东西前先问：用本地 agent、或跨 agent，是不是离不开它。"§13 列出的核心里有"续接"和"应用的家（目录、对话记录、换 agent 接着聊、记忆）"。下面逐项写：哪些说得上是核心，哪些可以放在页面，放在页面的代价是什么。

### `park_minutes` / `max_parked`

- **偏核心**：属于"续接"本身，页面也做不到。
- 真正要你定的是默认值：2 小时比 5 分钟多占进程和内存，最多 8 个。
- 可以只保留这两个配置项，默认仍然是 5 分钟，让需要的人自己调。

### `_meta.webacp.context`

- **偏核心**：标题、交接给另一个 agent、记忆整理都在核心里（"应用的家"），只有核心能分清哪些是页面注入的、哪些是这个人说的。
- 替代办法：页面不把 guide 塞进提示，而是通过 `_webacp/workspace/setup` 的 rules 交给 agent（0.3.13 起就能这样做）。
- 替代的代价：GenUI 每一轮都会按界面事件、语音前言临时插入上下文，rules 只在会话开始时给一次，表达不了；而且旧记录里的 guide 仍然会被当成这个人的话。

### `conversations/rename` + `titleBy`

- **可以放在页面**。0.8 加了 `_webacp/workspace/write`，页面完全可以在自己目录里维护一个 `titles.json`。
- 代价：
  - 两个浏览器同时改名时，整文件覆盖会丢掉其中一次；
  - "agent 改不掉 person 起的名字"只能靠每个页面自觉遵守；
  - 设备从提示里取的兜底标题，还是会被 guide 污染（除非保留上一项）。
- 唯一离不开核心的部分：`prompt_title` 跳过标记块和开头 `<x>…</x>` 的规则。这条很小，属于"对话记录"。

### `conversations {watch}` / `changed`

- **可以放在页面**：页面轮询 `_webacp/conversations` 也能做到，代价是延迟和流量。
- 放在核心的理由偏弱：它只是告诉页面"变了"，不带内容。

### 共享 run（`attach` 和接上时不漏不重、`turn_started`/`ended`、`terminals`、`detached`、`answered`）

- **说得上是核心**：这是"续接"推广到多个页面，前提是 agent 进程只有一个，而进程在设备上。
- 页面替代不了：没有它，第二个浏览器只能再起一个进程，两个进程各说各的，记录交错。
- "接上时不漏不重"依赖于在同一把锁里写记录和转发，也只能在设备上做。

### 设备端队列（`queue`、`remove`、`send_now`）

- **一半是核心**。"一次只跑一轮"必须由设备保证：每个页面只看得到自己，两端同时发，两条 `session/prompt` 就会同时进 agent。
- 但"排队、预览、撤回、提前"是界面上的便利。核心最小的做法：忙时直接拒绝（−32001 busy），由页面自己重试或排队。
- 最小做法的代价：所有者想要的"排队并且显示"就要靠各个页面自己实现，而几个浏览器之间看不到彼此的队列。

### `tools/called` 镜像、`x-webacp-person`

- **偏页面**。这是界面同步，不是使用 agent 的必要条件。
- 替代办法：其他页面从 `session/update` 里的 `tool_call` / `tool_call_update`（`rawInput`、`content`）画出结果。
- 替代的代价：依赖各家 agent 的 `rawInput` 是否完整，这一点并不稳定；问题表单只能在发起这一轮的浏览器上回答。

### `features`

- 能力探测，只要加了上面任何一项，就需要它。成本很小。

### 可以只收一部分

可以只收：`park_minutes`/`max_parked`、`context` 标记（含标题规则）、共享 run 加上"忙时拒绝"。其余的（rename、watch、排队界面、tools/called、person）留给页面去做，代价按上面所写。

如果这样拆，需要改的地方：

- `run.rs` 的 `State::enqueue` 改为直接拒绝，并删掉 `queue_*`；
- `route_call` 的 person 分支和 `tools/called` 都可以删掉；
- 相应的测试和文档也要删。

补丁目前是一整份，没有拆开。

## 8. 已验证 / 未验证

- **已验证**：
  - 补丁能在全新的 `e404a0f` 导出上 `git apply`；
  - 在那份导出上 build、test、clippy、fmt 都通过（数字见第 5 节）；
  - 原有测试全部保留并通过。
- **未验证**：
  - 真实设备、真实 relay、真实 agent（Claude Code / Codex 等）下的行为；
  - 和真实 GenUI 页面联调；
  - Windows；
  - `_webacp/update` 的新拒绝条件（只做了代码审查）；
  - 在 `a22fbb4`（v0.9.0 标签）上的构建（只跑了 `git apply --check`）。

## 9. 移植到 0.10.4（`82d6da5`）

### 9.1 怎么做的

- 在 `e404a0f` 上开临时分支，`git apply --index` 补丁并提交，再回到 `terminals`（`82d6da5`）`git cherry-pick -n` 这个提交：真正的三方合并。临时分支和临时提交做完已删除。
- `e404a0f` 到 `fa06a11` 之间，`crates/webacp-cli/src` 里和补丁碰到同一个文件的只有 4 个：`channel.rs`、`home.rs`、`main.rs`、`workspace/record.rs`。
- `run.rs`、`mcp.rs`、`workspace/handoff.rs`、`workspace/memory.rs`、`workspace/mod.rs`、`testdata/single-page-trace.txt` 和补丁在 `e404a0f` 上的结果逐字节相同。
- 逐行核对过：0.10.x 在 `channel.rs` 里改的每一行都原样在合并结果里；合并结果比"补丁 + 0.10.x"多出来的非测试代码只有 `features()` 一个函数（9.5）。
- 版本号没改，没写更新日志；文档里新东西仍标"未发布"，"0.8.0 及以前是 5 分钟"改成了"0.10.4 及以前"。

### 9.2 冲突（3 个文件，5 处）

| # | 位置 | 两边各改了什么 | 怎么合的 |
|---|---|---|---|
| 1 | `channel.rs`，`_webacp/info` | 补丁加 `limits.parkSeconds/maxParked/terminals/queued`、`features`，保留 0.7 的 `speech: {engine: null}`；0.10 把 `speech` 改成 `{engine: "webacp-speech", languages}` | `limits`、`features` 用补丁的，`speech` 用 0.10 的 |
| 2 | `channel.rs`，`_webacp/*` 方法表 | 补丁把 `resume` 改成同步、加 `attach`、`queue/remove`、`queue/send_now`，保留 0.7 的 `speech/warm → {warming: false}`；0.10 加 `speech/warm`、`info`、`say`、`stop` | `resume`、`attach`、`queue/*` 用补丁的，四个语音方法用 0.10 的，0.7 那条 `warm` 不要 |
| 3 | `record.rs`，`prompt_title` 前面 | 0.10 加了 `said()`（括号里的页面说明不算话，语音消息取它的文字）；补丁改了 `prompt_title` 的注释 | 两边都留 |
| 4 | `record.rs`，`prompt_title` 函数体 | 0.10：第一个 `said()` 有结果的文本块；补丁：跳过标作上下文的块，跳过后面还有文字的"一整段 `<名字>…</名字>`" | 合成一条规则：先去掉标作上下文的块，再对每块取 `said()`，没说话的块不算；剩下的里面跳过后面还有文字的单元素块。"是不是单元素块"按原文判断（和补丁一样），标题取 `said()` 的结果 |
| 5 | `docs/PROTOCOL.md` §3.8 | 0.10 重写了整节；补丁在旧的一节末尾加了一条"几个页面时别的页面看到的是那段说明" | 整节用 0.10 的，补丁那一条按 0.10 重写成节末的一段（9.3 的决定） |

自动合并、但逐处看过的：

- `channel.rs` 的 `spawn`：页面离开时先离开 run（被吊销走 `revoke`），再 `speech.forget`，再关状态。顺序和 0.10.4 一样。
- `voice_messages`：0.10 把它改成 `async`、先在电脑上识别；补丁把"agent 收不收音频"改成从共享的 run 里读（`with_run`）。锁在 `await` 之前就放开了。
- `on_page_plain`：0.10 的 `speech/transcribe`、`speech/install` 走后台任务，位置在 `on_page_message` 的门（−32005、−32004，第 4.1 节）之后，和相邻方法一样。
- `main.rs`：`Lot::new(config.park_minutes, config.max_parked)` 和 0.10 的 `speech`、`up(…, service)` 并存。
- `home.rs`：`park_minutes`、`max_parked` 和 0.10 的 `[speech]` 并存。
- 测试夹具的 `Config` 加了 `speech`：每个测试自己的目录，什么语言都没装。

### 9.3 0.10.x 加的东西，几个页面接在一个 agent 上时怎么办

原则和补丁一样：只有改变"别的页面显示什么"的东西才镜像；单个页面的收发不变；没有请求的页面什么都收不到。0.10.x 里按连接算的东西都查过，结论是**全部保持按连接算，设备代码不需要为此改动**；改的是测试和文档。

| 0.10.x 的东西 | 几个页面时 | 理由 |
|---|---|---|
| `_webacp/speech/say`、`stop`，`_webacp/speech/audio`、`done`、`error` | 只有发 `say` 的那条连接收到声音；`stream` 的名字每条连接各一套；`stop` 只停自己的 | 朗读是页面发起的（页面把回复的文字交给设备），`speech.rs` 本来就按频道号分流。谁读出来由页面定，设备不转发、不去重 |
| `_webacp/speech/progress` | 只发给发 `install` 的页面 | 别的页面在 `_webacp/speech/info` 的 `installing` 里看得到（0.10 本来就是这样设计的） |
| `_webacp/speech/info`、`warm`、`transcribe` | 各答各的 | 和 run 无关 |
| 语音消息在电脑上识别（`audio` 块换成 `[Voice message, transcribed on this computer] …`） | 别的页面在 `turn_started.prompt`、`_webacp/queue` 里看到的是换好的文字，和 agent、记录里的一样，不带录音 | 和 0.9.0 那一版对"那段说明"的做法相同 |
| `_webacp/voice/transcript` | 只发给发这段录音的页面 | 这条通知不带是哪一轮、谁发的。GenUI 页面收到后是把文字填进"自己最近一条还没有文字的语音消息"（`conversation.ts` 的 `#voiceTranscript`），发给别的页面会填错。别的页面要的文字已经在 `turn_started.prompt` 里 |
| 页面离开时停掉它的朗读（`Speech::forget`） | 断开、被吊销时停；`_webacp/stop`、`_webacp/detached` 只是离开 agent，不停 | 和 0.10.4 一样：朗读属于连接，不属于 run |
| `_webacp/file/read` 的 `~/`（0.10.4） | 接上的页面和启动 agent 的页面答得一样 | 逐个请求、按连接处理，和 0.9 的分段读一样 |
| 标题里的 `said()` | 标题存在设备上，本来就是所有浏览器一份 | 见 9.2 第 4 条 |

要你定的（现在选的都是保守的那个）：

1. **同一条回复，两台设备会不会各读一遍。** 现在设备不管：谁发 `say` 谁听。建议页面只在自己发起的那一轮读（`mine: true`，或单独用着 agent）。另一种做法是设备拒绝非驱动方的 `say`，但 `say` 和 run 无关（页面可以读任何文字），所以没做。
2. **`_webacp/voice/transcript` 要不要镜像。** 0.4 的补丁镜像过。要镜像的话得带上 `from` 和是哪一轮，页面也得改；现在不镜像。
3. **识别期间这条连接是停住的。** 0.10.4 在这条连接的任务里等识别结果（一段录音最长等 120 秒，两种识别模型都装了时可能识别两次）。共享 run 时，agent 的输出照常送到其他页面，但这个页面自己的（包括轮到它执行的页面工具调用）要等识别完；期间积压超过 64 MB 会被 `detached`。几个页面同时发时，先后按识别完的时间算。要改就得把识别挪到后台任务里，这会改变 0.10.4 单页面的时序，所以没动。
4. **`_webacp/stop`、`detached` 之后朗读不停。** 和 0.10.4 一致；如果你认为"离开 agent"也该停朗读，是一行改动。

### 9.4 和 0.9.0 那一版在行为上的差别

只有 0.10.x 带来的这些，没有别的：

1. `_webacp/info.speech` 是 0.10 的 `{"engine":"webacp-speech","languages":[…]}`，不再是 `{"engine":null}`。
2. `_webacp/speech/warm` 是 0.10 的（真的预热），另有 0.10 的 `info`、`say`、`stop`、`transcribe`、`install`。
3. 电脑上装了识别、录音是 WAV 时，别的页面在 `turn_started.prompt` 里看到的是识别出的文字，不是"存成了文件"的那段说明；发录音的页面另外收到 `_webacp/voice/transcript`。没装时和 0.9.0 那一版一样。
4. 标题：括号里的页面说明不当标题，语音消息取它的文字（9.2 第 4 条）。标作上下文的块、开头的单元素块照旧跳过。
5. `_webacp/file/read` 认 `~/`。
6. `features` 由函数给出（9.5），值仍是 `["terminals"]`；测试从"等于 `["terminals"]`"改成"包含 `terminals`、不含 `speak-words`"，方便以后加别的。

第 2 节说"`_webacp/voice/transcript` 这个通知也不存在了"，在 0.10 上不再成立：通知回来了，只是不镜像。第 4.9 节的"语音说明里有本机临时文件路径"只在没装识别时还适用。

### 9.5 `features` 和章节号

- `features`：`channel.rs` 里的 `fn features() -> Vec<&'static str>`（在 `mode_allowed` 前面），现在只有 `"terminals"`。`tasks-push` 分支（没合并）在同一个文件里有 `fn features(tasks: bool)`，给 `"tasks"`、`"push"`；合并时把两个函数并成一个即可。这个分支不依赖它。
- 章节号：补丁用的 PROTOCOL §3.13、DESIGN §15 在 `82d6da5` 上都空着（0.10.x 加的是 DESIGN §18，重写的是 PROTOCOL §3.8；DESIGN 从 14 直接到 16），所以没有改号。`tasks-push` 分支也用了 PROTOCOL §3.13、§3.14 和 DESIGN §19：两个分支都合并时 PROTOCOL §3.13 会撞，要有一个改号。

### 9.6 单页面收发记录

- `testdata/single-page-trace.txt` 没有重新生成，就是补丁里那一份（SHA-256 `c5346a71cae99fd9493a16a9993b9d84231207c6a381f9167959ab9bfa4a2ed3`，39 行）。
- 在 `82d6da5` + 移植上用 `WEBACP_TRACE_OUT` 重新录了一份，和 0.9.0 那份 `diff` 结果是空的：**一行都没变**。0.10.x 没有改这段流程里的任何东西（它改的 `_webacp/info`、语音方法、`~/` 不在这段记录里）。
- 这段记录不包括语音方法。那一部分靠 9.1 的逐行核对（0.10.x 的行原样都在）和 9.7 的端到端检查。

### 9.7 检查

全部在工作树里跑，`WEBACP_HOME` 指向临时目录，`target/` 在工作树里。

| 树 | `cargo fmt --check` | `cargo clippy --all-targets --locked -- -D warnings` | `cargo test --locked` |
|---|---|---|---|
| `82d6da5` 原样（基线） | 干净 | 0 警告 | webacp-cli 57 通过，webacp-proto 10 通过 |
| `82d6da5` + 移植 | 干净 | 0 警告 | webacp-cli **105 通过，0 失败**，webacp-proto 10 通过 |

- 最后连续跑了 3 遍 `cargo test --locked`，每遍都是 105 + 10，没有见到不稳定的测试。
- 基线的 67 个测试在移植后全部存在、全部通过（按测试名逐个比对）。
- 新增 48 个：补丁原有的 46 个，加这次新写的 2 个：
  - `what_a_page_has_read_aloud_only_that_page_hears`：两个页面接在一个 agent 上，A 朗读，B 只收到 agent 的话；两边用同一个 `stream` 名字互不相干；A `stop`、A 离开都只停 A 的。
  - `a_voice_message_heard_here_is_told_to_the_page_that_sent_it`：装了识别时，agent 等文字；`_webacp/voice/transcript` 只到 A；B 的 `turn_started.prompt`、记录、标题都是识别出的文字。
- 改了 3 个已有测试：`the_info_says_what_the_device_can_do`（9.4 第 1、6 条）、`an_attached_page_reads_files_as_the_page_that_started_the_agent`（加 `~/`）、`titles_come_from_the_persons_words`（加 `said()` 和上下文标记的组合）。
- 这两个新测试里，语音程序由测试扮演（`speech.rs` 里 `#[cfg(test)]` 的 `Speech::played`、`program_says`，和 `run::scripted` 扮演 agent 是一个办法）：不启动 `webacp-speech`，不装模型。

端到端（补丁本身没有 `tests/e2e/` 下的测试；这些是这次另外做的，脚本不在树里）：

- 本地 relay（预先构建好的 worker，`wrangler dev --port 8798`），真的 `target/debug/webacp up`，agent 是 `tests/e2e/fake-agent.mjs`（真的子进程，流式回复）；`config.toml` 里 `[speech] auto = false`、`[memory] enabled = false`、`auto_update = false`、`park_minutes = 1`。
- 两个浏览器密钥配同一个 origin，一个配别的 origin，共 48 项检查，跑了 5 遍，每遍全过：
  - 单个页面：除了 `session/update` 和回答，什么通知都没有；标作上下文的块不当标题。
  - 第二个浏览器 `attach`，别的应用 `attach` 得 −32002；读得到之前的记录。
  - 一端在跑时另一端发：排队、`_webacp/queue`、两轮的 `turn_started`（`mine` 各自正确）、两条回答各回各的、agent 按顺序一次一条。
  - `conversations/changed`；`speech/say`（没装，−32002）、`speech/info`、`file/read`（相对路径和 `~/`）都只答请求的页面。
  - 语音消息（没装识别）：另一端看到说明，没有录音。
  - `_webacp/stop` 在还有别的页面时只是离开；最后一个页面走后 agent 等续接（`info.parked` 只有启动它的密钥看得到），同应用的页面都能再 `attach`；都 `stop` 后进程结束；`webacp up` 收到 SIGINT 后没有留下 agent 进程；日志里没有 panic。
- `tests/e2e/files.mjs`（端口改成 8798、加了上面那几行配置的副本）：17 项全过。

上面那份两个页面的脚本后来整理成了 `tests/e2e/terminals.mjs`（参数和其他端到端测试一样，relay 地址读 `WEBACP_E2E_RELAY`），随这个分支提交；整理后又对本地 relay 跑了两遍，48 项全过。它没有覆盖“几个页面里一个回答了问题”和页面工具的镜像，这两样只有单元测试。

### 9.8 没有验证的

- 真实的 agent（Claude Code、Codex 等）、真实的 GenUI 页面和浏览器、公共 relay。
- 真的语音程序和模型：几个页面时真的朗读出声、真的识别，没有跑过（单元测试里语音程序是扮演的，端到端里没装语言）。`tests/e2e/speech.mjs` 需要装好的模型，没跑。
- `tests/e2e/` 里其他脚本（`sessions`、`workspaces`、`app-data` 需要真实 agent；`pairing`、`app-setup`、`manage`、`account` 没跑）。
- Windows（多终端测试都是 `cfg(unix)`）。
- `_webacp/update` 的拒绝条件、`manage/restart`：和第 5 节一样，只做了代码审查。
- 和 `tasks-push`、`program-keys` 分支合并后的结果。

### 9.9 GenUI 页面要知道的

这次移植没有逼页面改协议：方法名、参数、错误码都和 0.9.0 那一版一样，`features` 里仍有 `"terminals"`。第 6 节的表仍然适用，下面是 0.10 带来的补充（页面没有改，只列出来）：

| # | 事情 | 在哪一侧 |
|---|---|---|
| 13 | `src/chat/record.ts` 的 `VOICE_NOTE` 认的是 0.4–0.6 的格式（`[Voice message, transcribed on this computer: «…»]`）。0.10 的格式是 `[Voice message, transcribed on this computer] …`（没听到话时是 `[The person sent a voice message; no speech was heard in it.]`，`VOICE_UNHEARD` 也不认）。装了识别的电脑上，另一个浏览器发的语音消息在 `turn_started.prompt`、排队预览和记录里会带着这个前缀显示。替代第 6 节第 8 条。 | 页面：两种格式都认（设备的 `record::said` 是参照） |
| 14 | `_webacp/voice/transcript` 只发给发录音的页面（9.3）。页面的 `#voiceTranscript` 正是按"自己的那条"处理的，不用改；别的浏览器的文字从 `turn_started.prompt` 取（见上一条）。 | 不用改 |
| 15 | 朗读（`_webacp/speech/say`）由页面决定谁读。页面应当只读自己发起的那一轮（`turn_started.mine`），照着显示的那一端不读。页面现在是不是这样，没有核对。 | 页面：核对 |
| 16 | `LATEST = '0.9.0'`，设备报 `0.10.4`。页面只按 `features` 判断，不影响。 | 不用改 |
