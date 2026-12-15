下面这份文档可以作为 GenUI Runtime 的初始架构规范（Reference Design v0.1），后续可以直接作为 Coding Agent 的实现依据。

# GenUI Runtime — Reference Design

**版本：v0.1**\
**状态：Draft**\
**目标平台：Web**\
**构建工具：Bun**\
**第三方依赖：Zero**

---

## 1. 项目背景

传统软件开发需要针对不同业务系统分别设计、实现和维护用户界面。即使使用成熟的前端框架，仍然存在大量重复的组件开发、页面开发、状态管理、交互设计和测试工作。

随着大模型和 Agent 能力的提升，用户界面可以从开发阶段静态定义，转变为运行阶段根据用户意图、业务数据和上下文动态生成。

GenUI Runtime 的目标是建立一套独立于具体业务系统的通用 Web 运行时，使 Agent 能够通过标准化协议生成、更新和控制用户界面。

不同业务系统共享同一个 Runtime，仅提供自己的业务能力、数据、Agent 指令和品牌配置。

## 2. 设计目标

- 仅支持 Web 平台。
- 零第三方依赖。
- Bun 作为唯一构建工具。
- 使用原生 TypeScript、HTML、CSS 和 Browser APIs。
- 不依赖 React、Vue、Svelte 等前端框架。
- 不包含任何具体业务逻辑。
- 支持 Agent 动态生成用户界面。
- 支持本地确定性交互。
- 支持流式渲染和增量更新。
- 支持界面缓存和恢复。
- 支持不同业务系统配置品牌名称、Logo 和配色。
- 保持运行时规模小、性能高、行为确定、安全稳定。

初始工程目标为 3,000～5,000 行实现代码，不包含测试、文档及示例。

代码规模是工程约束，而不是牺牲安全性和正确性的理由。

## 3. 非目标

GenUI Runtime 不试图成为以下系统：

- 通用前端开发框架。
- HTML、CSS 或 JavaScript 的替代品。
- 跨平台原生 UI 框架。
- 低代码页面编辑器。
- 业务逻辑执行引擎。
- Agent Framework。
- 大模型推理框架。
- 通用业务数据库。
- 任意第三方组件插件平台。

Runtime 不提供业务级自定义组件、自定义 CSS 或任意 JavaScript 执行能力。

新的通用 UI 能力通过 Runtime 自身的版本迭代提供，并由所有业务系统共享。

## 4. 设计原则

### 4.1 Web Native

充分利用现代浏览器已经提供的成熟能力，不重复实现浏览器基础设施。

### 4.2 Zero Dependency

不引入任何第三方运行时库或构建依赖。

### 4.3 Protocol First

Agent 与 Runtime 之间通过明确、稳定、版本化的声明式协议通信。

### 4.4 Agent Agnostic

Runtime 不绑定任何特定大模型、Agent 产品或 Agent Framework。

### 4.5 Domain Agnostic

Runtime 不理解具体业务领域，也不包含领域知识和业务规则。

### 4.6 Local Interaction

确定性的交互在浏览器本地完成，不需要调用 Agent。

### 4.7 Shared Design System

所有业务系统共享组件、布局、交互规范、动画和无障碍设计。

### 4.8 Secure by Design

所有 Agent 生成的内容均视为不可信输入。

### 4.9 Simplicity First

优先采用最简单、可验证、可维护的实现方式，避免为尚不存在的需求进行抽象。

## 5. 系统总体架构

```
┌──────────────────────────────────────┐
│               Domain                 │
│                                      │
│  Business Rules / Data / Knowledge   │
│  Tools / Instructions / Brand        │
└──────────────────┬───────────────────┘
                   │
┌──────────────────▼───────────────────┐
│                Agent                 │
│                                      │
│  Intent / Planning / Execution       │
│  UI Generation                       │
└──────────────────┬───────────────────┘
                   │
           HTTP / SSE / WebACP
                   │
┌──────────────────▼───────────────────┐
│           GenUI Protocol             │
│                                      │
│  Structure / State / Binding         │
│  Action / Event / Patch              │
└──────────────────┬───────────────────┘
                   │
┌──────────────────▼───────────────────┐
│           GenUI Runtime              │
│                                      │
│  Renderer / Store / Actions          │
│  Registry / Theme / Persistence      │
└──────────────────┬───────────────────┘
                   │
┌──────────────────▼───────────────────┐
│            Web Platform              │
│                                      │
│  DOM / CSS / SVG / IndexedDB          │
│  Fetch / Web Crypto / Browser APIs   │
└──────────────────────────────────────┘
```

