# `.sstplugin` 外部插件开发规范

适用于给 DataStudio（Simple Salesforce Tool）开发本地侧载插件的人和 AI。以当前仓库的 **插件 API 2.0.0** 为基准；插件 API 版本不是应用版本。发布前以实际安装的桌面宿主验收，不要把[架构设计](plugin-system-architecture-design.md)中的规划当成已发布能力。

**从这里开始：**只做独立 UI 工具时，选择一个可见挂载点、从零权限开始，复制下方示例。只有确实需要持久化、访问宿主数据或接受 AI 调用时，才追加对应权限。第三方插件不需要修改宿主代码；贡献宿主内置功能则另行遵守仓库的 `AGENTS.md` 和[目录架构](directory-architecture.md)。

## 1. 10 分钟上手：离线字数统计

在仓库根目录下创建以下三个 UTF-8 无 BOM、LF 文件。使用仓库批量打包时，`dist/sdk.js` 由打包器注入，不要自己在目录里再放一份同名文件。

```text
plugins/hello-count/
├── manifest.json
└── dist/
    ├── index.html
    └── app.js
```

`plugins/hello-count/manifest.json`：

```json
{
  "id": "com.example.hello-count",
  "name": "离线字数统计",
  "version": "1.0.0",
  "apiVersion": "^2.0.0",
  "description": "统计输入文本的 Unicode 代码点，不联网、不保存文本。",
  "category": "dev-tool",
  "mountTargets": ["workspace-tab"],
  "permissions": [],
  "entry": "dist/index.html"
}
```

`plugins/hello-count/dist/index.html`：

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>离线字数统计</title>
  </head>
  <body>
    <!-- 输入与输出留在插件自己的页面，不上传也不落盘。 -->
    <label for="input">待统计文本</label>
    <textarea id="input" rows="5"></textarea>
    <p id="status" role="status">正在连接宿主…</p>
    <!-- 脚本随包发布，不使用内联脚本或外部 CDN。 -->
    <script type="module" src="./app.js"></script>
  </body>
</html>
```

`plugins/hello-count/dist/app.js`：

```js
import { initPluginSdk } from "./sdk.js";

/** 统计 Unicode 代码点，不把 UTF-16 代理对计成两个字符。 */
function countCodePoints(text) {
  return Array.from(text).length;
}

/** 初始化本地 UI，并通过 SDK 连接宿主。 */
async function main() {
  const input = document.querySelector("#input");
  const status = document.querySelector("#status");

  // 先接好本地功能；即使宿主连接失败，字数统计仍可使用。
  input.addEventListener("input", () => {
    status.textContent = `${countCodePoints(input.value)} 个 Unicode 代码点`;
  });
  try {
    const ctx = await initPluginSdk();
    document.documentElement.dataset.theme = ctx.initialTheme.mode;
    status.textContent = `${countCodePoints(input.value)} 个 Unicode 代码点`;
  } catch (error) {
    status.textContent = `未连接宿主，可继续离线统计：${String(error)}`;
  }
}

