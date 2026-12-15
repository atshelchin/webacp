# 设备、中继和语音的 Rust 回归清单

提交号指向引入约束或修过缺陷的历史。测试名可直接用作 Cargo 过滤词。**通道**用本地模拟页面验证请求结果，**状态**直接断言本地逻辑或文件变化，**样本**对照固定输入。后两类证据只覆盖被测函数。

## 设备与协议

| 历史 | 必须保持的行为 | 证据 |
| --- | --- | --- |
| `4b4d4d1` | 两页把相同旧内容改成不同的新内容，只有一方成功。按原始字节比较，已删除的文件和目录不得重建 | 通道 `only_one_page_can_replace_the_same_workspace_revision`，状态 `a_conditional_write_compares_the_original_bytes_and_never_recreates_a_file` |
| `4b4d4d1` | 无条件写保留旧返回值。替换失败清理临时文件，写入和 setup 均拒绝链接 | 状态 `the_app_writes_its_own_files`、`a_failed_replacement_leaves_no_temporary_file`、`neither_setup_nor_page_writes_follow_links` |
| `952cbc5` | 注销或重新登录后，迟到的中继响应不能恢复旧账号。并发授权更新不能互相覆盖 | 状态 `a_late_relay_response_cannot_restore_a_logout_or_replace_a_newer_login`、`concurrent_account_edits_keep_both_updates_and_readers_see_whole_files` |
| `f705a31` 的时间边界 | 登录和授权时间必须是固定宽度 UTC 整秒。拒绝不存在的日期和带符号的时分秒，保留闰秒折算 | 样本 `sign_in_times_require_real_utc_dates_and_unsigned_fields`、`times`。旧算法把 2026 年 2 月 29 日算到次月。用途隔离见 `a_signature_for_one_purpose_never_passes_for_another` |
| `952cbc5` | 入站队列同时限制字节数和条数。溢出只丢弃受影响页面的积压，普通关闭仍排空 | 状态 `limits_bytes_and_count_and_releases_space_on_receive`，通道 `overflowing_one_page_discards_its_backlog_and_normal_close_still_drains` |
| `f62c15c` | 出站消息写入连接前仍计入该页积压。慢页脱离后其他页面仍按序收到消息 | 状态 `a_page_the_connection_cannot_keep_up_with_is_let_go`，使用模拟写端 |
| `952cbc5` | 一次工具调用共用附件额度。过大的回复仍能关联原请求，后续加密序号有效 | 通道 `attachments_share_one_budget_and_an_oversized_call_never_reaches_the_page`、`oversized_reply_preserves_id_and_encrypted_sequence` |
| `5a94c28` 的文件读取边界 | 有效 UTF-8 文本直接复用读取缓冲区，无效字节仍替换为 U+FFFD。分块、下载和附件复用 Base64 编码逻辑 | 样本 `text_content_reuses_valid_utf8_and_replaces_invalid_bytes` 核对缓冲区地址，通道 `an_attached_page_reads_files_as_the_page_that_started_the_agent` 核对分块内容。未测整条链路的内存峰值 |
| `014e9dd`、`d375c8f` | 默认拒绝明文，密文损坏时关闭通道。页面不能借初始化参数修改代理配置 | 通道 `a_page_in_the_clear_is_refused_by_default`、`a_broken_encrypted_frame_ends_the_channel_on_the_device`、`initialize_meta_from_the_page_does_not_reach_the_agent` |
| `3428365`、`d375c8f` | 严格路径检查拒绝两种分隔符中的 `..`。链接按实际去向校验，文件读取和工具附件都要过滤敏感路径 | 状态 `inside_by_where_it_leads`、`links_are_followed`，通道 `secrets_reach_a_page_by_no_way` |
| `f4ae1eb` 的目录边界 | 会话目录列表停在共享根。选择新共享目录时才显示上级和共享状态，`lock_roots` 禁止此操作。两种列表的隐藏项规则不同 | Unix 状态 `only_the_share_picker_can_browse_above_the_shared_root` |
| `3a19d83`、`196573e` | 登录只接受本次回调页的结果。邀请不能仅按回车通过，落盘信息必须与确认时一致 | 状态 `only_the_sign_in_page_hands_back_the_result`、`pressing_enter_alone_does_not_pair`、`the_pairing_kept_is_the_one_shown` |
| `c7f77b7` | 挂起期间释放运行额度，恢复后重新计入并补发缓存 | Unix 状态 `a_parked_run_waits_its_grace_then_ends`、`a_resumed_run_brings_what_it_said_while_parked` |
| `bd9e6c6` | 撤销最后一页时结束代理，不能挂起。还有其他页面时，仅撤回被撤销页的请求 | 通道 `a_revoked_page_alone_on_its_agent_ends_it`、`a_revoked_page_takes_back_what_it_asked_and_the_others_go_on` |
| `d441e29` | 初始化仅在同一密钥显式传入 `endParked: true` 时结束挂起的会话。预热产生的空会话不进历史 | 通道 `initialize_ends_parked_sessions_only_on_their_owners_explicit_request`，状态 `a_conversation_goes_on_in_another_session` |
| `cfe227a` | 项目目录中的会话也要记录，保留实际工作目录 | 状态 `records_a_conversation_and_skips_the_replay` 验证目录字段。`tests/e2e/app-setup.mjs` 验证项目目录场景 |
| `563786a` 的多标签边界 | 两个运行同时向同一会话追加记录时，JSON 与换行不能互相穿插 | 状态 `concurrent_appends_keep_one_complete_message_per_line`，两个写入者共 64 条。锁只覆盖同一设备进程和同一路径，未模拟磁盘写满 |
| `bd9e6c6` | 页面接入时按物理行计算进度，包含无效编码和未换行的末行。永久读取错误不能导致无限重试 | 样本 `catch_up_counts_physical_lines_and_stops_on_a_read_error` |
| `455a994` | 记忆整理在同一次读取中提取对话和统计行数。读取错误不能推进进度，交接仍可用此前的有效内容 | 样本 `memory_counts_the_lines_it_read_and_never_advances_past_invalid_utf8`。保留一行的缓冲及解析出的对话，未保证并发修改时的文件快照 |
| `c7f77b7` | MCP 工具结果的 structuredContent 必须是对象。移除无效字段时仍保留文本 | 样本 `structured_content_that_is_not_an_object_is_dropped`、`structured_content_reaches_the_text` |
| `acadad1`、`8b1037a` | 代理从选定目录启动。项目会话的首次提示也要说明应用数据位置，避免写进共享目录 | 状态 `a_session_elsewhere_is_told_where_the_app_data_goes`。`tests/e2e/app-data.mjs` 检查落点，未直接检查 CodeBuddy 的进程工作目录 |
| `fda1917` | 语音会话标题取用户的话，跳过朗读说明和转写前缀 | 样本 `titles_are_what_was_said` |

