# 浏览器客户端与 GenUI 回归清单

基线 `4b4d4d1`。单测用 `bun test -t` 定位。设置弹窗在 `genui` 下运行 `bun run test:browser chat-ui`。客户端测试在 `clients/ts`，GenUI 测试在 `genui/tests`。模拟设备使用独立的加密实现。

| 提交与缺陷 | 用例 | 必须保持的行为与边界 |
| --- | --- | --- |
| `4b4d4d1` 旧决定覆盖已变更的文件 | `workspace writes carry exact text and optional digest; a conflict reaches the caller once` | 加密 RPC 保留空格、中文、CRLF 和可选的 `ifSha256`。原样传回 `written:false`，不自动重试。无摘要写仍兼容。此提交改在设备端和 Web，客户端用例只验证传输，无法证明磁盘原子性或调用方检查了能力。 |
| `952cbc5` 配对可能无限等待，取消后晚到的批准仍生效 | `only failed polls get two retries; success resets the count and POST fails immediately`、`an approval already in flight is ignored after cancel`、`an approval already in flight is ignored after expire` | 只容忍连续两次临时轮询失败。有效期取设备给出的较早时间与本地十分钟上限。即使响应已缓冲，取消或过期后也不添加设备。 |
| `952cbc5` 非规范参数进入安装命令 | `invalid relay data never reaches a terminal command` | 配对码必须是规范字符和长度。拒绝带凭据、空格、非法端口或查询串的地址。测试只生成命令，不执行安装。 |
| `952cbc5` 多字节帧越界或加密发送中断后继续排队 | `a message too large to send is refused before it goes`、`a write failure closes the channel and rejects every outstanding request` | 按序列化后的 UTF-8 字节计量并预留封装开销。请求编码失败不占帧号，后续请求可用。通知无法编码或写套接字失败则关连接，拒绝待答请求。 |
| `ee61bdc` 较早的结果覆盖本地已读标记 | `late task replies cannot undo seen; a new run of the same task stays unread` | 已读标记按设备、任务和结束时间匹配。原修复覆盖列表和通知。本轮在延迟的 `tasks/put` 上先复现 `seen=false`，再让保存结果沿用同一判断。下一次运行仍未读。标记仅在本页有效。 |
| `abdbd7c`、`49ef73c` 配对检查与设备身份脱节 | `a relay that changes the computer after the check, or approves another one, ends the pairing` | 承诺后才揭示随机数，检查后公钥和设备身份不能更换。未经检查的旧设备批准不能跳过核对。 |
| `0a3aa0f` 设备公钥缺失或错配 | `an approved device is kept only with its own key: none, or another device's, is refused` | 批准记录必须带能匹配设备 ID 的公钥。GenUI 小组件的嵌入隔离另由 `browser-widget.ts` 的 `embedding: widget.html boots only sandboxed and only for this origin; a nonce from the embedder is not enough` 覆盖，普通单测不验证浏览器隔离。 |
| `8b10304` 加密失败被误报为升级提示 | `no answer to the offer: encryption failed, never plaintext`、`§2.4: the relay close codes, then the page-local ones` | 握手超时不降级。页端加密失败为 4095，4005 仅表示中继要求升级。 |
| `79fa3ca` 语音记录被当作普通文字 | `a prompt: guide first (old pages) or last, an event with its label line, context, attachments, voice` | 兼容旧格式和 0.10 多行转录、未听见语音的提示。正文引用标签仍是普通文字。 |
| `79fa3ca` 设置弹窗的 Programs 迟到，挤走指针下的 Advanced | Chrome `browser-chat-ui.ts` 的 `settings: Programs is ready at first display` 和 `settings: Programs times out` | 短等待后首次显示就有完整内容。超过 400 毫秒时先开放设置，内容补齐后已可见的 Advanced 位移不超过 1 像素，原坐标仍能展开。本轮在超时分支复现约 92 像素位移。控制加载完成时机，验证真实布局和坐标命中，未模拟公网下载。 |
| `9c7538f` 模拟 DOM 污染其他测试文件 | `the sign-in screen does not say "Sandbox" (the product does)` | 同一用例创建两份模拟 DOM。账户与启动套件逆序清理，每次结束都检查全局 document 已恢复，消除对测试文件顺序的依赖。 |

Web 和 GenUI 的语音授权策略独立。`952cbc5` 改的是 Web。GenUI 保留 `a voice conversation (a device that transcribes, before 0.7) allows once automatically, never "always"` 的兼容行为。

## 改名与历史合并

