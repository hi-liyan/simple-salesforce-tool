// 插件 UI 挂载位置：支持中央工作区标签、右侧停靠面板、居中弹窗与无头后台执行。
export type PluginMountTarget = "workspace-tab" | "dock-right" | "modal" | "headless";

// 插件分类标识：用于在插件中心分组展示。
export type PluginCategory = "dev-tool" | "terminal" | "network" | "database";

// 插件通知样式。
export type PluginNoticeTone = "info" | "success" | "warning" | "error";

// 标准化插件权限清单（v2.0 分级最小权限模型）。
export type PluginPermission =
  | "storage"
  | "clipboard:read"
  | "clipboard:write"
  | "dialog:open"
  | "dialog:save"
  | "workspace:read"
  | "workspace:write"
  | "network:http"
  | "network:lan-receiver"
  | "terminal:send"
  | "cli:exec"
  | "ai:provider";

// 权限风险等级。
export type PluginPermissionRisk = "low" | "medium" | "high";

// 权限元信息描述（供安装审批弹窗、详情面板与安全校验共用）。
export const PLUGIN_PERMISSION_META: Record<
  PluginPermission,
  { label: string; risk: PluginPermissionRisk; description: string }
> = {
  storage: {
    label: "隔离存储",
    risk: "low",
    description: "读写当前插件专属的本地持久化键值数据。"
  },
  "clipboard:write": {
    label: "写入剪贴板",
    risk: "low",
    description: "向系统剪贴板写入文本或图片结果。"
  },
  "clipboard:read": {
    label: "读取剪贴板",
    risk: "medium",
    description: "读取您系统剪贴板中的文本内容。"
  },
  "dialog:open": {
    label: "打开本地文件",
    risk: "medium",
    description: "通过系统文件选择对话框读取您主动选中的文件。"
  },
  "dialog:save": {
    label: "导出保存文件",
    risk: "low",
    description: "呼出系统保存文件对话框导出插件生成的内容。"
  },
  "workspace:read": {
    label: "读取工作区上下文",
    risk: "medium",
    description: "读取当前激活数据源摘要与查询编辑器选区文本。"
  },
  "workspace:write": {
    label: "写入编辑器",
    risk: "high",
    description: "向当前 SQL/SOQL 查询编辑器插入文本内容。"
  },
  "network:http": {
    label: "访问外部网络",
    risk: "high",
    description: "解除离线沙箱限制，允许向外部 HTTP/WebSocket 发起请求。"
  },
  "network:lan-receiver": {
    label: "局域网文件接收服务",
    risk: "high",
    description: "启停本地局域网 HTTP 文件接收端口并读取接收文件列表。"
  },
  "terminal:send": {
    label: "发送终端命令",
    risk: "high",
    description: "向底部集成终端填入或发送命令文本。"
  },
  "cli:exec": {
    label: "受控本地命令行执行",
    risk: "high",
    description: "允许通过宿主安全沙箱调用清单中声明的指定本地 CLI 程序（不经过 Shell，需经安装审批与运行确认）。"
  },
  "ai:provider": {
    label: "AI 能力扩展（MCP）",
    risk: "medium",
    description: "向宿主 AI 助手注册工具与上下文资源，供 AI 调用。"
  }
};

// 插件声明的类 MCP 工具定义。
export interface PluginMcpToolDecl {
  // 工具唯一名（仅允许 [a-zA-Z0-9_-]）。
  name: string;
  // 工具展示标题。
  title?: string;
  // 工具用途描述（供 LLM 理解）。
  description: string;
  // 是否为只读工具（默认 true）。
  readOnly?: boolean;
  // 是否需要用户二次确认后才允许 AI 执行（默认 false）。
  requiresConfirmation?: boolean;
  // JSON Schema 参数定义。
  inputSchema: Record<string, unknown>;
}

// 插件声明的类 MCP 只读资源定义。
export interface PluginMcpResourceDecl {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

// 插件类 MCP 能力声明节点。
export interface PluginMcpManifest {
  tools?: PluginMcpToolDecl[];
  resources?: PluginMcpResourceDecl[];
}

// 外部插件包标准清单（对应 .sstplugin 内的 manifest.json v2.0）。
export interface ExternalPluginManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  description: string;
  author?: string;
  category: PluginCategory;
  mountTargets: PluginMountTarget[];
  allowMultipleTabs?: boolean;
  permissions: PluginPermission[];
  networkDomains?: string[];
  cliBinaries?: string[];
  entry: string;
  icon?: string | null;
  launchParamsSchema?: Record<string, unknown> | null;
  mcp?: PluginMcpManifest | null;
}

// 后端 SQLite 返回的已安装外部插件记录。
export interface InstalledPluginRecord {
  pluginId: string;
  name: string;
  version: string;
  apiVersion: string;
  description: string;
  category: string;
  manifestJson: string;
  installDir: string;
  enabled: boolean;
  grantedPermissions: string;
  packageSha256: string;
  installedAt: string;
  updatedAt: string;
}

// 预览解析 .sstplugin 插件包返回结果。
export interface PluginPackageInspection {
  manifest: ExternalPluginManifest;
  packageSha256: string;
  packageSizeBytes: number;
  isUpgrade: boolean;
  previousVersion?: string | null;
  previousGrantedPermissions?: PluginPermission[] | null;
}

// 前端注册表中的标准外部插件条目。
export interface RegisteredPlugin {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  description: string;
  author?: string;
  category: PluginCategory;
  mountTargets: PluginMountTarget[];
  allowMultipleTabs: boolean;
  declaredPermissions: PluginPermission[];
  grantedPermissions: PluginPermission[];
  networkDomains: string[];
  cliBinaries: string[];
  entryPath: string;
  enabled: boolean;
  mcp?: PluginMcpManifest | null;
}

// 后端暴露的已启用插件 MCP 工具描述。
export interface RegisteredPluginMcpTool {
  pluginId: string;
  pluginName: string;
  toolName: string;
  title: string;
  description: string;
  readOnly: boolean;
  requiresConfirmation: boolean;
  inputSchema: Record<string, unknown>;
}
