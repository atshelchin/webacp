# webacp

**在任何浏览器里（包括手机）使用你电脑上的编程 agent：Claude Code、Codex、goose、OpenCode 等。** 端到端加密。不开端口、不用 VPN、不租云主机：agent 照样跑在你自己的电脑上，用你的文件、你的登录和你的订阅。

[![release](https://img.shields.io/github/v/release/atshelchin/webacp)](https://github.com/atshelchin/webacp/releases)
[![ci](https://github.com/atshelchin/webacp/actions/workflows/ci.yml/badge.svg)](https://github.com/atshelchin/webacp/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[在 webacp.dev 试用](https://webacp.dev/app) · [English](README.md) · [协议](docs/PROTOCOL.md) · [安全](SECURITY.md)

```
浏览器（任何应用） ⇄ relay（Cloudflare，只转发密文） ⇄ webacp（你的电脑） ⇄ agent
```

## 快速试用

1. 打开 [webacp.dev/app](https://webacp.dev/app)，点 **Connect your computer**。
2. 在装着 agent 的电脑上，把页面给出的那一行粘进终端：
   ```sh
   curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh     # macOS / Linux
   irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex          # Windows
   ```
3. 无需注册账号或绑定钱包：核对终端与页面上的六位校验码一致后按 y 确认，选一个 agent 即可开始对话（仅在需要多浏览器钱包同步时再运行 `webacp login`）。

手机上用：在电脑上运行 `webacp link`，用手机扫二维码，不用再装一遍。

## 为什么

编程 agent 住在某台电脑的终端里。离开那张桌子，通常只能用手机键盘 SSH、用隧道暴露一个端口，或者把工作搬到别人的云上。webacp 是电脑上的一个小程序，它主动连到 relay，浏览器从哪里都能找到你的 agent，而你的网络上没有任何端口在监听。

| | SSH + tmux | 隧道 + 网页界面 | 云端托管 agent | **webacp** |
|---|---|---|---|---|
| 手机浏览器能用 | 别扭 | 能 | 能 | **能** |
| 不在你的网络上暴露端口 | 要开端口或 VPN | 公开地址 | 是 | **是** |
| 跑在你的电脑上、用你的文件 | 是 | 是 | 否 | **是** |
| 用你自己的 agent 和订阅 | 是 | 是 | 通常不是 | **是** |
| 在页面处理 agent 的授权请求 | 否 | 看实现 | 看实现 | **是** |
| 别的网页应用能在它上面开发 | 否 | 否 | 否 | **能，协议公开** |

## 能做什么

- **任何 [ACP](https://agentclientprotocol.com) agent。** Claude Code、Codex、Antigravity、OpenCode、goose、Grok Build、DeepSeek Harness、WorkBuddy Code 自动发现；其他的写进 `config.toml` 即可。
- **在浏览器里确认。** 页面会显示 agent 发出的授权请求。已配对页面可以切换权限模式，部分模式和已有放行规则允许操作直接执行。请只配对可信页面。
- **多台电脑、多个 agent 同时跑**；刷新页面或断网后对话接着来（agent 默认等你两小时）。
- **文件与分屏隔离预览。** agent 引用或生成的图片、PDF、Office 文档（Word / Excel / PowerPoint）、音视频、网页、3D 模型都可以在对话里直接打开或分栏并排对照阅读，也支持在输入框用 `@` 快速引用工作区文件。文件接口会过滤 `.env`、SSH 密钥等敏感路径；HTML、SVG、组件和 3D 模型运行在独立的 `preview.webacp.dev` 源下。agent 自身仍使用本机权限。
- **本机实时语音通话。** 支持全双工语音通话（自然插话与停顿/插嘴回复恢复、唤醒词打断、手动打断），十种语言的语音识别和流式朗读都在你的电脑上运行，不经过任何在线服务。
- **后台服务、自动更新。** `webacp service install` 之后就不用管了。
- **自己的 relay 或公共 relay。** 公共的是 `wss://relay.webacp.dev`；也可以在自己的 Cloudflare 账号上[自建一个](docs/SELF-HOSTING.md)。

## 在它上面开发

webacp 也让**你的网页应用使用用户自己的 agent**：用户带来 agent 和订阅，你不付 token 费，也不用为此跑服务器。页面先与用户的电脑配对一次（用户在电脑上确认），之后通过签了名的 WebSocket 收发标准的 [ACP](https://agentclientprotocol.com) JSON-RPC，再加几个 `_webacp/` 方法，用于目录、文件和页面提供的工具。

故意不提供 SDK：协议很小，文档完整。

- [`examples/minimal/index.html`](examples/minimal/index.html)：一个 HTML 文件，没有依赖。从上到下依次是配对、加密、启动 agent、流式显示回复、确认工具调用。
- [`docs/PROTOCOL.md`](docs/PROTOCOL.md)：完整协议，附测试向量（[English](docs/PROTOCOL.en.md)）。
- [`clients/ts/`](clients/ts/index.ts)：webacp.dev 和 GenUI 实际运行的浏览器端代码（密钥、配对、加密、连接），分成几个小文件，可以对照协议读。是共用的源码，不是包。
- [`web/`](web/)：webacp.dev 网站本身，一个完整的参考应用。
- [`genui/`](genui/README.md)：把一个目录（配置、给 agent 的说明、参考文件）变成静态网站的运行时，网站的聊天用访客自己的 agent。

## 安全

能驱动 agent 的网页可以借助它在你电脑上执行命令。批准前请核对校验码、页面来源和共享目录。文件接口限制了可访问的路径并过滤密钥文件，只有受信任的管理源（默认 `webacp.dev`）才能扩展共享目录、管理电脑或触发更新；agent 自身的执行权限可能更广。页面与设备之间的消息端到端加密。完整的模型和已知界限见 [SECURITY.md](SECURITY.md)，漏洞也请在那里私下报告。

## 文档

| | |
|---|---|
| [docs/USAGE.md](docs/USAGE.md) | 命令、设置、agent、文件、语音（英文） |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | 网页应用怎么和 agent 对话 |
| [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) | 自建 relay（英文） |
| [docs/DESIGN.md](docs/DESIGN.md) | 设计与决定 |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本改了什么 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 目录结构、从源码构建、测试、发布、提交改动（英文） |

## 许可

MIT。语音模型属于第三方，各有各的许可（见 [docs/USAGE.md](docs/USAGE.md#voice)）。