void main();
```

在仓库根目录运行：

```sh
pnpm pack:plugins
```

也可直接用 `node scripts/pack-plugins.mjs` 运行同一脚本。产物为 `dist-plugins/com.example.hello-count-1.0.0.sstplugin`。在桌面应用打开 **插件中心 → 安装 .sstplugin**，选中产物，核对名称、版本和权限后确认，再点击插件卡片打开。输入 `A😀中`，应显示 `3 个 Unicode 代码点`。这是代码点计数，不保证与用户感知的字形数量相同。

### 单独打包与更新

- **仓库批量打包**扫描 `plugins/<目录>/manifest.json`，打包插件目录（不包含顶层 `src/` 源码目录），并把 [浏览器 SDK](../plugins/shared/sst-sdk.js) 放到归档内的 `dist/sdk.js`。插件目录不得含源码密钥、`.env`、私有输入、`node_modules`、其他安装包或无关构建产物。包中的文件用户均可查看。
- **仓库外或只发一个包**：准备一个只含 `manifest.json` 和静态产物的暂存目录；如果 `app.js` 引用了 `./sdk.js`，先把同版本的浏览器 SDK 复制到 `<暂存目录>/dist/sdk.js`。从宿主仓库根目录执行 `node plugins-sdk/pack-plugin.mjs "<暂存目录>" "<暂存目录以外的路径>/<id>-<version>.sstplugin"`。先创建输出父目录；Windows 使用 PowerShell 压缩，其他平台需要系统 `zip`。单包脚本不会注入 SDK，也不会替你构建前端。也可用标准 ZIP 工具打包**目录内容**再命名为 `.sstplugin`，不要把暂存目录本身套在包内。
- **更新**：保持 `id` 不变、提升 `version`，并在插件中心导入新包。用户可以重新审批权限。兼容旧 KV 格式或在插件内小步迁移；不要要求用户先卸载，当前插件中心的卸载操作会删除该插件的 KV。SHA-256 摘要可用于核对文件，不是发布者签名。

## 2. 安装包和 Manifest

`.sstplugin` 是 ZIP；归档根目录必须有 `manifest.json`，并包含 `entry` 及其全部静态依赖。使用 `/` 分隔的包内相对路径，不使用绝对路径、`..`、链接或包外依赖。解包限制：**最多 2,000 个条目，单文件 20 MiB，总解压内容 100 MiB**。建议保持包远小于上限。

| 字段 | 开发规范 |
| --- | --- |
| `id` | 必填、全局唯一。推荐反向域名，如 `com.example.hello-count`；使用小写 ASCII 字母、数字、`.`, `-`, `_`，首尾为字母或数字，无空格或空段，不能用 `builtin.`。发布后不要改 ID。 |
| `name`、`version` | 必填且非空。`name` 对用户可读；`version` 按 SemVer 递增，如 `1.1.0`，不加 `v`。独立于 `apiVersion`。 |
| `apiVersion` | 新插件显式填写 `"^2.0.0"`。不要复制旧版 `^1.0.0` 清单或使用 npm 风格的复合版本范围。只宣称已经在目标宿主验证的版本。 |
| `description`、`author` | 描述功能和数据用途，作者可选。`author` 是自报信息，不是宿主认证。 |
| `category` | `dev-tool`（默认）、`terminal`、`network`、`database`。分类不授予能力。 |
| `mountTargets` | `workspace-tab`（默认）、`dock-right`、`modal`、`headless`。可见插件建议只选一个可见目标：当前插件中心优先使用 Tab，没有 Tab 时优先弹窗，再考虑右侧面板；不是位置选择器。`headless` 用于描述 AI 后台用途，不是定时任务、开机自启或常驻服务。 |
| `allowMultipleTabs` | 工作区是否允许同插件多实例，默认 `false`。多个实例共享该插件的 KV，不共享自己的 DOM 或临时状态。 |
| `permissions` | 必须只列真正需要的权限；无权限写 `[]`。权限声明不是用户授予。 |
| `networkDomains` | 仅随 `network:http` 使用。必须明确列出实际访问的具体来源，例如 `https://api.example.com`；不要留空来获得广泛联网权限，不使用通配域名。 |
| `cliBinaries` | 仅随 `cli:exec` 使用（声明了 `cli:exec` 时必填）。必须明确列出允许调用的纯可执行程序名，例如 `["aws"]`；禁止路径分隔符、空格与 Shell/高危脚本解释器（`sh`、`bash`、`cmd`、`powershell`、`pwsh` 等）。 |
| `entry`、`icon` | `entry` 默认 `dist/index.html`，推荐显式声明。`icon` 为可选的包内资源路径；不要依赖宿主一定采用自定义图标。 |
| `launchParamsSchema` | 可选；标准 JSON Schema 对象，用于声明插件打开时可接收的 `launchParams` 字段与说明，无需 `ai:provider` 权限即可让 AI 助手自动适配并带参打开该插件 Tab。 |
| `mcp` | 可选；仅在提供 AI 后台/无头计算工具时配置 `mcp.tools`。见第 5 节。 |

## 3. SDK、权限和调用约定

外部插件在沙箱 iframe 中运行。使用 [浏览器 SDK v2](../plugins/shared/sst-sdk.js) 的 `const ctx = await initPluginSdk()`，每个页面初始化一次。`ctx` 提供 `pluginId`、`version`（插件版本）、`grantedPermissions`、`initialTheme` 和 `launchParams`。启动参数可能为空，不应作为必需配置、身份或授权依据。宿主调用是异步的；浏览器 SDK 默认 RPC 超时约 10 秒。授权被取消勾选、功能不可用、用户拒绝或超时都要有可见的错误或降级状态，不应只吞掉异常。