整个系统由三类通用基础设施组成：

1. Model：提供理解、推理和生成能力。
2. Agent：组织工具、执行任务和生成界面。
3. Runtime：提供界面渲染和用户交互能力。

Domain 是具体业务系统的核心差异化部分。

## 6. 技术选型

| 功能    | 技术                           |
| ----- | ---------------------------- |
| 编程语言  | TypeScript                   |
| 构建与打包 | Bun                          |
| 单元测试  | Bun Test                     |
| UI 渲染 | Native DOM API               |
| 布局    | CSS Flexbox / Grid           |
| 响应式设计 | CSS Container Queries        |
| 主题    | CSS Custom Properties        |
| 动画    | CSS / Web Animations API     |
| 事件    | EventTarget / DOM Events     |
| 本地存储  | IndexedDB / LocalStorage     |
| 网络通信  | Fetch / SSE / WebSocket      |
| 图形    | SVG / Canvas                 |
| 安全策略  | CSP / Allowlist / Validation |
| 部署方式  | Static Web Hosting           |

Bun 仅用于开发、构建、打包和测试，不作为浏览器运行时依赖。

最终构建产物为可直接部署的静态 Web 文件。

## 7. GenUI Protocol

协议是整个系统最重要的长期契约。

协议采用声明式 JSON，而不是允许 Agent 生成并执行任意前端代码。

协议包含以下核心概念：

| 概念         | 职责         |
| ---------- | ---------- |
| Structure  | 描述界面结构     |
| State      | 描述界面数据     |
| Binding    | 关联组件与状态    |
| Action     | 描述允许执行的动作  |
| Event      | 描述用户交互事件   |
| Patch      | 描述增量更新     |
| Capability | 描述可访问的外部能力 |

### 7.1 UI Document

```
{
  "version": 1,
  "id": "lesson",
  "revision": 1,
  "state": {
    "answer": "",
    "progress": 0.6
  },
  "root": {
    "id": "root",
    "type": "column",
    "children": [
      {
        "id": "heading",
        "type": "heading",
        "text": "English Practice"
      },
      {
        "id": "progress",
        "type": "progress",
        "value": {
          "bind": "progress"
        }
      },
      {
        "id": "question",
        "type": "text",
        "text": "Translate this sentence"
      },
      {
        "id": "answer",
        "type": "input",
        "bind": "answer"
      },
      {
        "id": "submit",
        "type": "button",
        "text": "Submit",
        "action": {
          "type": "dispatch",
          "name": "check_answer"
        }
      }
    ]
  }
}
```

以上为协议设计示例，具体字段在实现阶段通过协议规范确定。

### 7.2 Node

每个可更新的 UI 节点具有稳定且唯一的 ID。

节点包含：

- ID
- Component Type
- Properties
- Children
- Bindings
- Actions

节点类型和属性必须由 Runtime 定义。

未知组件或不合法的属性不得导致整个 Runtime 崩溃。

### 7.3 State

State 用于保存当前界面所需的数据和交互状态。

State 不等同于业务数据库。

组件通过声明式 Binding 读取或修改 State，不需要编写业务 JavaScript。

### 7.4 Patch

Agent 可以通过 Patch 修改特定节点或状态，而不需要重新生成整个 UI Document。

```
{
  "type": "patch",
  "document": "lesson",
  "baseRevision": 1,
  "revision": 2,
  "operations": [
    {
      "op": "setState",
      "path": "progress",
      "value": 0.7
    },
    {
      "op": "setProps",
      "id": "question",
      "props": {
        "text": "Next question"
      }
    }
  ]
}
```

基础 Patch 操作包括：

- Set State
- Set Properties
- Insert Node
- Remove Node
- Replace Node
- Move Node