### 记录分页（基线 `f4ae1eb`）

`_webacp/conversations/read` 每页重开当前文件，用 64 KiB 缓冲区按换行跳过前缀，返回时移动整页数据，省去深拷贝。扫描在阻塞线程池中执行，不保存跨页游标、内容或磁盘索引。固定小页读完整段时，重复扫描的总字节数仍可能随行数平方增长。页间文件变化可见，单次读取不提供文件快照。

- `a_distant_page_skips_the_prefix_in_large_blocks` 跳过 1 MiB 长行，基线调用 `Read::read` 129 次，现有上限为 17 次。
- `page_offsets_count_physical_lines_of_the_current_file` 覆盖页间追加、等长改写、截断、移走和替换。空行和无效 JSON 占行号，跳过的坏 UTF-8 不影响后页，页内读到坏 UTF-8 仍停止。
- `page_budget_excludes_crlf_and_always_lets_the_first_record_through` 核对 8,000,000 字节边界，不计 CRLF。首条记录仍可单独超出预算，读入当前行的内存随行长增长。
- 通道 `a_page_revoked_during_a_record_read_receives_only_the_close` 在请求已通过授权、磁盘读取仍排队时撤销配对。返回前必须重新核对权限，只能发出关闭通知。测试用单个阻塞线程控制次序，不依赖磁盘速度。

在仓库根目录运行以下命令，`conversation_read_scaling` 在同一程序内交替执行基线读取循环与当前实现。每次按页读完相同的 24,000 行，逐页核对全部字段、顺序和 `next`，校验时间另计。内存输入衡量扫描和解析开销，临时文件每页重新打开，操作系统缓存已预热。两者均不含网络、加密和界面渲染。

