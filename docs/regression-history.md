# 历史修复的补充核对

对照 `git log --oneline 4b4d4d1` 可达的 163 条记录与当前源码，重点核对 [共享客户端和 GenUI](regression-clients.md) 及 [Web](regression-web.md)。这两组的独立客户端修复多数已有登记。下表补充漏列的行为分支，用例名可按片段检索。除下文公式识别的定向复测外，表内只说明断言范围。

## 当前仍适用

| 提交 | 行为和边界 | 测试文件与用例片段 |
| --- | --- | --- |
| `96da1d2` | 本轮补测构建产物 `_headers`。首页、控制台和 Demo 允许 Analytics 脚本，文件查看器 `/f/` 排除该来源。未检查线上实际响应和网络请求。 | `web/tests/e2e/first-load.mjs` 的 `analytics policy for` |
| `8b10304` | 处理函数无返回值时 RPC 明确回传 `result: null`。只有 `NO_REPLY` 推迟答复，业务错误保留错误码。 | `clients/ts/connection.test.ts` 的 `null for nothing` |
| `8b10304`、`0a3aa0f` | 握手前、加密后和设备离线期间忽略明文业务帧。最小示例也要转义中继给出的名字。后者使用模拟 DOM。 | `clients/ts/connection.test.ts` 的 `plaintext is never taken`，`web/tests/unit/minimal-example.test.mjs` 的 `names never become markup` |
| `abdbd7c` | 短暂断线后，新握手确认前仍可收取旧密钥封好的答复，确认后新请求使用新密钥。两个接收计数器都为零时，旧会话未读的第零帧必须被拒绝，业务通知数保持零。 | `clients/ts/connection.test.ts` 的 `after a short drop`、`after a new accept even an unread frame zero`、`the device going offline holds sends` |
| `49ef73c` | 构建拒绝关闭加密。配对核对码与模拟设备一致，保留至发送第一条消息。错配公钥和过旧的批准消息均被拒绝。无法证明用户实际核对了数字。 | `genui/tests/site.test.ts` 的 `the encryption claim holds`，`genui/tests/chat-hub.test.ts` 的 `approved (key checked)`、`a device key that does not match its id` |
| `0a3aa0f` | 生成的 `_headers` 限制 `/app/*`、`/widget.html`、`/widget` 只接受同源嵌入。另有浏览器运行时沙箱检查。 | `genui/tests/config.test.ts` 的 `no other site may frame`，`package.test.ts` 的 `the memory example builds`，`browser-widget.ts` 的 `widget.html boots only sandboxed` |
| `d202bfd` | 邀请解析只保留合法的中继源。实际选择另有限制，GenUI 会拒绝应用未配置的中继并保留原选项。 | `clients/ts/invitation.test.ts` 的 `a relay that is not a bare`、`relays the person may choose`，`genui/tests/chat-hub.test.ts` 的 `an invitation naming a relay` |
| `d202bfd` | 模拟公钥服务，校验签名、签发方和受众。仅弹窗模式被拦截时不可改为跳转。其他站点的授权不保存。 | `clients/ts/sub3.test.ts` 的 `wrong aud`、`wrong iss`、`signed by another key`、`a blocked popup rejects`、`a grant for another site` |
| `4c50631` | Windows 文件 URL 保留盘符并去掉盘符前的斜杠。两个客户端的外部网页链接策略仍各自决定。 | `web/tests/unit/markdown.test.mjs` 的 `links to files open`，`genui/tests/rich.test.ts` 的 `absolute POSIX, Windows` |

## 公式识别的反例和复测

`4c50631` 给 Web 引入按需加载。GenUI 原先对 `A $\text{Costs \$1}$` 返回无需加载，带 texmath 的解析器却产出 `math_inline`。冷启动时该公式可能一直显示源码。Web 原判断能识别它，但对一行重复的 `$5 ` 会逐个起点重扫后缀。

两端现共用 `genui/src/rich/markdown-text.ts` 的 `mayHaveMath`。同行内，任何可与后一个起点配对的结束符也可与首个合法起点配对，因此每行只需向后扫描一次。允许多加载，优先避免漏掉公式。双美元块和括号另行识别。

- `genui/tests/rich.test.ts` 的 `the lazy math check` 和 `a long line of prices` 在原实现失败，现已通过。覆盖转义美元、相邻美元、换行、价格与十万项价格后的公式。耗时上限只用于发现严重回退。
- 同文件的 `multiline double dollars` 核对多行块。以 `\n` 表示换行，`$$x\nabc$$` 触发块公式，`$$x\$a\nabc$$` 在当前 texmath 下仍是普通文字，加载前后相同。
- `web/tests/unit/markdown-stream.test.mjs` 的 `a text that does not wait for KaTeX` 对照加载前后渲染结果，含两万组生成样本和上述反例。该文件与 `markdown.test.mjs` 定向复测通过。样本无法穷尽 Markdown 语法。

## 已删除与已合并的路径

- `3e2e95c`、`6e01b96` 的私有 Python 环境及缓存、`9e82775` 的旧语音模型选择随 `7bc1c34` 删除。当前独立语音程序见 `9b52fb5` 和 [设备回归清单](regression-device.md)。
- `82d6da5` 整体导入 GenUI，`dbaad13` 仅发布版本。后者标题所述登录修复见 `50db04c`。不重复计算导入、合并和发版记录。