Patch 必须进行合法性检查，并通过 Revision 机制检测乱序和过期更新。

不合法的 Patch 不应破坏当前有效界面。

## 8. Runtime 核心架构

Runtime 主要由以下模块组成。

### 8.1 Protocol

负责：

- TypeScript 类型定义。
- 协议版本管理。
- 输入数据验证。
- 消息及 Patch 验证。
- 协议兼容性。

### 8.2 Renderer

负责：

- 将 UI Tree 转换为 DOM。
- 管理节点 ID 与 DOM Element 的映射。
- 应用增量 Patch。
- 管理组件生命周期。
- 清理被删除节点的事件及订阅。

不引入 Virtual DOM。

不实现通用的组件树 Diff 算法。

通过稳定节点 ID、显式 Patch 和直接 DOM 更新实现增量渲染。

### 8.3 Store

负责：

- 保存界面状态。
- 提供状态读取与更新。
- 管理状态订阅。
- 实现单向及双向数据绑定。
- 通知相关组件更新。

状态变化只更新受影响的组件，不重新渲染整个界面。

### 8.4 Registry

负责：

- 注册内置组件。
- 定义组件属性。
- 定义组件事件。
- 定义组件渲染及更新方法。
- 校验组件输入。

Registry 是 Runtime 内部模块，不对业务系统开放任意组件注入能力。

### 8.5 Actions

负责：

- 处理用户事件。
- 执行本地动作。
- 向 Agent 分发语义事件。
- 调用已授权的业务能力。
- 管理动作执行状态与错误反馈。

### 8.6 Transport

负责：

- 与 Agent 建立连接。
- 接收 UI Document。
- 接收 Patch。
- 发送用户交互事件。
- 处理网络错误与重连。

Transport 与 Renderer 保持独立。

Runtime 不直接绑定 WebACP 或其他特定 Agent 协议，可以通过轻量适配器接入。

### 8.7 Persistence

负责：

- 缓存有效 UI Document。
- 保存必要的界面状态。
- 恢复最近一次有效界面。
- 管理缓存版本及生命周期。

### 8.8 Theme

负责：

- 加载品牌配置。
- 生成 CSS Design Tokens。
- 管理浅色与深色模式。
- 管理组件视觉规范。
- 保证合理的视觉对比度。

## 9. 组件系统

初始版本采用有限且通用的内置组件集合。

| 分类 | 组件                                                       |
| -- | -------------------------------------------------------- |
| 布局 | Row, Column, Grid, Stack, Spacer, Divider, Card, Scroll  |
| 文本 | Text, Heading, Caption, Badge, Markdown, Code            |
| 输入 | Input, Textarea, Select, Checkbox, Radio, Slider, Switch |
| 操作 | Button, Form                                             |
| 数据 | Table, List, Progress, Statistic, Chart                  |
| 导航 | Tabs, Accordion                                          |
| 媒体 | Image, Audio, Video                                      |
| 反馈 | Dialog, Toast, Alert, Spinner, Skeleton, Tooltip         |

优先使用原生 HTML 元素实现组件。

复杂组件通过基础组件组合实现。

图表优先使用原生 SVG。

Markdown 仅支持明确的安全语法子集，不允许原始 HTML 注入。

地图、富文本编辑器和复杂专业绘图工具不属于初始版本的必要能力。

组件是否纳入 Runtime，应根据其跨业务复用价值决定。

## 10. 本地交互与 Agent 交互

Runtime 区分两种交互类型。

### 10.1 Local Actions

无需 Agent 参与的确定性交互，例如：

- 输入文字。
- 修改选择项。
- 切换 Tab。
- 展开或折叠内容。
- 调整滑块。
- 打开或关闭弹窗。
- 表格排序与筛选。
- 简单条件判断。
- 更新本地状态。
- 表单基础验证。

这些交互应当具有即时响应能力，不消耗模型 Token，不依赖网络。

### 10.2 Remote Actions

需要 Agent 或业务服务参与的交互，例如：

- 理解用户意图。
- 评估训练结果。
- 制定学习计划。
- 生成新界面。
- 查询业务数据。
- 保存业务数据。
- 执行业务操作。

Remote Action 可以返回：