```sh
WEBACP_BENCH=1 CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 \
  cargo test --locked --release -p webacp-cli conversation_read_scaling -- --nocapture
```

Apple M2 Pro、Rust 1.100.0。每轮预热一次后取五次中位数，表中为三轮中位数。耗时仅作参考。

| 输入 | 每页行数 | 基线 ms | 当前 ms | 加速比 |
| --- | ---: | ---: | ---: | ---: |
| 内存 | 100 | 254.059 | 85.982 | 2.95× |
| 临时文件 | 100 | 304.211 | 98.529 | 3.09× |
| 内存 | 1,000 | 65.401 | 28.133 | 2.32× |
| 临时文件 | 1,000 | 73.756 | 30.443 | 2.42× |

### 撤销时序的反例

`9f087b9` 引入程序密钥，`952cbc5` 加强本地撤销。以下四项测试在 `4b4d4d1` 基线上均能复现遗漏。

| 反例与应有结果 | 证据 |
| --- | --- |
| 中继注册期间撤销此前的全部授权。返回后要重新检查签发时间，拒绝保存并请求注销 | 状态 `a_global_revocation_during_program_registration_rolls_it_back`，假中继仅证明发出补偿请求 |
| 撤销记录已写入，旧授权文件仍在。无论按密钥还是按时间撤销，下一条请求都应关闭原通道 | 通道 `an_active_account_page_checks_revocations_even_if_its_grant_remains` |
| 新设备允许没有撤销文件。文件损坏时，已有浏览器授权和程序密钥均不得继续使用 | 状态 `an_unreadable_revocation_list_cannot_admit_remembered_keys`，上一项通道测试也覆盖损坏文件 |
| 重复撤销不能把 90 天密钥的拒绝期缩短。即便密钥、应用和签发秒相同，换主人后旧通道也不能沿用新授权 | 状态 `program_keys_end_and_are_revoked` |

### 启动与更新

| 历史 | 必须保持的行为 | 证据与边界 |
| --- | --- | --- |
| `15ded59` | 同一进程、同一安装目录内，首次启动和后台检查共用一次 npm 查询和安装。手动更新查到同版本时跳过清理，缺 npm 时仍可走 npx | Unix 模拟命令 `runs_wait_for_one_install_instead_of_npx`。原测试只计安装次数，遗漏重复查询 |
| `15ded59` 的并发边界 | 查询或安装失败时，等待中的启动、后台检查和手动更新共用这次失败。下一次请求可立即重试 | Unix 模拟命令 `concurrent_runs_share_a_failed_install_but_a_new_run_retries`。覆盖同批四路请求，未模拟跨进程或真实 npm 超时 |
| `e6ded96` | 登录 shell 超时后再试一次，两次失败后保留原 PATH 并补常用目录。nvm 选有 bin 目录的最高版本，避免按字典序把 v9 排在 v20 前 | Unix 状态 `a_timed_out_login_shell_gets_one_retry`、`failed_shell_attempts_restore_agent_paths_and_the_newest_installed_node`。用短超时和临时目录模拟 |
| `a564e9e` | launchd 卸载返回后旧任务可能仍在。先轮询，再启动，遇到暂时失败要重试，耗尽后返回最后一次错误 | macOS 状态 `launchd_waits_for_bootout_and_retries_bootstrap`、`launchd_bounds_waits_and_reports_the_last_error`。模拟命令结果和等待，不修改系统服务 |
| `8cafb0c` 的服务日志 | 首次读取时仅保留指定行数。跟随读取按实际读到的字节数推进，文件在查询大小后又有追加也不会重复输出 | 样本 `log_tail_keeps_the_requested_lines_and_checks_the_whole_file`、`following_log_appends_never_replays_bytes_written_after_the_size_check`。首次仍需扫全文以检查 UTF-8，未覆盖同长度文件替换 |
| `fcf8715`、`8bf9e9b` | 直接启动已安装版本，避免每次都等 npx 查版本。使用中的版本目录须保留 | 状态 `a_session_runs_the_installed_version_and_holds_its_folder`、`package_folders_and_commands` 按平台路径比较，未设启动耗时门限 |
| `50db04c` | 控制台登录时，Unix 的 BROWSER 和 PATH 优先指向无操作的浏览器入口，保留原搜索路径 | Unix 状态 `console_login_redirects_browser_openers_to_no_ops` 运行临时 open 和 xdg-open，`links_and_codes_are_found` 验证链接提取 |
| `6d39b5e` | 代理列表只返回密钥名。一次请求内各代理共用配置与凭据快照，下一次请求反映改动 | Unix 状态 `management_lists_only_key_names_and_refreshes_on_the_next_request` 验证密钥、提供方和配置刷新，不计量磁盘读取次数 |
| `3211727` | 后台更新从登录 shell 补齐缺失的代理变量，保留进程已有的大小写配置 | 状态 `update_curl_inherits_only_missing_shell_proxies` 检查 curl 命令环境。未验证 reqwest 回退、真实代理和超时 |
| `59e3b4a`、`d3d87ba` | 更新包解到用户数据下的随机私有目录，替换程序时不能沿暂存名的链接写入 | Unix 状态 `the_unpacking_folder_is_private_and_unpredictable`、`a_release_archive_is_unpacked_in_the_private_folder`、`a_link_planted_at_the_staging_name_is_not_followed` |

