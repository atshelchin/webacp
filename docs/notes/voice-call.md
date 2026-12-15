# 通话补丁：页面只发声音，判断都在 webacp 里

> **已合并（2026-12-15）**：这份改动已经在本仓库 `main` 的 `crates/` 里，未发布；补丁文件已删除。下文原样保留作为说明，文中的“补丁”指这份改动。合并后与其他改动相遇处的变化见 `merged.md`。

给 WebACP 的作者看，由你决定要不要进核心。

## 0. 是什么、基于哪个提交

- 文件：`voice-call-on-0.10.3.patch`，SHA-256 `11f1e4baeb87d43f14c1b70a9f00bfe5fae32634bf44ee4bb5e03bc17cf539d7`。
- 改了 14 个文件，+2610 / −7 行。其中有一个二进制文件：Silero VAD 的权重 `crates/webacp-cli/src/call/silero-16k.bin`（486 KB，float16；现在在 `crates/webacp-cli/assets/silero-16k.bin`），所以必须用 `git apply`（补丁是 `--binary` 格式）。
- 基于 `13c5a4c`（"Merge pull request #4 from atshelchin/speech-same-take"，0.10.3）。在这个提交的全新导出上验证过：
  - `git apply --check` 通过；
  - `cargo clippy --all-targets --locked -- -D warnings` 通过；
  - `cargo test --locked` 通过（webacp-cli 86 个，其中新增 29 个）；
  - `cargo fmt --check` 通过；
  - 和 Parakeet 补丁（`parakeet-front-end.md`）互不依赖；两个一起应用时，先后顺序都能干净应用，测试照样通过。建议一起用：通话里的英语、欧洲语言识别要靠那个补丁。
- 也在 WebACP 后来的 `fa06a11`（"Merge pull request #5 from atshelchin/file-links"）上验证过：两个补丁都能干净应用，clippy 和测试通过。
- 版本号没改，没写更新日志。文档里写的是"未发布"。

```sh
git switch -c voice-call 13c5a4c
git apply --check /path/to/voice-call-on-0.10.3.patch
git apply /path/to/voice-call-on-0.10.3.patch
cargo clippy --all-targets --locked -- -D warnings && cargo test --locked
```

扔掉：`git checkout -- . && rm -r crates/webacp-cli/src/call tests/e2e/call.mjs`，或者删掉分支。不改配置格式，不需要迁移。

## 1. 为什么要做

所有者的要求（2026-12-15）："浏览器这边就是一直接听声音发过去的……在 webacp cli 那边自己处理"；说完的话"电脑直接交给 agent"。

以前 genui 在浏览器里做了全部判断：人声、停顿多久算说完、插话、压缩停顿。一句话说完才整段发给设备识别。现在改成：

- 页面只当话筒和喇叭；
- webacp 听、判断、识别，自己发 `session/prompt`，再把回复边写边念。

## 2. 加了什么

协议见 `docs/PROTOCOL.md` 3.8.1，设计见 `docs/DESIGN.md` 18.8。要点：

- **新方法**：
  - 页面发：`_webacp/voice/call`、`hear`（通知，16 kHz 16 位 PCM，一直发）、`tap`、`mute`、`next`、`hangup`。
  - 设备发：`_webacp/voice/hearing`、`heard`、`barge`、`turn_ended`、`error`、`ended`。
  - 朗读复用 `_webacp/speech/audio` / `done`，流的名字是 `call-<n>`。
- **能力声明**：`_webacp/info` 的 `speech.call = {rate: 16000}`。
- **`crates/webacp-cli/src/call/silero.rs`**（现在在 `crates/webacp-cli/src/speech/call/silero.rs`）：Silero VAD v5 的 16 kHz 分支，纯 Rust 实现，不用 ONNX Runtime，权重编进 webacp。
  - 为什么不放进语音程序：每 32 毫秒要判断一次，结果直接决定这个频道发什么，放在频道旁边最简单；而且语音程序闲置会退出。
  - 测试：同一段信号上和 genui 的 TS 实现（已经和 ONNX 模型逐块对照过）逐块一致，误差 < 2e-4。
- **`call/ear.rs`**：人声门、说完、插话、录音裁剪，从 genui 的 `voice-base.ts` / `voice-controller.ts` 照搬过来。
  - 阈值不变，这些阈值是 genui 用真实录音和真机测出来的。
  - 只有一条没搬：页面原来会把超过 0.8 秒的停顿压成 0.5 秒（为了少上传）。在电脑上识别时，这只有坏处：拼接处会让 Parakeet 丢掉停顿后的那句话，sherpa-onnx 的参考实现也一样，20 段里丢了 5 段；不压缩就一段也没丢。所以停顿原样保留。
  - 时钟是收到的声音，所以同样的声音永远得到同样的判断。
