# DataStudio 插件系统架构与标准规范设计（v2.0）

> 本文记录设计目标与实施路线，不是外部插件的可用接口清单。开发、打包与验收请以[外部插件开发规范](plugin-development-guide.md)为入口。

> **状态**：设计草案（待评审后实施）  
> **适用范围**：DataStudio 全部扩展工具与第三方能力（移除全部内置插件，统一为外部标准 `.sstplugin` 插件体系）

---

## 1. 设计目标与核心原则

1. **彻底插件化（All-External）**：移除全部内置插件（包括原 `src/plugins/builtin/` 与 `src/features/main/ToolsPanel/` 下的非数据库工具），所有非数据库核心能力（JSON 格式化、JSON/Text Diff、二维码、Unicode 编解码、局域网文件接收、Skill 管理、命令库等）统一按外部 `.sstplugin` 标准开发、打包与运行。应用安装包可预置官方签名插件包并在首次启动/按需时自动安装，但**运行时与第三方插件完全同权同构**。
2. **强沙箱隔离（Zero-Trust Sandbox）**：所有插件均运行在独立的 WebView `iframe` 沙箱与受控自定义协议（`plugin://` / `http://plugin.localhost`）中，无法直接访问宿主 DOM、`window`、`localStorage`、Pinia/Zustand Store 或任意 Tauri IPC 命令。
3. **最小权限与默认断网（Least Privilege & Default-Offline）**：
   - 插件必须在 `manifest.json` 中显式声明所需权限。
   - **网络默认完全禁止**（CSP `connect-src 'none'`）；仅当插件声明 `network:http` 等网络权限并经用户授权后，才按域名/策略放开。
4. **标准化宿主环境与 API（Unified Host Runtime）**：宿主提供统一的消息通信桥（`sst:plugin-rpc`）与官方 `@datastudio/plugin-sdk`，覆盖存储、UI 交互、主题同步、剪贴板、文件对话框、受控后台能力与事件总线。
5. **类 MCP 能力开放（Plugin-as-MCP-Provider）**：插件可声明并暴露标准化的 **Tools（工具）**、**Resources（只读上下文资源）** 与 **Prompts（提示词模板）**，宿主 AI 助手（`ai/agent_loop.rs`）可直接发现、安全门禁审批并调用插件能力，实现“插件能力 + AI Agent”联动。

---

## 2. 总体架构

```mermaid
flowchart TB
    subgraph Host["宿主应用 (DataStudio Main Window)"]
        UI["插件挂载容器<br/>WorkspaceTab / DockRight / Modal / HeadlessHost"]
        RPC["PluginRpcGateway<br/>(权限校验 + 命名空间隔离 + 速率/大小限制)"]
        AI["AI Agent 助手<br/>(AiAssistantPanel + agent_loop.rs)"]
        McpBridge["PluginMcpBridge<br/>(工具发现 / 参数校验 / 人工确认 / 调用路由)"]
    end

    subgraph Sandbox["插件运行沙箱 (iframe + sandbox)"]
        PluginUI["插件 UI 页面<br/>(plugin://&lt;id&gt;/dist/index.html)"]
        PluginWorker["插件后台/MCP 入口<br/>(Headless iframe 或 WebWorker)"]
        SDK["@datastudio/plugin-sdk<br/>(postMessage RPC Client)"]
    end

    subgraph Backend["Tauri Rust 后端"]
        Proto["plugin:// 协议处理器<br/>(路径防穿越 + 强制 CSP 注入)"]
        PkgSvc["PluginPackageService<br/>(ZIP/SHA256/SemVer/ZipBomb 防护)"]
        KvStore["SQLite: plugin_kv_store<br/>(按 plugin_id 硬隔离)"]
        InstalledDB["SQLite: installed_plugins<br/>(manifest / 授权权限 / MCP 工具索引)"]
        SysCap["受控系统能力网关<br/>(Dialog / LAN Receiver / Terminal / HTTP Proxy)"]
    end

    UI --> RPC
    AI <--> McpBridge
    McpBridge --> RPC
    RPC <-->|postMessage sst:plugin-rpc| SDK
    SDK --- PluginUI
    SDK --- PluginWorker
    PluginUI -->|静态资源加载| Proto
    Proto --> PkgSvc
    RPC -->|Tauri Command| SysCap
    RPC -->|绑定宿主侧 plugin_id| KvStore
    PkgSvc --> InstalledDB
```