## 中继与语音

| 历史 | 必须保持的行为 | 证据 |
| --- | --- | --- |
| `7fab0f1` | 需要校验的配对先承诺再揭示。随机量不符时拒绝，已答复的配对不能重新选择答案 | 状态 `a_nonce_that_does_not_open_the_commitment_is_refused`、`a_checked_pairing_goes_commit_answer_reveal_approve` |
| `138884b` | JSON 上限 16 KiB。单个超大块也要在复制前拒绝，越界后停止消费 | 状态 `bodies_are_read_up_to_the_limit`、`oversized_chunks_never_grow_the_body_buffer`。传输层已提供的块仍占内存 |
| `138884b` | IPv6 按 /64 分组。10 分钟窗口最多 60 次，拒绝不延长窗口。已缓存的签名密钥在一分钟内无需因未知密钥刷新 | 状态 `limits_count_per_address_and_ipv6_per_64`、`the_pairing_limit_releases_only_expired_slots`、`a_token_from_an_unknown_key_refreshes_the_keys_at_most_once_a_minute` |
| `31271ea` | 流式分句与整段重播一致。MOSS 保留早期停顿，逾期静音累计满一秒时截断，末批也要处理 | 样本 `the_pieces_do_not_depend_on_how_the_text_arrives`、`a_late_silence_trims_the_last_batch_but_an_early_pause_does_not` |
| `31271ea` 的长回复 | 句号、小数和闭引号不能改变短句交付时机。整段回放只前移一次未完成的尾部 | `sentences_are_ready_after_their_closing_punctuation` 逐次断言五次输入和结束事件。`replay_does_not_scan_the_entire_tail_for_every_sentence` 约束 1,024 句时分句迭代器访问不超过字符数的两倍。旧版 9,966,602 次，现为 17,928 次。未计清洗正则及逐字输入时重复等待的部分 |
| `4650df2` 的识别结果 | 汉字和假名之间的分词标记不应拆开词语。保留实际空格和已识别为韩语或英语的词界 | `word_markers_do_not_split_japanese_or_chinese_words` 包括“設定 ファイル”“時 々”“二 〇 二六”、韩语汉字及中英混排。原始识别结果使 `speech.mjs` 的日语回听、代理接收和页面转写均失败，修复后原断言通过。只处理标记，不能还原说话者意图中的所有空格 |
| `4650df2` | Parakeet 的滤波器与 librosa 参考表一致，SenseVoice 仍用 Kaldi 参数 | 样本 `parakeets_filters_are_librosas`、`sensevoice_keeps_kaldis_front_end` |
| `ad55ed6` | 同一标签下旧连接的关闭事件可能迟到。只保留 OPEN 连接，确保新连接可见 | 状态 `a_closing_socket_cannot_hide_its_replacement` 模拟连接顺序，未复现 Worker 的真实关闭时序 |
| `b90f85e`、`d3d87ba` | 录音放在用户数据目录。临时目录权限收紧到 0700，拒绝链接 | Unix 状态 `voice_messages_are_kept_where_only_this_user_can_read_them`。和更新测试一样，允许用户数据目录本身位于系统临时目录下 |
| `5a158ac`、`9b52fb5` | 停止朗读后复用同名流，原任务迟到的失败不能清空新队列。取消转写应释放等待项 | 状态 `a_late_failure_cannot_cancel_a_replacement_stream`、`cancelled_recognition_releases_its_waiter`。朗读依赖单个合成线程串行取句 |
| `a32b664`、`f322e0f` | 长停顿保留整段音频。未指定语言时，第二个识别器为空或报错仍保留首份有效转写 | 样本 `a_long_pause_is_sent_whole`、模拟程序 `empty_or_failed_second_recognition_preserves_the_first_words`。真实识别需模型 |
| `070eb23`、`98ad1ac` | 语音列表按显示宽度对齐。原生 24 kHz 首帧的 40 ms 音频应立即交出全部 960 个采样点 | 样本 `native_speech_passes_through_a_frame_at_a_time` 检查重采样器，未测真实出声延时。`speech_language_columns_count_cjk_characters_twice` 核对中日韩、英文、法文和超宽混排的列宽，未模拟组合字或特殊终端 |
| `9b52fb5`、`0635f3f` | 语音包需支持 HTTP/1.1 断点续传，Linux 构建环境需满足 ONNX Runtime 要求 | `speech_download_resumes_after_a_proxy_drops_the_connection` 令本机代理在 6 字节中的第 3 字节后断开，断言系统 curl 使用 HTTP/1.1，从第 4 字节续传，最后文件内容为 `abcdef`。未测试 TLS。发布矩阵改用 Ubuntu 24.04，不能据此推断旧系统兼容性 |
| `8e5fd31` | Python 助手异常时曾回退系统发音 | 旧链路已由 `7bc1c34` 删除。`9b52fb5` 引入独立 Rust 语音程序，旧回退结论不适用 |