- **`call/mod.rs`**：一轮的流程，`Call` 只做决定（返回 `Effect`），频道负责执行：
  - 识别后用设备自己的 id 发提示；
  - 回答不转给页面；
  - 按顺序朗读，只念要点（约 320 个字符）；
  - 插话时停下朗读并发 `session/cancel`，下一轮告诉 agent 这个人听到了哪一句；被停掉的那个回复里还在路上的片段，不再转给页面；
  - agent 用工具干活时，这个人说的话排队等这一轮结束。
- **`run.rs`**：新增 `send_recorded(message, unrecorded)`：通话说明和打断说明只给 agent，不写进对话记录。（合并后没有这个函数了：设备把这些块标成 `_meta.webacp.unrecorded`，走和其他提示同一条路，见 `merged.md`。）
- **`speech.rs`**：没指定语言时，先用 SenseVoice，听出不是中日韩粤再换 Parakeet。现在如果 Parakeet 什么也没听到（或者出错），而 SenseVoice 听到了话，就用 SenseVoice 的结果。语音消息也受益。这是兜底；Parakeet 本身的问题由 Parakeet 补丁修好（第 4 节）。
- **`channel.rs`**：
  - `_webacp/voice/*` 的处理；
  - 把设备自己提示的回答截下来；
  - 朗读片段经推送队列发出时，顺路记下每句话从哪个 `seq` 开始；
  - agent 退出时结束通话。
- **`tests/e2e/call.mjs`**：本地 relay、假 agent、真语音程序、真人录音，走完整个流程。`fake-agent.mjs` 新增：收到 `session/cancel` 记下来，正在写的回复以 `cancelled` 结束。

## 3. 结果（这台 M 系列 Mac，debug 构建）

e2e 测试 19 项全部通过：

| 项目 | 结果 |
|---|---|
| 页面按 4 倍速发声音，从开始发到 `heard` | 2.65 s（其中 1 s 是停顿等待，含语音程序冷启动和识别） |
| 从 `heard` 到第一段朗读 | 0.74 s |
| 插话：从开口到 `interrupt` | 334 ms（`duck` 更早） |
| 只有 agent 的声音、没人插话时 | 没有 `duck`，也没有打断 |
| 打断后 | 朗读停下（`stopped: true`），agent 这一轮以 `cancelled` 结束；下一轮提示写明"They heard it up to …"；插话的那句德语也识别出来了 |
| 挂断后 | 再发声音也不再有任何判断 |

另外：
- 加上 Parakeet 补丁后，e2e 连跑 5 次全部通过，每次都识别出整句。之前大约每 3 次就有 1 次第一轮"听不到"，或者只识别出半句，原因见第 4 节。
- 真机测试（genui `tools/vad-eval/call-room.ts`）：本机扬声器念 agent 的回复，`afplay` 在 Chrome 之外放人声插话。
  - 插话后停下：227、307、356、454 ms。genui 以前在浏览器里判断时，同样音量下中位数约 800 ms。
  - 电脑自己念的声音一次也没被当成这个人的话。
  - 那次测试时房间里有人在说中文，识别结果里混进了这些话，还造成 3 次压低、1 次打断。所以那一次的成功率（6/8）不能算数，要在安静的房间里重测。

## 4. Parakeet 的问题（已由另一个补丁修好）

做通话时发现，WebACP 的 Parakeet 对底噪很敏感：同一段话，带一点底噪时，常常只识别出半句，甚至是空的；sherpa-onnx 的参考实现在同样的输入上都是整句。

原因是特征提取和 sherpa-onnx 对 NeMo 模型的设置不同：mel 滤波器、最低频率、去直流三处。修正、测试和前后对比见 `parakeet-front-end.md`。

修好以后：
- 72 段录音和参考实现的词差异，从 16–20% 降到 1–5%。
- 通话里截下来的 20 段，整句识别从 4/20 升到 20/20（同时去掉了停顿压缩）。

## 5. 还没做

- **上行带宽**：页面到设备是 16 位 PCM，约 43 KB/s（base64 之后）。可以换 Opus（浏览器用 WebCodecs 编码，设备解码）。
- **"嗯……"拖音**：现在算作停顿，因为 Silero 不认为它是话，所以想的时候拖长音可能被提前发出。可以把"有声带振动但不像话"的声音算作还在想。
- **多页面**：写这份补丁时没有和 terminals 补丁（多个页面共用一个 agent）一起考虑。通话属于发起它的那个页面。（合并时已经定了：见 `merged.md`。）