- `chat-terminals.test.ts` 的 `a delayed rename probe` 暂停第一次写入，固定时钟并将标题从 Z 改到 A。旧设备延迟回复 `-32601` 时只收到 Z。支持改名的设备依次收到 Z 和 A。两者本地最终标题都是 A。Web 的 `chat-lifecycle.test.mjs` 以 `two renames in one millisecond` 验证同一毫秒内第二次编辑也能胜出。
- `chat-history.test.ts` 的 `a stronger title cannot discard` 用三个时间相同的副本验证合并。手动标题胜出，记录路径、分段信息仍然保留，旧段不会以独立会话出现。`a recorded task keeps its badge` 验证除任务字段外一致的两个副本，无论合并顺序都保留任务标记。

## 设备切换和长回复

- `chat-hub.test.ts` 的 `switching computers never sends queued title reads` 延迟 A 的第一次读取，切换到 B。修复前 B 收到 A 的第三个旧 ID。现在每个标题队列只属于创建时的设备与连接。每次异步读取后复核连接，失效队列也不能删除后来的队列。
- `browser-chat-ui.ts` 的 `scrolling a streaming reply` 让回复在跳转后继续增长，接着手动上翻再增长。程序滚动的事件晚于内容变化时，按实际设置过的位置判断。跟随取决于布局变化，上翻时不抢位置。按钮消失后焦点交回滚动区。该检查覆盖 Chrome 的调度顺序。
- 同页 `queue: a message while busy` 和 `voice-run.ts` 的 `while a reply streams` 检查输入后仍有停止按钮，点击排队才提交草稿。输入法确认、Shift+Enter、Alt+Enter 不触发发送。停止当前回复不会清空正在写的内容。
- `qr-scan.test.ts` 的 `a decode must still fit the budget` 将每次解码定为 120 ms，预算 400 ms，页面让出执行权耗时 200 ms。旧版在 320 ms 时启动第二次解码，结束时达 440 ms。现在恢复后再次检查成本。首轮保证尝试，正在执行的同步解码仍可能超时。
- `chat-items.test.ts` 的 `the 1 MiB cap` 将 31 次调用的时钟固定。第 30 次未被限速，第 31 次被限速，整整 1,000 ms 后窗口可用。消除了慢机器将这一组请求摊到两秒的反例。

## GenUI 语音

在 `genui/` 下运行 `bun test tests/voice.test.ts tests/device-call.test.ts tests/voice-speaker.test.ts`，再分别运行 `bun tests/voice-run.ts`、`bun tests/views-run.ts`、`bun tests/voice-read-run.ts`。浏览器使用 Chrome 生成的测试音轨和模拟设备。

| 不变量和边界 | 证明思路或可复现反例 |
| --- | --- |
| 请求权限时退出不会开始通话 | 停止使本次启动失效。加载后先检查是否仍有效，授权迟到则关闭流。`leaving a voice conversation while the chunk loads`、`cancelling during microphone permission` 和浏览器 `cancel while waiting for microphone access` 覆盖三个位置 |
| 挂断与启动跨越同一个异步等待时，设备不能留下孤立通话 | `ending during session preparation` 在发送前取消，设备没有请求。`ending during call startup` 在已请求后取消，只挂断一次，重试仍保留引导 |
| 启动中或被拒后不代答权限 | `a pending permission stays unanswered` 延迟并拒绝麦克风。通话有效时沿用 GenUI 的一次性许可逻辑，静音仍属于通话。界面展示该规则。挂断并打字会退出通话，普通 Web Demo 有独立策略 |
| 静音不外送零碎音频，解除静音不拼接上一次的半帧 | `muting drops the unsent half-frame` 及 `muting releases a ducked reply` 断言缓冲清空、音量归零、迟到的听见通知无效。静音与挂断的差异是前者保持通话，后者释放设备 |
| 断线时释放麦克风和播放资源。旧录音不能发给新会话 | `losing the connection releases both devices`、`a turn still being converted`、`a synchronous worklet failure`。重连不会主动打开麦克风，需再次点按 |
| 录音的播放地址随消息与会话释放 | `chat-hub.test.ts` 的 `voice playback URLs live until` 使用真实 Blob。移除队列中的语音后应无法再读取它，已发送消息仍可以播放。清空会话再释放这段录音。旧版移除后仍可读出队列里的音频 |
| 录音要随原会话结束 | `switching computers drops`、`opening history in an empty conversation`、`reset during voice message conversion` 分别在录音中、等待授权、转换中切换。修复前，换电脑和重置各使新会话收到一条旧录音。模拟双设备检查发送次数与麦克风关闭 |
| 放弃或不足半秒的录音及时释放 | `releases the unused recording URL` 用 Bun 的 Blob 注册表验证，取消转换中的消息、过短消息和过短通话片段均无残留，也不发送 |
| 新回复开始时重新识别回声，允许随后真正的抢话 | `each new reply gets its own echo grace period` 用模拟时钟重放第二段音量增大的回声。修复前会误打断，修复后不会压低音量，随后更响的人声仍能打断 |
| 停止后不能朗读旧句或弹出旧错误 | `stop while voices load` 和 `a failure after stop` 用模拟语音引擎控制音色加载、本地重试和设备合成失败的时序。新句仍能正常开播 |
| 合成结束不代表声音播完 | `speaking tracks audible PCM` 让最后一段在合成结束后继续播放。播放状态跟随播放器，打断后立即清除。模拟时钟不能证明扬声器的物理输出 |
| 同一次按下与抬起应落在同一控件上 | `views-run.ts` 采样音量变化时的 DOM 身份。`voice-run.ts` 以真实按住和释放验证取消、重试、退出并打字、焦点、16 kHz 单声道 WAV 和轨道释放。在中英文及窄屏测试状态文字、输入电平、静音和挂断 |