- State Update
- UI Patch
- UI Document
- Action Result
- Error

确定性的业务操作也可以通过预先注册的业务能力直接执行，不必经过大模型推理。

### 10.3 核心原则

确定性的事情交给 Runtime 或业务服务。

不确定性、语义理解和动态决策交给 Agent。

## 11. 品牌与主题系统

不同业务系统共享完全相同的 UI 组件、交互规范及布局系统。

业务系统只需要配置品牌信息。

```
{
  "brand": {
    "name": "Language Studio",
    "logo": "/logo.svg",
    "favicon": "/favicon.svg",
    "primaryColor": "#2563EB",
    "accentColor": "#60A5FA"
  },
  "appearance": {
    "mode": "system"
  }
}
```

品牌配置包括：

- 产品名称。
- Logo。
- Favicon。
- 主品牌色。
- 可选强调色。
- 外观模式偏好。

Runtime 负责生成并维护：

- Background
- Foreground
- Surface
- Border
- Primary
- Accent
- Muted
- Hover
- Selected
- Disabled
- Focus
- Success
- Warning
- Error

所有组件通过 CSS Variables 使用统一的 Design Tokens。

```
:root {
  --color-primary: #2563eb;
  --color-background: #ffffff;
  --color-foreground: #171717;
  --radius: 12px;
  --spacing-unit: 4px;
  --font-family: system-ui, sans-serif;
}
```

字体、间距、圆角、组件尺寸、动画和布局规范由 Runtime 统一管理。

业务系统不能通过自定义 CSS 修改组件行为或破坏统一设计规范。

品牌色需要经过校验，不满足合理对比度的配色应自动调整或使用安全回退值。

## 12. 数据与持久化

必须明确区分四类数据。

| 数据类别        | 存储位置                     | 权威来源            |
| ----------- | ------------------------ | --------------- |
| UI Document | IndexedDB                | Agent / Runtime |
| 临时交互状态      | Memory                   | Runtime         |
| 用户偏好        | LocalStorage / IndexedDB | Runtime         |
| 核心业务数据      | Domain Storage           | Business System |

UI Document 是业务状态的一种呈现，而不是业务状态本身。

删除 UI 缓存、重新生成界面或升级 Runtime，不应造成核心业务数据丢失。

Runtime 不以聊天历史作为业务数据库。

业务系统可以根据自身需求采用本地数据库、远程数据库或者同步机制。

Runtime 不规定具体业务数据库技术。

## 13. 流式渲染与更新

Runtime 应支持 Agent 持续生成和更新界面。

基本要求：

- 接收完整且经过验证的协议消息后再应用更新。
- 支持逐步添加界面节点。
- 支持增量修改组件属性和状态。
- 保持现有界面的可交互性。
- 避免不必要的 DOM 重建。
- 保留用户输入及输入焦点。
- 保留合理的滚动位置。
- 支持错误恢复和重新同步。

对于连续到达的更新，可利用 requestAnimationFrame 合并 DOM 操作。

网络断开时保留最近一次有效界面。

重新连接后，通过 Revision 或完整 Document Snapshot 恢复一致性。

## 14. 安全模型

Agent 生成的 UI Document、Patch、资源地址和 Action 均视为不可信输入。

### 14.1 禁止能力

- 任意 JavaScript 执行。
- eval 和 new Function。
- 未经校验的 HTML 注入。
- 内联事件处理器。
- 未经授权的网络请求。
- 任意读取本地文件。
- 任意读取其他业务系统的数据。
- 任意调用浏览器敏感能力。

### 14.2 输入校验

Runtime 必须校验：

- 协议版本。
- 节点类型。
- 节点 ID。
- 组件属性。
- State 数据类型。
- Binding 路径。
- Action 类型。
- URL 协议与资源来源。
- Patch 版本及操作合法性。

应限制 UI Tree 深度、节点数量、消息大小和更新频率，避免恶意输入导致资源耗尽。

### 14.3 Capability Control

业务系统在可信配置中声明允许访问的能力。

Agent 只能表达对已注册能力的调用意图，不能自行注册能力或扩大权限。

支付、删除数据、账户变更等高风险动作，需要可信的用户确认机制。