| Manifest 权限 | 浏览器 SDK 调用与限制 |
| --- | --- |
| 无需申报 | `ui.notify(message, tone?)`、`ui.confirm({ title, message, confirmText?, danger? })`、`ui.openPlugin(id, params?)`、`ui.closeSelf()`；`theme.getCurrent()`、`theme.onChange(handler)`；`events.on(name, handler)`、`events.emit(name, payload)`。`openPlugin` 不保证目标存在、可用或消费参数。 |
| `storage` | `storage.get(key)`、`set(key, value)`、`remove(key)`、`onChange(handler)`。未找到返回 `null`；值须可 JSON 序列化；变更事件包含 `{ pluginId, key, value }`。用小键值保存偏好，不存密钥、重型结果或用户未同意保存的内容。 |
| `clipboard:read` / `clipboard:write` | `clipboard.readText()` / `writeText(text)`、`writeImage(dataUrl)`。图片只传插件生成的本地图片 Data URL；不把图片接口当成下载器。不在初始化时读取剪贴板。 |
| `dialog:open` / `dialog:save` | `fs.openFile({ multiple?, filters? })` 返回 `null` 或 `[{ name, contentBase64 }]`；过滤项为 `{ name, extensions }`。`fs.saveFile({ defaultName, contentBase64, filters? })` 当前触发下载，返回成功不代表文件已落盘。只在用户主动操作时调用；不是任意路径读写 API。 |
| `workspace:read` | `workspace.getActiveSourceSummary()` 返回 `{ id, name, sourceType }` 或 `null`，不包含凭证；`getActiveEditorSelection()` 返回文本或空字符串，当前宿主可能在无选区时返回整个草稿。按钮应明确告知用户将读取什么；不要把它当成严格的仅选区 API。 |
| `workspace:write` | `workspace.insertTextToActiveEditor(text)`：当前宿主追加到目标控制台草稿，不保证插入光标位置；没有打开的控制台时可能失败。**不会执行 SQL**，不能当成查询、写库或确认接口。 |
| `network:http` | 允许在 CSP `connect-src` 下访问批准的来源；仍受浏览器 CORS 等规则限制。只有必要时才声明，不要利用其他接口扩大网络范围。 |
| `network:lan-receiver` | 通过 `capabilities.invoke(name, payload?)` 使用 `lan-receiver:*` 的白名单操作；参考[局域网文件接收实现](../plugins/lan-file-receiver/dist/app.js)中的参数。启动监听、删除或清空文件必须由用户明确发起并说明影响。 |
| `terminal:send` | 仅通过专用的 `capabilities.invoke` 使用受控终端能力（`terminal:fill-command`、`terminal:run-command`、`terminal:fill-new-tab`）。常规工具只做预填，先展示将发送的内容，不在加载或 AI 回调中执行终端命令。 |
| `cli:exec` | 仅通过专用的 `capabilities.invoke` 使用通用受控 CLI 能力（`cli:start`、`cli:poll`、`cli:list`、`cli:stop`），且目标 `binary` 必须在 `manifest.cliBinaries` 白名单内。不经过 Shell，默认由宿主弹窗二次确认真实参数，所有调用与输出均记入「插件权限审计」。 |
| `ai:provider` | `mcp.registerToolHandler(toolName, handler)`，为已声明的工具绑定实际处理函数。不会给予其他权限。 |

`onChange`、`events.on`、`registerToolHandler` 以及 `lifecycle.*` 都返回清理函数；短生命周期界面应在销毁时调用。事件总线不是保密渠道：使用 `<plugin-id>:<event>` 命名，只传小体积、非敏感的 JSON 数据，不自行发射 `host:`、`terminal:` 保留前缀。常见主题值为 `{ mode, tokens }`，不论宿主主题如何切换都要保证可读性。

### 生命周期钩子（按执行顺序）

插件在沙箱内运行时，推荐通过 `ctx.lifecycle` 按以下顺序挂载生命周期钩子，不要再手动拼接 `host:launch-params` 等内部事件名：

| 顺序 | API / 钩子 | 触发时机与用途 |
| --- | --- | --- |
| 1 | `await initPluginSdk()` | **初始化握手**：建立与宿主的 RPC 通道，返回 `pluginId`、`version`、`grantedPermissions`、`launchParams` 与 `initialTheme`。 |
| 2 | `ctx.lifecycle.onLaunch((params) => ...)` | **启动与热传参**：若冷启动存在 `launchParams` 会立即触发一次；当插件 Tab 已打开又被 AI 或宿主再次带参唤醒时，也会自动再次触发同一回调。返回取消订阅函数。 |
| 3 | `ctx.lifecycle.onActivate(() => ...)` | **切到前台**：插件 Tab 切换为当前激活标签或窗口恢复可见时触发（适合恢复轻量状态刷新）。 |
| 4 | `ctx.lifecycle.onDeactivate(() => ...)` | **切入后台**：用户切换到其他 Tab 或窗口隐藏时触发（适合暂停非必要轮询）。 |
| 5 | `ctx.lifecycle.onPermissionsChanged((perms) => ...)` | **权限变更**：用户在插件中心或升级重装修改授权后触发，便于插件动态启用/禁用受限按钮。 |
| 6 | `ctx.lifecycle.onBeforeClose(() => ...)` | **销毁 / 关闭前清理**：关闭插件 Tab 或页面卸载前触发（最多触发一次），用于清理定时器、释放临时内存。 |

