# Parakeet 补丁：特征提取改成和 sherpa-onnx 一致

> **已合并（2026-12-15）**：这份改动已经在本仓库 `main` 的 `crates/` 里，未发布；补丁文件已删除。下文原样保留作为说明，文中的“补丁”指这份改动。合并后与其他改动相遇处的变化见 `merged.md`。

给 WebACP 的作者看。这个补丁和通话补丁（`voice-call.md`）互不依赖，可以单独采用。

## 0. 是什么、基于哪个提交

- 文件：`parakeet-front-end-on-0.10.3.patch`，SHA-256 `2a581e9307f95cba0a1acb2ec9d4870998da10d2af8f90ced8e2752a5a0bcc27`。
- 改了 5 个文件，+310 / −22 行，只动 `crates/webacp-speech` 和 `docs/DESIGN.md` §18.5。
- 基于 `13c5a4c`（0.10.3）。在这个提交的全新导出上验证过：
  - 单独应用：clippy 通过，`cargo test --workspace` 通过（webacp-speech 26 个，新增 3 个）。
  - 和通话补丁一起应用：两种先后顺序都能干净应用。
- 也在 WebACP 后来的 `fa06a11`（"Merge pull request #5 from atshelchin/file-links"）上验证过：两个补丁都能干净应用，clippy 和测试通过。
- 版本号没改，没写更新日志。

```sh
git apply --check /path/to/parakeet-front-end-on-0.10.3.patch && git apply /path/to/parakeet-front-end-on-0.10.3.patch
cargo build --release -p webacp-speech      # 只有语音程序变了
```

## 1. 问题

WebACP 的 Parakeet 和 sherpa-onnx（chatterbox 里的参考实现，同一个 int8 模型）在同样的输入上结果不一样，而且差得不少：

- 干净录音上，约 16% 的词就和参考实现不同。
- 房间里有一点底噪（真麦克风永远有）时，常常整句只剩半句，或者什么也没有。语音消息和通话的英语、欧洲语言识别都受影响；通话的 e2e 测试大约每 3 次就有 1 次第一轮"听不到"。

## 2. 原因

`features.rs` 里 `FbankOptions::nemo` 用的是 Kaldi 的默认做法，而 sherpa-onnx 对 NeMo 模型（Parakeet）另外做了设置（`offline-recognizer-transducer-nemo-impl.h` 的 `PostInit`：`low_freq = 0`、`is_librosa = true`、`remove_dc_offset = false`）：

| | sherpa-onnx | 改之前 |
|---|---|---|
| mel 滤波器 | librosa 式：Slaney 刻度（1 kHz 以下线性），每个三角按宽度归一化（× 2 / 宽度），包含 Nyquist 那一格 | Kaldi 式：Kaldi mel 刻度，不归一化 |
| 最低频率 | 0 Hz | 20 Hz |
| 去直流 | 不去 | 去 |

其余部分逐项核对过，两边一致：
- 帧处理：25 ms 帧、10 ms 移，Povey 窗，预加重 0.97，不切边，到 Nyquist − 400 Hz。
- 取对数：log(x + 2⁻²⁴)。
- 按特征归一化：总体方差，ε 加在标准差上。
- TDT 贪心解码：每帧最多 5 个 token，空白且时长为 0 时跳一帧。

## 3. 改了什么

- `FbankOptions` 增加两个开关：`remove_dc` 和 `librosa`。
- 新增 `librosa_banks`，照 kaldi-native-fbank 的 `InitLibrosaMelBanks` 写。
- `nemo()` 改成 0 Hz 起、librosa 式滤波器、不去直流。
- SenseVoice 的设置不变。

测试（`features.rs`）：
- 拿 librosa 0.11 自己算出的滤波器（`librosa.filters.mel(sr=16000, n_fft=512, n_mels=128, fmin=0, fmax=7600, norm='slaney')`）对照：128 个滤波器的起点、权重和、峰值，以及其中 5 个滤波器的每个权重。数据在 `librosa-mel-128*.in`。
- Slaney 刻度的几个已知点。
- SenseVoice 仍是 Kaldi 的设置。

## 4. 结果

**和参考实现比**：72 段录音，来自 genui 的评测语料，有英语慢读和英、德、西、俄真人录音，每段取 8 秒，各做三种：干净的、前面加 0.4 s 底噪的、通篇加底噪的。

| | 改之前：和参考实现完全一样 / 词差异 | 改之后 |
|---|---|---|
| 干净 | 11/24，16.1% | 22/24，1.2% |
| 前面有底噪 | 11/24，17.4% | 21/24，1.2% |
| 通篇有底噪 | 9/24，19.8% | 20/24，4.7% |

剩下的差异都是个别词的取舍，比如 "um" 和 "the the"，两边互有对错，有一处是参考实现把 "thinking" 听成了 "18"。整句丢一半、整句为空的情况，改之后没有再出现。

**通话里截下来的 20 段**（同一句话，不同底噪）：

| | 改之前 | 改之后 | 参考实现 |
|---|---|---|---|
| 识别出整句 | 4/20（不压缩停顿时 0/20） | 20/20 | 20/20 |

（通话补丁原来会把长停顿压短，这一点在 sherpa-onnx 上也会丢后半句，已经从通话补丁里去掉，见 `voice-call.md`。）