### 14.4 Isolation

不同业务系统应具有独立的 Origin 或明确的数据隔离边界。

共享 Runtime 代码不意味着共享用户身份、权限或业务数据。

### 14.5 Content Security Policy

部署时配置严格的 CSP。

限制脚本执行、资源加载和网络连接来源。

禁止不必要的动态代码执行能力。

## 15. 项目目录

```
genui/
├── package.json
├── index.html
├── src/
│   ├── protocol.ts
│   ├── renderer.ts
│   ├── store.ts
│   ├── registry.ts
│   ├── actions.ts
│   ├── transport.ts
│   ├── storage.ts
│   ├── theme.ts
│   ├── theme.css
│   ├── components/
│   │   ├── layout.ts
│   │   ├── text.ts
│   │   ├── input.ts
│   │   ├── data.ts
│   │   ├── media.ts
│   │   └── feedback.ts
│   └── main.ts
├── tests/
├── examples/
└── dist/
```

保持目录扁平。

在代码复杂度确实需要时才增加目录和抽象层。

不使用 Monorepo、复杂插件系统或额外构建工具。

## 16. 构建配置

```
{
  "name": "genui-runtime",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "bun ./index.html",
    "build": "bun build ./index.html --target browser --outdir dist --minify",
    "test": "bun test"
  },
  "dependencies": {},
  "devDependencies": {}
}
```

以上配置为参考，实际实现时应根据采用的 Bun 版本验证构建命令。

## 17. 代码规模目标

| 模块                      | 预计代码量 |
| ----------------------- | ----- |
| Protocol & Validation   | 300   |
| Renderer & Patch        | 500   |
| State & Binding         | 300   |
| Actions & Events        | 250   |
| Components & Registry   | 1,000 |
| CSS & Theme             | 700   |
| Transport & Persistence | 350   |
| 合计                      | 3,400 |

目标实现代码控制在 5,000 行以内。

以上为初步工程估算，不包括测试、示例、文档及复杂扩展组件，尚未通过实际实现验证。

## 18. 测试策略

测试应集中在 Runtime 的通用能力和稳定性，而不是具体业务页面。

### 18.1 协议测试

- 合法与非法 UI Document。
- 未知组件。
- 非法属性。
- 非法 Binding。
- 不兼容协议版本。
- 重复节点 ID。
- 乱序 Patch。
- 无效 Patch。

### 18.2 状态测试

- State 更新。
- 单向绑定。
- 双向绑定。
- 订阅与取消订阅。
- 批量更新。
- 组件删除后的资源释放。

### 18.3 浏览器交互测试

- 键盘操作。
- 输入焦点。
- 中文及日文 IME。
- 移动端触摸交互。
- 响应式布局。
- 深色模式。
- 流式 UI 更新。
- 弹窗焦点管理。
- 无障碍语义。

### 18.4 安全测试

- XSS 注入。
- 非法 URL。
- 非授权 Action。
- 恶意状态路径。
- 超大 UI Document。
- 超深节点嵌套。
- 高频 Patch。
- 跨业务数据隔离。

### 18.5 恢复测试

- 网络断开与重连。
- 页面刷新。
- 本地缓存恢复。
- 缓存损坏。
- 协议升级。
- 完整 Document 重新同步。

Bun Test 用于纯 TypeScript 模块测试。

DOM 行为和真实浏览器兼容性必须通过真实浏览器验证，不能仅依赖 Bun 单元测试。

## 19. 性能原则

- 不引入 Virtual DOM。
- 不重新渲染整个页面。
- 直接更新受影响的 DOM 节点。
- 使用 CSS 完成布局与视觉计算。
- 合并连续 DOM 更新。
- 及时释放事件监听器和状态订阅。
- 本地交互不等待 Agent 响应。
- 缓存最近一次有效界面。
- 避免频繁传输完整 UI Tree。

性能目标以真实浏览器测试为准，而不是单纯以代码行数或包体积判断。

## 20. 实施路线

### Phase 1：核心运行时

实现：

- Protocol
- Validation
- Registry
- Renderer
- State
- Binding
- Local Actions
- 基础布局、文本及表单组件

验收标准：能够将声明式 JSON 转换为完整可交互的 Web UI。