## 复跑和边界

- `node --test tests/e2e/lib.test.mjs` 检查提前完成或失败的请求不遗留定时器，已超时的监听器不能取得下一条通知。两个等待者匹配相同消息时，先同步取出消息再唤醒对应等待者，防止二者都收到同一条且误删无关消息。语音历史允许重复查看。`RUST_LOG=warn` 曾导致通话成功却等不到设备已连接日志，现在测试为设备连接单独启用日志。
- 运行 `tests/e2e/call.mjs` 时，英语取自 `web/tests/e2e/fixtures/en.wav`。德语用 macOS 的 Anna 合成“Entschuldigung, ich möchte noch etwas fragen. Wie wird das Wetter am Wochenende in Berlin?”，转为 16 kHz 单声道 16 位 PCM WAV。测试通话使用真实本机识别和合成、录音输入和模拟代理。播放回报由脚本产生，不经过实际扬声器或麦克风。

```sh
cargo test --locked
cargo test --locked -p webacp-relay
cargo test --locked -p webacp-speech
```

- 通道测试仅在 Unix 运行。条件写锁覆盖同一设备进程，支持目录锁的 Unix 文件系统还能协调遵守该锁的进程。外部编辑器仍可能在检查和替换之间写入。
- `e3dda97`、`6a85491`、`892f408` 是 Windows 测试编译和 lint 修复。共享测试密钥要能跨平台导入，仅 Unix 使用的辅助函数和变量要按平台编译。由 `.github/workflows/ci.yml` 的 `windows-2025` 运行 `cargo clippy --all-targets --locked -- -D warnings` 和 `cargo test --locked` 检查，Unix 本地测试无法证明。
- 本地 Wrangler 中继联调覆盖 `tests/e2e/account.mjs`、`program-key.mjs`、`app-setup.mjs` 和 `relay-limits.mjs`。钱包和身份服务使用本地测试数据。未用生产 Cloudflare 存储或网络，缓存时限测试未覆盖并发冷启动。
- 已运行本机语音模型验证交互链路，未测音质或总体识别率。`speech_comes_frame_by_frame_and_stops_when_told` 和 `only_the_offered_voices` 默认跳过，准备模型并设置 `WEBACP_MOSS_MODELS` 后用 `cargo test --locked -p webacp-speech -- --ignored` 运行。