### 长回复朗读

以下以 `5a94c28` 为对照，在 `genui/` 运行 `bun test tests/voice-align.test.ts tests/voice-speaker.test.ts` 和 `bun tests/voice-read-run.ts`。计数限定在所测步骤，Chrome 使用静音的合成音轨。

- `a tap near the end` 在同一段落放 256 句、256 个文本节点，点最后一句。原先每句都重找节点，访问 65,536 次。现在同一段落查一次，访问 256 次。Chrome 的 `tap the first Chinese character` 在暂停时点“招呼。你”的“你”，旧版从上一句恢复，现在只念目标词，保持暂停。调整倍速后当前音轨也应按 1.25 倍速继续。
- `jumping into a long list` 载入 5,000 条已切句且带语言标签的内容，跳到最后一句，浏览器语音的分词调用从 5,000 次降到 1 次。首次从 DOM 提取句子另计。逐词进度直接使用当前播放位置。`once the gist is full` 模拟摘要已满又绘制 100 次，播放列表读取视图从 102 次降到 1 次。点读和失效的高亮范围仍可重新解析视图。
- `pause while waiting` 在流式回复首句就绪前暂停。后续句子继续排队，直到主动播放。`resuming from a word` 在第三个词暂停再继续，进度不重复上报开头两个词。`a late view cannot restart` 先直接停止播放器再挂载迟到的消息，旧版重新进入加载状态，现应保持空闲。
- `a tool before the view arrives` 检查首段尚未挂载时工具分隔的两段话都能进入列表。`only skipped blocks` 检查只有代码的回复不会留下空播放器。

## 长记录回放

`only a turn boundary after the last tool update stops an unfinished call` 检查最后一次工具更新前后的提示、轮次结束和迟到更新。过期规则另由 `a record still being written: its last call keeps running; an old one is stopped; garbage is skipped` 验证。原先每个未结束调用都复制并扫描后续记录。改为只在有未结束调用时从末尾往前检查，所有调用共用一个只向前移动的游标。每次跳过的记录都已确定不是轮次边界，该判断总成本由最坏 O(行数 × 调用数) 降为 O(行数 + 调用数)。

在 `genui` 下运行 `bun tests/perf-record.ts`。工作量、基线对比和测量边界见[回归总表](REGRESSIONS.md)。`unfinished calls share one backwards scan` 约束无结束回报时的行访问次数。

从仓库根目录执行 `bun test clients/ts`、`genui/node_modules/.bin/tsc -p clients/ts`、`(cd genui && bun run typecheck && bun test)`。

## 录音操作与浏览器测试

- `voice-run.ts` 用键盘启动语音消息。输入控件切换到等待授权、录制和转换时沿用取消按钮。录音不足半秒时发送不可用，达到门槛后可用 Tab 选中发送，Esc 取消后焦点回到麦克风。鼠标点录音后等待授权时也可按 Esc，中途放弃后迟到的授权立即释放。旧版的发送按钮一开始就可用，但引擎会丢弃短录音。最终时长仍以解码的音频为准。
- 在 Chrome 中挂起 WAV 解码，点击发送后按 Esc，确认麦克风轨道马上归零。恢复解码后设备收到的提示数不增加。手机中文浅色用例还在 320 像素视口内检查应用高度和实际挂断位置，按下和释放后再确认轨道归零。
- `views-run.ts --only 'folder picker (keys)'` 和 `--only 'cached listing shows'` 单独运行也要进入相同的起始目录。旧脚本依赖先前鼠标用例留下的选择，单独跑时 Backspace 返回的父目录不对。现在筛选跳过前置用例时，通过真实点击选中同一目录。