### Phase 2: Agent Integration

实现：

- Transport
- Remote Actions
- UI Patch
- Revision
- 流式更新
- 错误恢复

验收标准：Agent 可以动态生成和持续修改界面。

### Phase 3: Design System

实现：

- 统一组件库。
- Design Tokens。
- 品牌配置。
- 浅色及深色模式。
- 响应式布局。
- 无障碍支持。

验收标准：不同业务系统仅通过修改品牌配置，即可获得独立产品外观。

### Phase 4: Production Hardening

实现：

- Persistence。
- Capability Control。
- CSP。
- 异常输入防御。
- 跨浏览器验证。
- 性能测试。
- 完整安全测试。

验收标准：Runtime 能够作为独立业务系统的生产级通用基础设施使用。

## 21. 跨业务验证

至少使用三个不同领域验证 Runtime 的通用性：

1. 外语习得。
2. 记忆能力训练。
3. 市场营销训练。

不同领域可以具有完全不同的业务规则、训练方法、数据结构和 Agent Instructions。

但必须共享：

- 同一套 Runtime。
- 同一套 GenUI Protocol。
- 同一套组件库。
- 同一套交互规范。
- 同一套布局系统。
- 同一套视觉设计规则。

禁止为验证场景添加业务专属前端代码。

如果某个业务需求无法表达，应判断其是否属于值得纳入 Runtime 的通用能力，而不是直接引入业务级定制。

## 22. 最终验收标准

| 指标          | 目标               |
| ----------- | ---------------- |
| 平台          | Web Only         |
| 第三方依赖       | 0                |
| 构建工具        | Bun              |
| 实现语言        | TypeScript + CSS |
| 实现代码        | 5,000 行以内为目标     |
| 业务专属代码      | 0                |
| 前端框架依赖      | 0                |
| Virtual DOM | 不使用              |
| 动态 UI       | 支持               |
| 增量更新        | 支持               |
| 本地交互        | 支持               |
| Agent 交互    | 支持               |
| UI 缓存       | 支持               |
| 品牌配置        | 支持               |
| 深色模式        | 支持               |
| 协议版本管理      | 支持               |
| 任意代码执行      | 禁止               |

## 23. 长期愿景

GenUI Runtime 应当成为一个小型、稳定、长期可复用的软件基础设施。

当 Runtime 成熟之后，开发新的业务系统不再需要从头设计和维护前端应用。

新业务系统只需要提供：

1. Domain Knowledge
2. Business Rules
3. Data Model
4. Agent Instructions
5. Tools & Capabilities
6. Brand Configuration

Model 提供智能。

Agent 提供任务组织与执行能力。

Runtime 提供用户界面和交互能力。

Domain 提供真实的业务价值。

随着 Model 和 Agent 能力持续增强，建立在这套基础设施之上的业务系统也能够持续增强，而不需要反复重建前端应用。

最终目标不是创造一个新的前端框架，而是将前端开发从每一个业务系统的重复性成本，转变为所有业务系统共享的一次性基础设施投入。

**One Runtime. Multiple Domains. Zero Dependencies.**

---

End of Document

## **这份设计最关键的三个决策**

**主动限制 Runtime 的能力边界**

不做跨平台，不做插件生态，不做业务定制组件，不做任意代码执行。以此将系统复杂度长期控制在较低水平。

**协议比运行时实现更重要**

TypeScript 代码可以重构甚至重写，但 GenUI Protocol 应保持稳定，避免所有业务系统受到影响。

**业务复用率优先于 UI 定制自由度**

不同产品仅修改品牌配置，所有通用 UI 能力集中维护，让每次基础设施改进惠及全部业务。

我建议把这份文档作为 `DESIGN.md` 放在项目根目录。暂时不急于完善所有组件，而是先跑通 **Agent → Protocol → Runtime → User Interaction → Agent** 的完整闭环。

其中协议字段、构建命令及 3,400 行代码规模均属于参考设计，尚未经过实际实现验证。

最重要的是避免这个项目本身演变成一个需要长期投入大量精力维护的新前端框架。它应该是你未来开展不同业务的基础设施，而不是新的技术负担。