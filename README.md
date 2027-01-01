# dsh-ego-panel

## 中文

### 简介

给 DeepSeek Harness 用的右侧栏「ego 浏览器」插件：当助手通过 ego lite（`ego-browser`）操作网页时，在右侧栏显示网页实时画面，并允许在画面里点击、输入、切标签和处理系统弹窗；插件只跟随助手实际使用的浏览器空间，不自己新建空间或页面。

本仓库的宿主、工作进程和界面代码移植自开源项目 [2308087369/dsh-egolite](https://github.com/2308087369/dsh-egolite)（1.4.3，提交 `f7d0679`，作者 Bo Chen，MIT 许可），许可证和改动清单见 `LICENSE`、`THIRD_PARTY_NOTICES.md`。

### 支持的 Harness 版本与接口

- 目标接口：DeepSeek Harness 0.3.0-rc.5 的插件和 web 客户端插件机制。
- 服务端入口：`lib/index.js`，导出 `inject = ['webServer']`、`apply(ctx, config)`、`ROUTE_BASE`、`ROUTES`、`EgoBridge`、`SessionStore`、`findEgoCli` 等。
  - 向 `ctx.webServer` 注册三个本机路由（精确匹配）：
    - `/dsh-ego-panel/events`（SSE 事件流）
    - `/dsh-ego-panel/action`（界面发起的操作）
    - `/dsh-ego-panel/tool-use`（记录工具使用提示）
  - 监听 `tools/execute`：识别助手对 `ego-browser` 的命令调用和输出，决定当前会话对应的浏览器空间并启动/连接工作进程。
  - 每个空间启动一个 `ego-browser nodejs` 子进程运行 `lib/bridge.mjs`，经本机回环 TCP 用按行 JSON 通信；`lib/space.js` 负责从命令文本、脚本引用和输出里识别空间。
- 客户端入口：`lib/client.js`，`package.json` 的 `dsh.client.inject` 声明依赖 `@deepseek-ai/dsh-client-ui-renderer` 和 `@deepseek-ai/dsh-client-ui-sidebar-right`，`platform: "web"`。客户端导出 `inject = ['slots', 'sidebarRight', 'sidebarRightTabs']`，注册右侧栏标签页（标题「ego 浏览器」）及 `sidebar.right.pane.tab`、`sidebar.right.pane.tab.title` 插槽。标签 id / kind 为 `dsh-ego-panel`。

### 安装

本仓库尚未发布到 npm，且不包含 ego lite 本体（需要另行安装 `ego-browser`）。按 Harness 0.3.0-rc.5 的 profile / 配置补丁加载：

```yaml
- insert:
    - id: workbench-ego-panel
      name: 'dsh-ego-panel'
```

`ego-browser` 的查找顺序：环境变量 `EGO_BROWSER_PATH`、`PATH`、用户目录 `~/.local/share/ego/active_version_dir/ego-browser`、Windows 下的 `C:\Program Files\Citro Labs\ego lite\Application\Current\ego-browser.exe`。

### 用法

- 助手在会话里实际用 `ego-browser` 启动或使用某个空间后，右侧栏才出现/接入该空间的实时画面；打开面板本身不会启动 ego。
- 在画面里可以直接点击、键盘输入、切换/新建/关闭标签、前进后退和输入地址；助手操作和人工操作有切换状态提示，人工接管后可点「完成后告诉助手继续」交还。
- 助手调用 `handOff()` 或页面出现文件选择、摄像头/定位授权等系统窗口时，插件会提示到 ego 窗口处理或把窗口交给使用者。
- 页面关闭或断开后回到引导页，助手再次使用浏览器时会自动接回。

### 配置项

`apply(ctx, config)` 支持以下数值配置（都会做上下限保护）：

| 配置项 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `frameQuality` | `92` | 30–95 | 画面帧 JPEG 质量 |
| `frameMaxWidth` | `3200` | 320–3840 | 画面最大宽度 |
| `frameMaxHeight` | `2000` | 240–2160 | 画面最大高度 |
| `frameIntervalMs` | `90` | 50–1000 | 画面帧最小间隔（毫秒） |
| `handOffTimeoutMs` | `30000` | 1–120000 | 交给使用者操作后等待继续的超时（毫秒） |
| `reclaimTimeoutMs` | `30000` | 10–120000 | 收回操作权等待超时（毫秒） |
| `reclaimGraceMs` | `2000` | 0–60000 | 收回前的宽限时间（毫秒） |

环境变量：

| 环境变量 | 说明 |
| --- | --- |
| `WORKBENCH_EGO_PANEL_DATA_DIR` | 插件数据目录（会话与空间映射 `sessions.json`），默认 `$DSH_HOME/plugins-data/ego-panel` |
| `EGO_BROWSER_PATH` | `ego-browser` 可执行文件路径覆盖 |
| `DSH_HOME` | Harness 数据根目录 |

### 测试

```bash
node --test
```

测试使用 `fixtures/fake-ego.mjs` 模拟 `ego-browser`，联调真实回环协议、宿主路由、工作进程和客户端状态机；全部本地运行，不访问真实 ego 或外网。Windows 上依赖 shebang 的假 ego 用例会跳过。

### 已知限制

- 依赖 ego lite 的 `ego-browser` CLI 及其 `nodejs -e` 运行方式、空间列表输出格式和回环连接协议；ego lite 升级后可能需要适配。
- 只支持跟随助手已经创建/使用的空间，不提供新建空间、手动映射或独立浏览器功能。
- 实时画面是帧流方案，不保证与原生浏览器 100% 同步；高 DPI、复杂弹窗或极端网络环境下可能出现延迟或重连。
- 插件数据目录只保存会话到空间的映射，不保存网页内容、输入或截图。

### 与原内部实现的边界

- 移植时去掉了上游的 `egolite` 工具、任务空间下拉框和手动映射、默认空间、嵌入／只读切换、受控特效开关、分辨率徽标和 `Page.bringToFront`，改为按工作台右侧栏集成（路由前缀 `/dsh-ego-panel`）。
- 原内部工作台的路由前缀、环境变量、临时目录和全局变量前缀已改成通用名（`/dsh-ego-panel`、`WORKBENCH_EGO_PANEL_DATA_DIR`、`dsh-ego-*`、`__DSH_EGO_*`）；管理提示里的产品名改为「本程序」。
- 不包含原工作台的安装器、脚本、技能、文档或任何内部地址、账号、证书；原来依赖内部脚本/文档/技能的接线测试已删除，改为只检查本仓库自己的包声明、路由、文档和上游声明。

---

## English

### Overview

A right-sidebar "ego browser" plugin for DeepSeek Harness: while the assistant operates web pages through ego lite (`ego-browser`), it shows a live page view in the right sidebar and lets you click, type, switch tabs, and handle system dialogs directly in that view. The plugin only follows browser spaces actually used by the assistant; it never creates spaces or pages on its own.

The host, worker, and UI code in this repository is ported from the open-source project [2308087369/dsh-egolite](https://github.com/2308087369/dsh-egolite) (1.4.3, commit `f7d0679`, author Bo Chen, MIT license). See `LICENSE` and `THIRD_PARTY_NOTICES.md` for the license and the change list.

### Supported Harness version and interface

- Target interface: the plugin and web client plugin mechanisms of DeepSeek Harness 0.3.0-rc.5.
- Server entry: `lib/index.js`, exporting `inject = ['webServer']`, `apply(ctx, config)`, `ROUTE_BASE`, `ROUTES`, `EgoBridge`, `SessionStore`, `findEgoCli`, and others.
  - Registers three exact local routes on `ctx.webServer`:
    - `/dsh-ego-panel/events` (SSE event stream)
    - `/dsh-ego-panel/action` (actions initiated by the UI)
    - `/dsh-ego-panel/tool-use` (records tool-use hints)
  - Listens to `tools/execute`: recognizes the assistant's `ego-browser` commands and outputs to determine the browser space for the session and start/connect the worker process.
  - Starts one `ego-browser nodejs` child process per space running `lib/bridge.mjs`, communicating over loopback TCP with line-delimited JSON; `lib/space.js` identifies spaces from command text, referenced scripts, and output.
- Client entry: `lib/client.js`. The `dsh.client.inject` field in `package.json` declares dependencies on `@deepseek-ai/dsh-client-ui-renderer` and `@deepseek-ai/dsh-client-ui-sidebar-right`, with `platform: "web"`. The client exports `inject = ['slots', 'sidebarRight', 'sidebarRightTabs']` and registers the right-sidebar tab (title "ego 浏览器") plus the `sidebar.right.pane.tab` and `sidebar.right.pane.tab.title` slots. The tab id / kind is `dsh-ego-panel`.

### Installation

This repository has not been published to npm yet, and it does not bundle ego lite itself (install `ego-browser` separately). Load it through the Harness 0.3.0-rc.5 profile / config patch:

```yaml
- insert:
    - id: workbench-ego-panel
      name: 'dsh-ego-panel'
```

`ego-browser` is located in this order: the `EGO_BROWSER_PATH` environment variable, `PATH`, `~/.local/share/ego/active_version_dir/ego-browser` in the user directory, and on Windows `C:\Program Files\Citro Labs\ego lite\Application\Current\ego-browser.exe`.

### Usage

- The live view appears or attaches in the right sidebar only after the assistant actually starts or uses a space with `ego-browser`; opening the panel alone does not start ego.
- In the live view you can click, type, switch/create/close tabs, navigate back and forward, and enter addresses. A status banner indicates whether the assistant or a person is in control; after taking over manually, click "完成后告诉助手继续" to hand control back.
- When the assistant calls `handOff()` or a page opens a system dialog such as file selection or camera/location permission, the plugin prompts you to handle it in the ego window or hands the window over to you.
- After a page closes or disconnects, the panel returns to the guide page and reconnects automatically the next time the assistant uses the browser.

### Configuration

`apply(ctx, config)` accepts the following numeric options (all are clamped to the listed ranges):

| Option | Default | Range | Description |
| --- | --- | --- | --- |
| `frameQuality` | `92` | 30–95 | JPEG quality of frame captures |
| `frameMaxWidth` | `3200` | 320–3840 | Maximum frame width |
| `frameMaxHeight` | `2000` | 240–2160 | Maximum frame height |
| `frameIntervalMs` | `90` | 50–1000 | Minimum interval between frames (ms) |
| `handOffTimeoutMs` | `30000` | 1–120000 | Timeout waiting for the user to continue after a hand-off (ms) |
| `reclaimTimeoutMs` | `30000` | 10–120000 | Timeout waiting when reclaiming control (ms) |
| `reclaimGraceMs` | `2000` | 0–60000 | Grace period before reclaiming control (ms) |

Environment variables:

| Variable | Description |
| --- | --- |
| `WORKBENCH_EGO_PANEL_DATA_DIR` | Plugin data directory (session-to-space mapping `sessions.json`); defaults to `$DSH_HOME/plugins-data/ego-panel` |
| `EGO_BROWSER_PATH` | Overrides the path to the `ego-browser` executable |
| `DSH_HOME` | Harness data root |

### Tests

```bash
node --test
```

Tests use `fixtures/fake-ego.mjs` to simulate `ego-browser` and exercise the real loopback protocol, host routes, worker process, and client state machine. Everything runs locally without contacting the real ego or the network. Fake-ego cases that rely on a shebang are skipped on Windows.

### Known limitations

- Depends on the `ego-browser` CLI of ego lite, its `nodejs -e` execution mode, its space-list output format, and its loopback protocol; an ego lite upgrade may require adjustments.
- Only follows spaces already created/used by the assistant; there is no space creation, manual mapping, or standalone browser feature.
- The live view is frame-stream based and is not guaranteed to be 100% in sync with the native browser; high-DPI displays, complex dialogs, or extreme network conditions may cause latency or reconnects.
- The plugin data directory only stores the session-to-space mapping; it does not store page contents, input, or screenshots.

### Boundaries relative to the original internal implementation

- During porting, the upstream `egolite` tool, task-space dropdown and manual mapping, default space, embed/read-only switch, controlled-effects switch, resolution badge, and `Page.bringToFront` were removed, and integration was adapted to the workbench right sidebar (route prefix `/dsh-ego-panel`).
- The original internal workbench's route prefix, environment variables, temporary directories, and global-variable prefixes were renamed to neutral names (`/dsh-ego-panel`, `WORKBENCH_EGO_PANEL_DATA_DIR`, `dsh-ego-*`, `__DSH_EGO_*`); the product name in the admin warning was changed to "this application".
- The original workbench's installer, scripts, skills, docs, and any internal addresses, accounts, or certificates are not included; wiring tests that depended on internal scripts/docs/skills were removed and replaced with checks limited to this repository's own package declaration, routes, documentation, and upstream notices.