---

## 3. 运行环境与挂载规范

### 3.1 沙箱隔离机制
* **DOM 与 JS 隔离**：外部插件渲染在 `<iframe sandbox="allow-scripts allow-forms allow-downloads">` 中，**严禁授予 `allow-same-origin`、`allow-top-navigation`、`allow-popups-to-escape-sandbox`**，确保插件拥有独立的不透明源（Opaque Origin），彻底隔绝宿主 Cookie、IndexedDB、`localStorage` 与 DOM 访问。
* **协议与静态资源映射**：
  * macOS / Linux：`plugin://<plugin-id>/<asset-path>`
  * Windows WebView2：`http://plugin.localhost/<plugin-id>/<asset-path>`
  * 后端 [main.rs](file:///d:/test-workspace/simple-salesforce-tool/src-tauri/src/main.rs) 统一校验插件是否已安装且处于 `enabled = true` 状态，并执行路径规范化与目录前缀校验（防 `..` 路径穿越）。
* **强制响应头（CSP & 安全头）**：
  * `X-Content-Type-Options: nosniff`
  * `Referrer-Policy: no-referrer`
  * **默认离线 CSP**（未授权 `network:http`）：
    ```http
    Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-ancestors http://127.0.0.1:* http://localhost:* https://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost; base-uri 'none';
    ```
    > 注：允许 `'wasm-unsafe-eval'` 与 `worker-src 'self' blob:` 以支持插件在沙箱内运行 WebAssembly 与 Web Worker 处理本地计算密集型任务，同时仍严格禁止 JS `eval` 与任何远程脚本加载。
  * **授权网络后的 CSP**（已授权 `network:http`）：
    将 `connect-src 'none'` 放宽为 `connect-src https: http: wss: ws:`（或进一步收紧为 `manifest.networkDomains` 白名单域名），其余 `script-src` 保持锁定，禁止加载远程不可信脚本。

### 3.2 挂载目标（`mountTargets`）
宿主提供 4 种标准挂载容器，统一由 `PluginRuntimeProvider` 注入上下文：
1. `workspace-tab`：中央工作区平级 Tab（受 `allowMultipleTabs` 控制：为 `false` 时重复打开仅聚焦已有 Tab）。
2. `dock-right`：右侧浮岛停靠面板（与 AI 助手共享侧栏停靠槽位）。
3. `modal`：居中浮岛独立弹窗（适用于轻量级工具/配置向导）。
4. `headless`（无头后台运行态）：仅当插件声明了 MCP 能力且当前未在 UI 挂载时，由宿主在不可见的隐藏 `iframe` 中按需拉起执行，执行完毕或空闲超时（如 60s）后自动销毁释放内存。

### 3.3 生命周期钩子
所有插件通过 SDK 注册标准生命周期回调：
* `onInit(ctx)`：握手完成，接收 `pluginId`、已授权 `grantedPermissions`、初始 `theme`、`locale` 与 `launchParams`。
* `onActivate(launchParams?)`：插件视图被用户激活或聚焦时触发。
* `onDeactivate()`：插件视图切出或关闭前触发（可用于保存草稿）。
* `onThemeChange(theme)`：宿主暗色/亮色主题或 CSS 变量变化时实时推送。
* `onMcpToolCall(name, args)`：宿主 AI 助手调用插件暴露的 MCP 工具时触发。

### 3.4 计算密集型逻辑与宿主防阻塞规范
1. **插件内计算分层**：
   * **Web Worker（首选）**：大 JSON/文本 Diff、AST 解析、编码转换等 CPU 密集型任务必须在插件沙箱内的 Web Worker 中执行，避免阻塞插件自身 UI 或 WebView 渲染线程。
   * **WebAssembly (WASM) + Worker**：原生级重计算（如大文件流式解析、加解密、压缩、图像处理）鼓励使用 Rust/C++ 编译为 `.wasm` 随 `dist/` 打包，并在 Worker 中加载。
   * **宿主受控原生产能**：涉及 OS 级多线程、Socket 监听或大文件原生 IO 的能力，严禁插件自带原生二进制，统一由宿主 Rust 后端通过 `tokio::task::spawn_blocking` 提供受控能力接口。
2. **宿主防阻塞硬性要求**：
   * **后端异步化**：[plugin_commands.rs](file:///d:/test-workspace/simple-salesforce-tool/src-tauri/src/commands/plugin_commands.rs) 中的所有插件命令（ZIP 校验解压、安装卸载、KV 读写）**必须改造为 `pub async fn` + `spawn_blocking`**，严禁同步阻塞 Tauri 主线程。
   * **RPC 限流与载荷上限**：`PluginRpcGateway` 必须对单条 `postMessage` 载荷大小（如 `<= 4MB`）及调用频率进行限流保护，防止异常插件高频发消息拖垮宿主 UI 线程。
   * **实例休眠/数量限制**：同时打开的插件 `iframe` 实例设上限或后台非活跃 Tab 休眠策略，防止 WebView 内存无限膨胀。

### 3.5 多实例运行与 KV 并发控制
1. **单实例 vs 多实例策略（`allowMultipleTabs`）**：
   * 工具/服务类插件（如局域网接收、Skill 管理、二维码）默认 `allowMultipleTabs: false`，重复打开仅激活已有 Tab，从源头避免状态冲突。
   * 文档/对比类插件（如 JSON 格式化、Text Diff）可声明 `allowMultipleTabs: true`。
2. **多实例存储隔离与竞争防护**：
   * **插件级共享存储（`ctx.storage`）**：底层 `plugin_kv_store` 按 `(plugin_id, storage_key)` 存储。SQLite 事务保证不会损坏数据，但多实例同时读写同一 Key 会产生“后写覆盖”逻辑竞争。因此宿主必须提供 **`ctx.storage.onChange(key, cb)`** 变更广播，以及可选的**乐观锁/原子更新**或**按 `instanceId` 隔离的临时会话状态（`ctx.sessionStorage`）**——多实例各自的草稿/编辑态存内存或 `instanceId` 命名空间，共享配置存 `ctx.storage`。

---

## 4. 权限体系与安全策略

### 4.1 标准化权限清单（`PluginPermission`）

| 权限标识 | 风险等级 | 能力说明 | 用户授权提示 |
| :--- | :--- | :--- | :--- |
| `storage` | 低 | 读写当前插件专属的 `plugin_kv_store` 持久化键值 | 允许保存插件配置与本地历史记录 |
| `clipboard:read` | 中 | 读取系统剪贴板文本 | 允许读取您剪贴板中的文本内容 |
| `clipboard:write` | 低 | 向系统剪贴板写入文本或图片 | 允许向剪贴板写入结果 |
| `dialog:open` | 中 | 呼出系统文件/目录选择框并读取用户选中的文件 | 允许通过文件选择器读取本地文件 |
| `dialog:save` | 低 | 呼出系统保存文件对话框导出内容 | 允许将插件生成的内容保存至本地 |
| `workspace:read` | 中 | 读取当前激活数据源摘要、编辑器选中文本/语句 | 允许读取当前数据库名称与编辑器选区 |
| `workspace:write` | 高 | 向当前 SQL/SOQL 编辑器插入文本 | 允许向您的查询编辑器插入代码 |
| `network:http` | 高 | 解除 CSP 断网限制，允许向外部 HTTP/WS 发起请求 | **允许访问互联网**（可限定白名单域名） |
| `network:lan-receiver` | 高 | 启停宿主局域网 HTTP 文件接收服务 | 允许在局域网内开启端口接收文件 |
| `terminal:send` | 高 | 向底部集成终端发送预填命令（不自动越权执行危险指令） | 允许向集成终端发送命令文本 |
| `ai:provider` | 中 | 向宿主 AI 助手注册 MCP Tools / Resources / Prompts | 允许 AI 助手发现并调用该插件提供的工具 |

> **注**：`ui.notify`、`ui.confirm`、`ui.closeSelf`、`theme.get` 属于基础无害宿主交互能力，无需额外权限声明。

### 4.2 安装审批、权限裁剪与运行时校验
1. **安装时按项审批**：解析 `.sstplugin` 后，安装弹窗展示插件信息、SHA-256 摘要、风险等级以及权限列表，**允许用户取消勾选非必要的可选权限**；确认后仅将用户实际批准的 `granted_permissions` 写入 `installed_plugins`。
2. **升级权限增量审计**：升级已有插件时，若新版本申请了旧版本未授予的新权限，必须高亮提示新增权限并要求二次确认。
3. **运行时双端校验**：
   * **前端网关（`PluginRpcGateway`）**：每次 `postMessage` 调用前校验 `event.source === iframe.contentWindow` 与 `grantedPermissions`；`reply` 目标 origin 严格校验。
   * **后端鉴权（Rust）**：所有插件专属命令（如 `plugin_kv_*`）**严禁信任插件自身传参的 `plugin_id`**，必须由宿主可信上下文绑定真实 `plugin_id`；插件侧无法直接调用未列入白名单的任何 Tauri Command。
4. **防恶意包校验（`PluginPackageService`）**：
   * 校验 `manifest.json` 合法性（`id` 格式、`apiVersion` SemVer 范围、`permissions` 枚举白名单）。
   * 校验解压限制：单文件上限（如 `20MB`）、总解压大小上限（如 `100MB`）、文件条目数上限（如 `2000` 个），严防 Zip Bomb。

---

## 5. 宿主标准 API 能力（`@datastudio/plugin-sdk`）

插件通过 `ctx` 访问标准化异步 API（全部基于 `sst:plugin-rpc` 协议）：

```ts
export interface PluginSdkContext {
  readonly pluginId: string;
  readonly version: string;
  readonly grantedPermissions: readonly PluginPermission[];

  storage: {
    get<T = unknown>(key: string): Promise<T | null>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    remove(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };

  ui: {
    notify(message: string, tone?: "info" | "success" | "warning" | "error"): Promise<void>;
    confirm(options: { title: string; message: string; confirmText?: string; danger?: boolean }): Promise<boolean>;
    openPlugin(pluginId: string, params?: Record<string, unknown>): Promise<void>;
    closeSelf(): Promise<void>;
  };

  theme: {
    getCurrent(): Promise<{ mode: "light" | "dark"; tokens: Record<string, string> }>;
    onChange(handler: (theme: { mode: "light" | "dark"; tokens: Record<string, string> }) => void): () => void;
  };

  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
    writeImage(dataUrl: string): Promise<void>;
  };

  fs: {
    openFile(options?: { multiple?: boolean; filters?: Array<{ name: string; extensions: string[] }> }): Promise<Array<{ name: string; contentBase64: string }> | null>;
    saveFile(options: { defaultName: string; contentBase64: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<boolean>;
  };

  workspace: {
    getActiveSourceSummary(): Promise<{ id: string; name: string; sourceType: string } | null>;
    getActiveEditorSelection(): Promise<string>;
    insertTextToActiveEditor(text: string): Promise<void>;
  };

  events: {
    emit<T = unknown>(eventName: string, payload: T): Promise<void>;
    on<T = unknown>(eventName: string, handler: (payload: T) => void): () => void;
  };

  capabilities: {
    // 受控宿主能力（按权限开放，如 lan-receiver 控制、terminal 命令填充）
    invoke<T = unknown>(capabilityName: string, payload?: Record<string, unknown>): Promise<T>;
  };

  mcp: {
    // 注册本插件提供的类 MCP 工具处理器
    registerToolHandler(toolName: string, handler: (args: Record<string, unknown>) => Promise<McpToolCallResult>): () => void;
    registerResourceHandler(uri: string, handler: () => Promise<McpResourceResult>): () => void;
  };
}
```

---

## 6. 类 MCP（Model Context Protocol）能力设计

### 6.1 设计目标
让插件不仅仅是“人工点击使用的 UI 页面”，而是**宿主 AI 助手的能力扩展源**。例如：
* JSON 格式化/Diff 插件可向 AI 提供 `format_and_validate_json`、`diff_json_objects` 工具；
* 二维码插件可向 AI 提供 `generate_qr_code` 工具；
* 局域网文件接收插件可向 AI 提供 `list_received_files` 资源与 `get_lan_upload_url` 工具；
* Skill 管理插件可向 AI 提供 `search_local_skills` 工具。

### 6.2 清单声明（`manifest.json`）
插件在 `manifest.json` 中声明 `mcp` 节点（需同时申请 `ai:provider` 权限）：

```json
{
  "mcp": {
    "tools": [
      {
        "name": "diff_json",
        "title": "对比两个 JSON 结构差异",
        "description": "输入两段 JSON 字符串，返回结构化的字段增删改差异摘要。",
        "readOnly": true,
        "requiresConfirmation": false,
        "inputSchema": {
          "type": "object",
          "properties": {
            "leftJson": { "type": "string", "description": "基准 JSON" },
            "rightJson": { "type": "string", "description": "目标 JSON" }
          },
          "required": ["leftJson", "rightJson"]
        }
      }
    ],
    "resources": [
      {
        "uri": "plugin://com.datastudio.lan-receiver/status",
        "name": "局域网接收服务状态",
        "mimeType": "application/json"
      }
    ]
  }
}
```

### 6.3 宿主 AI 助手发现与调用链路

```mermaid
sequenceDiagram
    participant User as 用户
    participant Agent as Rust AI Agent Loop
    participant Bridge as Frontend PluginMcpBridge
    participant Sandbox as Plugin Sandbox (UI 或 Headless)

    Note over Agent,Bridge: 1. 工具发现阶段
    Agent->>Agent: 读取已启用且授予 ai:provider 权限的插件工具
    Agent->>Agent: 生成统一工具名 plugin__<id>__<toolName> 注入 LLM Tools

    Note over User,Sandbox: 2. 工具调用与安全门禁
    User->>Agent: 发送指令（如：帮我对比这两段 JSON 差异）
    Agent->>Agent: LLM 返回 ToolCall(plugin__com_ds_json_diff__diff_json)
    alt requiresConfirmation == true
        Agent-->>User: 发射确认事件，等待用户点击允许
    end
    Agent->>Bridge: Tauri Event: ai:invoke-plugin-tool (callId, pluginId, toolName, args)
    Bridge->>Bridge: 校验插件启用状态与 ai:provider 权限
    alt 插件未打开
        Bridge->>Sandbox: 在 Headless 隐藏容器中拉起插件入口并等待 ready
    end
    Bridge->>Sandbox: postMessage: mcp.callTool(toolName, args) (支持 progress 续期 / 超时控制)
    Sandbox-->>Bridge: 返回 McpToolCallResult (text / json / error)
    Bridge->>Agent: invoke("submit_plugin_tool_result", { callId, result })
    Agent->>Agent: 截断超长输出 (MAX_TOOL_OUTPUT_CHARS) 并继续 LLM 推理
    Agent-->>User: 输出最终回答
```

### 6.4 命名与安全隔离规则
1. **工具命名映射**：LLM 函数名仅支持 `[a-zA-Z0-9_-]`，后端将插件工具映射为 `plugin__<idx>__<toolName>` 或 `plugin__<sanitized_id>__<toolName>`，并在 `PluginToolRegistry` 中维护双向映射，防止插件冒充宿主内置数据库工具（如 `execute_query`）。
2. **输出防注入与截断**：插件返回的 `McpToolCallResult` 经由后端 `truncate_tool_output` 截断（上限 `12,000` 字符），并标记来源为外部插件工具输出。
3. **写操作/高危工具二次确认**：若插件工具声明 `requiresConfirmation: true`（或 `readOnly: false`），`agent_loop.rs` 复用现有的确认门禁流程，必须由用户在前端明确确认后才下发执行。

---

## 7. 插件开发规范与构建标准

### 7.1 标准目录结构（外部插件工程）
```text
my-plugin/
├── manifest.json          # 插件清单（必填）
├── icon.svg               # 插件图标（推荐）
├── package.json
├── vite.config.ts         # base: "./" 相对路径构建
├── src/
│   ├── main.tsx           # 挂载 UI 并接入 @datastudio/plugin-sdk
│   └── ...
└── dist/                  # 构建产物（打包进 .sstplugin）
    ├── index.html         # 对应 manifest.entry
    └── assets/
```

### 7.2 `manifest.json` 完整规范（v2.0）
```json
{
  "id": "com.datastudio.json-formatter",
  "name": "JSON 格式化",
  "version": "1.0.0",
  "apiVersion": "^2.0.0",
  "description": "支持 JSON 校验、格式化、压缩与树形预览。",
  "author": "DataStudio",
  "category": "dev-tool",
  "mountTargets": ["workspace-tab"],
  "allowMultipleTabs": true,
  "permissions": ["storage", "clipboard:write", "workspace:read", "ai:provider"],
  "networkDomains": [],
  "entry": "dist/index.html",
  "icon": "icon.svg",
  "mcp": {
    "tools": []
  }
}
```

### 7.3 开发、调试与打包（`.sstplugin`）
1. **构建要求**：插件前端产物必须使用**相对路径**（Vite 中配置 `base: "./"`），禁止引用外部 CDN 脚本或绝对根路径 `/assets/...`。
2. **本地开发调试模式**：在插件中心开启“开发者模式”后，支持加载本地 Vite Dev Server（仅限 `http://localhost:<port>`）或本地未压缩目录热重载调试；生产环境仅允许安装 `.sstplugin` 压缩包。
3. **打包格式（`.sstplugin`）**：本质为标准 ZIP 归档，根目录必须包含 `manifest.json` 与 `entry` 指向的静态资源目录（如 `dist/`）。宿主提供标准打包 CLI 脚本（如 `pnpm pack:plugin <dir>`），自动校验 `manifest.json` Schema、检查无外链脚本后生成 `<id>-<version>.sstplugin` 与 `.sha256` 校验文件。

---

## 8. 后续实施路线图

| 阶段 | 核心交付物 |
| :--- | :--- |
| **Phase 1：安全基线与 Core 重构** | 升级 `manifest.json` v2 Schema、后端 CSP 响应头注入、ZipBomb 防护、按项权限审批 UI、宿主侧 `plugin_id` 绑定鉴权、移除 `src/plugins/builtin/`。 |
| **Phase 2：标准化 SDK 与运行环境** | 实现统一 `PluginRuntimeProvider`、`PluginIframeHost` 完整 RPC 网关（含主题/Dialog/剪贴板/事件）、产出 `@datastudio/plugin-sdk` 与插件脚手架模板。 |
| **Phase 3：类 MCP 能力打通** | 扩展 `installed_plugins` 存储工具索引、`agent_loop.rs` 接入动态插件工具注入与调用等待机制、前端 `PluginMcpBridge` + `Headless` 沙箱执行器。 |
| **Phase 4：原有工具全面外置化** | 将 `ToolsPanel`（6 个工具）、`SkillManager`、`CommandLibrary` 迁移为独立标准 `.sstplugin` 插件包，清理旧版 Store 与 `ToolsPanel` 遗留代码。 |