## 4. 沙箱与交互红线

- **只用公开 SDK 与宿主通信。** 不直连 Tauri IPC、不导入宿主 Store 或业务模块，不依赖父页面 DOM、内部命令、私有协议、宿主数据库或文件系统目录。通用 SQL 执行、结果集获取、数据源驱动注册不是此 SDK 的公开能力。
- **静态、自包含、尽量离线。** 产物必须是可由 WebView 直接加载的 HTML/CSS/JS（TS、JSX 先编译）；脚本用包内相对路径，禁止内联 `<script>`、`onclick` 等内联事件、`eval`、CDN 脚本、远程代码和热更新客户端。包内模块也要在目标 WebView 验证；若模块加载受限，可把入口和 SDK 一起构建为单文件经典脚本，用 `<script defer src="./app.js"></script>` 加载，不改宿主 CSP。
- **权限不等于同意执行每一次操作。** 读取编辑器、剪贴板、文件，或启动网络服务、写入草稿等动作，应对应明确的用户操作。必要时预览数据、目标和影响；拒绝后不重试、不绕过。不自动发送 SQL、文件、查询数据、剪贴板内容或 AI 参数到外部服务。
- **保守处理数据与资源。** 渲染不可信文本用 `textContent` 或框架默认转义；避免把用户输入拼进 HTML。RPC 有调用频率和请求体限制，文件内容经 Base64 会膨胀；不要高频写 KV、传大文件、堆积监听器或存无限历史。能力不可用时，应提示、禁用相关按钮或提供本地替代。
- **独立于终端和数据库的内部实现。** 不通过事件、图像、网络或其他宿主入口间接触发未授权操作；不把宿主的限制当成插件输入验证的替代品。可见界面应支持浅色／深色、键盘操作和窄容器，不另造宿主标题栏与窗口壳。

## 5. 可选：给 AI 助手提供一个工具

这是宿主内部的**类 MCP 工具调用**，不是通用 MCP Server。不要声明 `mcp.resources` 并假定助手会读取，也不要依赖后台沙箱常驻。未获得 `ai:provider` 授权或插件被禁用时，工具不应可用。

给上例的 Manifest 增加以下配置：将 `permissions` 从 `[]` 改为 `["ai:provider"]`，在原对象内加入 `mcp` 字段。下方是要**合并**的字段，不是单独的 Manifest：

```json
{
  "permissions": ["ai:provider"],
  "mcp": {
    "tools": [
      {
        "name": "count_code_points",
        "title": "统计 Unicode 代码点",
        "description": "统计输入文本的 Unicode 代码点，不保存、不联网。",
        "readOnly": true,
        "requiresConfirmation": false,
        "inputSchema": {
          "type": "object",
          "properties": { "text": { "type": "string", "maxLength": 20000 } },
          "required": ["text"],
          "additionalProperties": false
        }
      }
    ]
  }
}
```

在 `app.js` 的 `const ctx = await initPluginSdk();` 之后立刻注册，再更新主题状态：

```js
// 注册名必须和 manifest.mcp.tools[].name 完全一致。
ctx.mcp.registerToolHandler("count_code_points", (args) => {
  // Schema 帮助模型传参，但处理函数仍要自行验证类型和大小。
  if (typeof args?.text !== "string" || args.text.length > 20_000) {
    throw new Error("text 必须是长度不超过 20000 个 UTF-16 码元的字符串");
  }
  return { count: countCodePoints(args.text) };
});
```

- 工具名在同一插件内唯一，仅用字母、数字、`_`、`-`；`description` 必填。处理函数签名是 `(args, { callId, reportProgress }) => result`，可返回 Promise；结果应为简短、可 JSON 序列化的数据，失败抛出易读的错误，不输出凭证或堆栈。
- **无 UI 依赖。** 助手可复用已打开的实例，也可能在没有打开 Tab 时启动隐藏 iframe。注册不要等待用户点击；逻辑不要依赖当前选区、可见控件或之前在内存中保存的数据。耗时任务可报告真实进度，但仍应有明确的时间与输入上限。
- `readOnly` 必须如实声明；有副作用的工具至少使用 `readOnly: false`、`requiresConfirmation: true`，并遵守能力自身的授权和确认规则。不要把模型传入的参数或确认标记视为用户授权；默认优先实现确定性的本地只读工具。
- 验证时先重新打包并批准新增权限，开启已配置模型的 AI 助手，用 `A😀中` 请求这个工具，检查工具调用结果是 `{ "count": 3 }`。分别测试插件页面打开、页面关闭、拒绝授权和无效输入；不能仅凭助手最终回复判断工具执行成功。

