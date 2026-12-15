# 安装脚本回归清单

从仓库根目录运行。所有用例使用临时目录与记录调用参数的 CLI 替身，不操作真实服务或用户 PATH。

| 提交与缺陷 | 行为测试 | 不变量与边界 |
| --- | --- | --- |
| `793d76e` Windows 首次安装时，查询不存在的计划任务会在配对前终止脚本 | `tests/install/windows.ps1` 的 `Missing task still pairs` | 原生命令向 stderr 写入错误并返回 1，安装器仍传递配对码与自定义中继。只有查询期间可放宽错误处理，之后恢复 Stop。需 Windows PowerShell 5.1。 |
| `3a4c1bd`、`793d76e` 更新后重启了另一安装或漏掉大小写不同的路径 | Windows 的 `Matching task restarts`、`Another installation is left alone`，`tests/install/unix.sh` 的 `literal service paths` | 匹配时先重启再配对，无配对码则跳过配对。Windows 忽略路径大小写。Unix 路径内的 `[1]` 必须按原文匹配，不能当成正则匹配 `1`。只检查生成的服务定义片段，未解析所有自定义格式。 |
| `9b52fb5` 增加可选语音初始化 | 两端均让 `speech auto` 返回 7，检查后续命令序列 | 可选步骤失败不影响服务检测或配对，不下载语音模型。 |
| `8cafb0c` 引入的 Unix 安装流程使用 `exec` 进入配对，成功后跳过 EXIT 清理 | Unix 的 `no service, failed speech setup, custom relay and cleanup`、`a bad checksum` | 本轮先复现临时归档残留和方括号路径误判。校验成功后替换程序并在配对前清理，失败时保留旧程序、清理临时目录、不调用 CLI。 |

- Unix 运行 `sh tests/install/unix.sh` 和 `shellcheck -s sh scripts/install.sh tests/install/unix.sh`。脚本用 `file://` 加载本地 tar 包，实际执行校验、解压和替换。模拟 Linux x86-64 的 `uname`，包含 systemd 与 launchd 文件样本，不验证网络、所有架构或服务管理器。
- Windows 运行 `powershell.exe -NoProfile -File tests/install/windows.ps1`。测试仅执行安装器设定可执行路径后的原始命令，局部别名把任务查询转到临时 `.cmd`。不涉及下载、解压或 PATH 写入。CI 使用 `windows-2025` 的 `powershell`，其他平台的静态检查无法验证 5.1 原生错误流行为。
