# Web 与最小示例回归清单

基线为 `4b4d4d1`。路径相对 `web/tests/`，引号内为用例名或可搜索的断言片段。**单测**执行真实模块或示例脚本，替换外部依赖。**浏览器**使用 Chrome，允许模拟接口。**联调**还需本地中继和 CLI，代理为测试替身。级别说明每项测试能提供的证据，实际通过情况以对应运行记录为准。

| 提交与缺陷 | 行为证据 | 跨模块不变量与边界 |
| --- | --- | --- |
| `563786a` 刷新后回到另一标签页的对话，后台预热重复提示代理上限 | 单测 `unit/chat-lifecycle.test.mjs` 的 `a refreshed tab restores`、`a new tab restores` 和 `background starts report` | 模拟两个存储指针冲突。本标签有指针时优先使用，缺失时读取最近会话。仅查看不接管挂起代理。模拟 0、9,999、10,001 毫秒三次预热，只有首尾两次提示。 |
| `2dc8b44` 相对文件名被当成站点网址 | `unit/markdown.test.mjs` 的 `inline code that may name a file`、`line numbers after a path` 和 `e2e/files.mjs` 的 `a relative link opens the file` | 文件链接由查看器打开。覆盖相对路径、空格、非拉丁字符和行号。 |
| `4b4d4d1` 旧提案决定可能覆盖编辑后的正文 | 联调 `e2e/demo.mjs` 的 `a collapsed review mounts neither`、`an edit requires reopening`、`answering the current version` | 侧栏按审阅文本标识提案。折叠时不挂载正文和按钮，修改后须重新展开。拒绝旧决定后磁盘内容不变，接受新决定只改标题区状态，保留 CRLF。单个浏览器场景不证明并发写入的原子性。 |
| `4b4d4d1` 设置弹窗焦点跑到页面或浏览器工具栏 | 浏览器 `e2e/first-load.mjs` 的 `assertFocused`、`assertDismissed` | 懒加载后先聚焦关闭按钮。Tab 和 Shift+Tab 在可用控件间循环，Escape、关闭按钮和遮罩都返焦。覆盖 320px 宽的 Chrome，未覆盖系统读屏器。 |
| `952cbc5` 授权晚于扫码关闭，识别结果仍可触发配对 | 浏览器 `e2e/first-load.mjs` 的 `a late QR result cannot restart pairing` | 关闭后交付摄像头流和有效邀请，轨道、位图各释放一次，配对入口仍可见。模拟权限和解码，只验证生命周期。 |
| 本轮复现拍照卡片连点重复申请、取消后摄像头仍占用 | Chrome `unit/share-tree.test.mjs` 的 `camera and microphone requests stay single` | 连点只申请一次。拒绝后能重试，取消预览立即停止，卡片拒绝或卸载后迟到的流只停止一次。也验证录音卸载、语音挂断后的迟到授权。使用模拟媒体轨道，未访问真实设备。 |
| `952cbc5` 键盘或语音模式替用户回答授权 | 单测 `unit/permissions.test.mjs` 的 `voice never chooses`、`expiry and remote answers`；联调 `e2e/demo.mjs` 的 `modal and repeated keystrokes` | 语音只改变输入方式。输入框、弹窗、按键重复均不能代答，过期卡片不得回答复用的请求 ID。此处限 Web Demo。 |
| `952cbc5`、`9b52fb5` 录音启动失败或断开后音频仍占用资源 | 单测 `unit/voice.test.mjs` 的 `microphone setup failure`、`disposing speech`、`a late speech failure` | 麦克风与音频上下文一起释放。设备完成合成时本地可能还有排队音频，退出时要一起停止。旧请求失败不能终止同 ID 的新朗读。模拟 Web Audio，未测真实音质。 |
| `9e62fd7` 静音时环境噪声打断朗读，`31271ea` 重播使用不同声音 | 联调 `e2e/voice-device.mjs` 的 `noise while muted` 和 `the reply read again sounds as it did` | 录音后才模拟高电平，静音时不应停止正在播放的音源。重播比较样本数和带容差的校验和。需语音程序及对应模型，校验和无法证明逐样本相同。 |
| `952cbc5` 取消或切换中继后仍收到批准 | 单测 `unit/pairing.test.mjs` 的 `a late status response` 和 `unit/minimal-example.test.mjs` 的 `switching relay during approval` | 取消要中止轮询，并在收到响应后再确认所属尝试。迟到的批准不能持久化，也不能点亮连接按钮。示例测试缩短轮询间隔，不验证实际等待秒数。 |
| `952cbc5` Web 已等事务提交，独立示例仍把请求成功当作提交成功 | 单测 `unit/pairing.test.mjs` 的 `a pairing write waits`、`unit/minimal-example.test.mjs` 的 `an aborted pairing commit` 和 `an aborted Forget` | 在基线上复现了示例误报。本轮对齐 IndexedDB 读写和删除。只有事务完成才确认结果，中止须提示并关闭连接。共用的 `unit/pairing-store.mjs` 模拟请求成功后再中止，未模拟浏览器真实配额。 |
| 本轮复现会话写入请求成功后事务中止未报告 | 单测 `unit/chat-lifecycle.test.mjs` 的 `a transcript write warns` | 配对与会话各用独立数据库，共用等待事务完成的逻辑。模拟提交中止，会话保存记录一次警告、关闭连接，聊天继续。 |
| `952cbc5` 大消息、重叠权限、忘记设备后连接仍可用 | 单测 `unit/minimal-example.test.mjs` 的 `large messages, overlapping permissions`；联调 `e2e/minimal.mjs` 的 `encrypted 160,000-character prompt`、`local CLI revoke` | 160,000 字符提示可加密发送，权限卡依次展示。忘记只清本页，撤销由设备断开另一标签。该样本未覆盖最大帧边界。 |
| `abdbd7c`、`0a3aa0f` 配对检查与最终设备身份脱节 | 单测 `unit/minimal-example.test.mjs` 的 `commit, then reveal`、`a relay that changes the computer`，`unit/webacp.test.mjs` 的 `once encrypted` | 先承诺再揭示，两端核对同一设备，未核对或换钥不能保存。握手后明文业务消息无效，中继状态通知仍可处理。测试不替代人工核对数字。 |
| `0a3aa0f` 邀请中的中继污染站点设置或文件查看器连接 | 单测 `unit/pairing.test.mjs` 的 `a join link naming another relay`、`unit/file-viewer.test.mjs` 的 `the viewer opens an invited computer` | 同意前不接触外部中继。同意后文件查看器沿用设备专属中继，不附站点钱包令牌，缺公钥时不开连接。使用真实 WebCrypto 和模拟套接字。 |
| `a22fbb4`、`b9f3ce4`、`0a3aa0f` 文件预览与站点脚本隔离 | 单测 `unit/file-viewer.test.mjs` 的 `file links keep paths`；浏览器 `unit/preview-clean.test.mjs` 的 `a meta refresh`、`XML that does not parse` | 路径在 URL 片段内。主站把 HTML、SVG、XML 当文本或下载，预览清理跳转并拒绝损坏的 XML。真实跨源部署另见 `e2e/files.mjs`。 |
| `4c50631` 每个文本块到达都重画整条回复，`f4ae1eb` 挂载已完成的回复仍调度一帧 | 单测 `unit/frame.test.mjs` 的 `a streaming reply shows`、`unit/markdown-stream.test.mjs` 的 `the blocks before the changed tail` | 静态回复首次显示无需帧回调。流式更新同一帧只保留一个回调，显示最后的文本，卸载时取消。已稳定的 Markdown 块复用。模拟帧调度可测次数，不能推断真实帧率。 |
| `f4ae1eb` 多段对话中相同工具编号覆盖旧记录 | 单测 `unit/chat-lifecycle.test.mjs` 的 `reused tool ids stay separate` | 两段历史各分两页，续聊后沿用同一工具编号。旧版只剩最后一行，修复后保留三行，同一段下一页的结果仍能更新本段。真实 Chat，模拟分页与代理。 |
| `f4ae1eb` 历史回复逐张查图，折叠的工具提前格式化输入 | 单测 `unit/turns.test.mjs` 的 `placed figures read a transcript once`，Chrome `unit/share-tree.test.mjs` 的 `collapsed tools do not serialize` | 200 个图形和小组件依次查找，读取类型次数从 40,133 降到 200。重复编号取首项，切换记录后不串图。工具展开后仍显示输入及增删行。计数不代表页面耗时。 |
| `d6f421e` 拆分后的恢复逻辑把 Svelte 代理与原对象比较，缺少本地副本时历史会话显示为空 | 单测 `unit/chat-lifecycle.test.mjs` 的 `opening history without a kept transcript`、`a replacement restore`、`Chat forwards shared fields` | 基线上复现了请求次数为零。本轮改为比较写入后读出的代理，只有当前恢复操作可调用 `session/load`，同一会话的新恢复也会使旧请求失效。真实 Hub、Chat 和 Lifecycle 验证共享字段跨对话可见、工具图表归属原对话。模拟存储和 RPC，未启动代理进程。 |
| `ad55ed6` 切换共享位置后目录树停在错误的滚动位置 | 浏览器 `unit/share-tree.test.mjs` 的 `jumping places clears selection` 和 `the picker filters` | 筛选保留匹配行及祖先，隐藏位置栏。先选中旧目录并滚到底，待第二个根目录返回后旧树折叠、选择清空，目标行完整可见且与树顶对齐。共用导航后验证回车打开目录、从共享返回后选择最近目录。真实组件与滚动布局，模拟双根目录和延迟列表，未执行共享。 |
| `aa7dc47` 设备重启后首条消息发送失败 | 单测 `unit/chat-lifecycle.test.mjs` 的 `No agent is running reopens the same session` | 更新中先等待。首次发送报代理已退出时加载原会话，原样重发一次。回放不重复显示用户消息，第二次失败只报错。模拟 RPC，未重启设备。 |
| `f8e7edf` 预启动与首发重叠，通道已有代理，`acadad1` 未传进程工作目录 | 单测 `unit/chat-lifecycle.test.mjs` 的 `a channel already running an agent` | 预启动和首发共用一次启动流程。冲突后停止旧代理，按原代理和工作目录仅重试一次初始化。再次冲突则不建会话、不发消息。核对 RPC 参数，未检查真实进程目录。 |
| `9997acd` 后台更新失败打断对话 | 单测 `unit/chat-lifecycle.test.mjs` 的 `a failed background update is quiet` | 同一更新错误自动触发时只记日志，主动请求时显示含设备名与原因的错误。走真实加密握手与模拟套接字，未升级设备。 |
| `27b9a3f` 浏览器端 Forma 求值失败时抛错，调用方收不到构建报告 | 单测 `unit/forma.test.mjs` 的 `a failed Forma evaluation` | 求值抛错和引擎返回失败都生成失败报告，跳过导出并释放会话。修正后复用引擎、重建会话。模拟引擎，未对比 WASM 与 CLI 产物。 |
| 混合历史中某个标题为 null，侧栏格式化时抛错。旧标签页也能重新广播坏记录 | 单测 `unit/chat-lifecycle.test.mjs` 中的 `mixed history keeps valid legacy`、`an older tab cannot broadcast` 及 `unit/history-sync.test.mjs` 的 `generic history` | 磁盘和广播入口逐行过滤，保留可读的旧会话和用户标题。泛型同步仍接受没有聊天字段的条目 |
| Web 自定义代理名为 `constructor` 时安装提示为空 | `unit/chat-lifecycle.test.mjs` 的 `the demo still offers Cursor`、GenUI `chat-hub.test.ts` 的 `installing guides` | 自定义代理展示命令。Web 保留 Cursor 专用指引，GenUI 仍展示通用提示。仅检查提示内容。 |
| 共用历史同步后仍需保留各端的订阅语义，GenUI 禁用存储时写入曾抛错 | `unit/history-sync.test.mjs` 的 `watch merges`、GenUI `chat-history.test.ts` 的 `watch reloads`、`history still merges in memory` | Web 重订阅合并缓存，本地更新不重复通知。GenUI 重订阅读取存储，本地通知隔离监听器异常。模拟读写均拒绝，验证当前页面连续两次更新。 |
| `c53c5aa` 说话人分离后重复转录，`3a4c1bd` 每段都出现复制和朗读，`f8e7edf` 桌面误显手机加号 | Chrome `unit/share-tree.test.mjs` 的 `a voice transcript appears once` | 用真实 Thread、Composer 和语音气泡，核对 640 与 641 像素、消息跨工具和跨轮时的朗读目标。不合成声音 |
| `18c9a3a` 安装一种语言时设置面板不显示其他语言 | Chrome `unit/share-tree.test.mjs` 的 `one language installing` | 英语下载到 25% 时打开 VoicePanel，切换法语音色并启动德语安装，验证试听请求及两条独立进度。模拟设备，无模型下载 |
| `aa7dc47` 查看源码丢失小组件输入，`11a85e3` 离屏画布展开后未恢复绘制 | Chrome `unit/share-tree.test.mjs` 的 `a widget keeps input` | 真实沙箱和预览脚本。切换源码、展开后均保留输入。延迟可见通知，检查离屏停帧、展开事件中立即绘制的像素和后续两帧。用二维画布替代外部 Three.js 渲染器，不测 WebGL 画质 |
| `31271ea` 语音解锁需要播放 data URL，策略一度禁止该来源 | Chrome `e2e/first-load.mjs` 的 `the demo policy permits the voice unlock clip` | 给构建产物施加同次构建的 Demo 响应头，播放 Speaker 使用的静音 WAV。浏览器由测试提供用户激活，未覆盖手机自动播放策略 |
| `d202bfd` 文件窗口迟迟不回答，二维码第 23 版识别失败，登录弹窗不回应 | `unit/sw-core.test.mjs` 的 `a window that never answers`、GenUI `qr-scan.test.ts` 的 `it is the corrected table`、共享客户端 `sub3.test.ts` 的 `a popup left open times out` | 前者验证多窗口，后两者验证共享代码。尚未从 Web 生产包直接扫描第 23 版二维码 |
| Web 与 GenUI 小组件共用布局后，悬停的主按钮可能覆盖分段控件选中色 | Chrome `unit/share-tree.test.mjs` 的 `a widget keeps input` | Web 选中项悬停时仍取背景色，高 32 像素、圆角 8 像素。各端保留各自的主题、场景属性和全屏规则。构建后样式随宿主脚本进入沙箱。 |
| `3a19d83` 后，旧联调脚本直接提交登录结果，CLI 一直等待回调 | 联调 `e2e/account.mjs`、`e2e/console.mjs` 的 `the computer signs in with the wallet` | Chrome 打开 CLI 返回的专属回调页，由该页提交结果。用一次性钱包和本地 sub3。两个脚本串行运行，各自启动中继，避免短期内复用上一个模拟公钥。 |
| 已装语音时，脚本等不到默认回复而空等 60 秒，且可能把回复里的文字当转录 | 联调 `e2e/voice-device.mjs` 的 `the words show under the voice message` 和 `e2e/voice.mjs` 的 `the agent gets the recording` | 两者使用同一段模拟麦克风音频。已安装时等待完整流式回复的操作栏，只在用户气泡中核对转录。未安装时检查录音路径和安装失败提示。分别监测浏览器模型请求。 |

在 `web/` 下运行 `npm test`。已构建站点可运行 `node tests/e2e/first-load.mjs`，无需中继。联调参数见各脚本文件头。单测通过不能替代浏览器或联调结果。