### 5.1 推荐：声明 `launchParamsSchema` 让 AI 助手自动带参打开

如果你的插件面向可见 UI（如二维码生成、JSON 格式化、文本对比），希望 AI 助手在用户一句话指令（如“打开二维码插件，把 `https://example.com` 转成二维码”）时**一步打开插件 Tab 并自动预填参数**，无需申请 `ai:provider` 或编写 `mcp.tools`，只需在 `manifest.json` 声明 `launchParamsSchema`：

```json
{
  "launchParamsSchema": {
    "type": "object",
    "description": "打开插件时可自动填入的初始参数",
    "properties": {
      "text": { "type": "string", "description": "需要处理的文本或链接" }
    }
  }
}
```

在插件 `app.js` 中同时兼容**首次挂载读取 `ctx.launchParams`** 与**已打开状态下订阅 `host:launch-params` 热更新**：

```js
function applyLaunchParams(params) {
  if (!params || typeof params !== "object") return;
  if (typeof params.text === "string" && params.text) {
    // 填入插件输入框并触发渲染（注意：不得自动触发写库、联网等高危操作）。
    inputEl.value = params.text;
    renderPreview();
  }
}

// 1. 首次挂载打开时应用 launchParams
applyLaunchParams(ctx.launchParams);

// 2. 插件 Tab 已处于打开状态时，接收宿主（含 AI 助手）再次调度传来的新参数
ctx.events.on("host:launch-params", (payload) => {
  if (payload?.pluginId === ctx.pluginId) {
    applyLaunchParams(payload.params);
  }
});
```

## 6. 开发者与 AI 交付清单

按顺序完成，没验证的项目标记为“未验证”，不要写成“已支持”：

1. **先写边界。** 明确插件用途、宿主最低 API、唯一 ID、挂载点、每一项权限的理由、保存哪些数据及是否联网。没有公开能力满足需求时说明限制，不编造 SDK 方法或修改宿主绕过。
2. **交付可重建的文件。** 提供 Manifest、源代码或可编辑静态文件、全部运行依赖和确切打包命令；统一中文注释、UTF-8 无 BOM、LF。归档首层能看到 `manifest.json`，入口和 SDK 文件真实存在且无重复归档路径。
3. **验证安装与运行。** 在目标桌面宿主从插件中心安装、打开、完成至少一个完整用例；拒绝一项权限时验证降级。试装升级版，确认同一 ID 的既有数据仍能读取，权限变更可解释；再测禁用和卸载。普通浏览器可以调 UI，但不代表 SDK、CSP、文件、挂载或 AI 已通过验收。
4. **提供交付报告。** 列出包名、版本、权限及用途、支持的挂载方式、可复现测试步骤、已知限制、验证过的宿主版本和平台。含 AI 工具时另列工具名、参数、可见/隐藏两种验证结果。

| 现象 | 先检查 |
| --- | --- |
| 安装提示缺少入口或 Manifest | ZIP 是否多套了一层目录；`entry` 大小写和路径是否一致。 |
| 安装提示版本或权限不兼容 | `apiVersion` 是否为目标宿主支持的版本；是否沿用了旧权限名如 `clipboard`、`ipc:terminal`、`ipc:lan-receiver`。 |
| 页面有内容但按钮没反应 | 检查目标 WebView 的开发者控制台：脚本是否内联、路径错误、模块被拦截、缺少 `dist/sdk.js`，或 SDK 初始化超时。不要通过放宽沙箱修复。 |
| 插入失败或返回空文本 | 检查用户授权、目标控制台是否打开；选区、整段草稿和空字符串是不同情况。 |
| AI 工具未出现或未注册 | 检查插件启用状态、`ai:provider` 授权、`mcp.tools` 与处理器名称、页面脚本是否已经加载。 |

维护者参考：[浏览器 SDK 实现](../plugins/shared/sst-sdk.js)、[Manifest 与校验](../src-tauri/src/services/plugin_package_service.rs)、[RPC 网关](../src/plugins/core/PluginRpcGateway.ts)、[批量打包器](../scripts/pack-plugins.mjs)。若宿主行为变更，应同步修订本规范与示例。
