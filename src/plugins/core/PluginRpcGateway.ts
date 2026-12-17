import { invoke } from "@tauri-apps/api/core";
import { emitPluginEvent, emitPluginStorageChange } from "./events.ts";
import { PLUGIN_PERMISSION_META, type PluginNoticeTone, type PluginPermission } from "./types.ts";
import { dispatchManagedCli } from "./managedCli.ts";

// 单条 RPC 消息最大序列化体积（4 MiB），防止恶意/异常插件拖垮宿主线程。
const MAX_RPC_PAYLOAD_BYTES = 4 * 1024 * 1024;
// 滑动窗口限流：每 1000ms 最多允许 240 次 RPC 调用。
const RPC_RATE_WINDOW_MS = 1000;
const RPC_RATE_MAX_CALLS = 240;

// 宿主能力桥接接口（由 PluginRuntimeProvider 统一提供）。
export interface PluginHostBridge {
  notify: (message: string, tone?: PluginNoticeTone) => void;
  confirm: (options: {
    title: string;
    message: string;
    confirmText?: string;
    danger?: boolean;
  }) => Promise<boolean>;
  openPlugin: (pluginId: string, params?: Record<string, unknown>) => void;
  closeSelf: () => void;
  setTabStatus?: (
    tone: "none" | "idle" | "success" | "warning" | "error",
    tooltip?: string
  ) => void;
  getTheme: () => { mode: "light" | "dark"; tokens: Record<string, string> };
  getActiveSourceSummary: () => { id: string; name: string; sourceType: string } | null;
  getActiveEditorSelection: () => string;
  insertTextToActiveEditor: (text: string) => void;
  openFileDialog: (options?: {
    multiple?: boolean;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<Array<{ name: string; contentBase64: string }> | null>;
  saveFileDialog: (options: {
    defaultName: string;
    contentBase64: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<boolean>;
  onMcpProgress?: (callId: string) => void;
}

// 受控后端能力白名单映射：capabilityName -> { tauriCommand, requiredPermission }。
const CAPABILITY_ROUTES: Record<
  string,
  { command: string; permission: PluginPermission }
> = {
  "lan-receiver:status": {
    command: "get_lan_file_receiver_status",
    permission: "network:lan-receiver"
  },
  "lan-receiver:start": {
    command: "start_lan_file_receiver",
    permission: "network:lan-receiver"
  },
  "lan-receiver:stop": {
    command: "stop_lan_file_receiver",
    permission: "network:lan-receiver"
  },
  "lan-receiver:list-files": {
    command: "list_lan_file_receiver_files",
    permission: "network:lan-receiver"
  },
  "lan-receiver:read-preview": {
    command: "read_lan_file_receiver_preview",
    permission: "network:lan-receiver"
  },
  "lan-receiver:delete-file": {
    command: "delete_lan_file_receiver_file",
    permission: "network:lan-receiver"
  },
  "lan-receiver:clear-files": {
    command: "clear_lan_file_receiver_files",
    permission: "network:lan-receiver"
  }
};

// 创建针对单个插件实例的 RPC 网关处理器（带权限校验与限流）。
export function createPluginRpcDispatcher(params: {
  pluginId: string;
  version: string;
  grantedPermissions: PluginPermission[];
  launchParams?: Record<string, unknown>;
  host: PluginHostBridge;
}) {
  const permissionSet = new Set<PluginPermission>(params.grantedPermissions);
  const callTimestamps: number[] = [];

  const checkRateLimit = () => {
    const now = Date.now();
    while (callTimestamps.length > 0 && now - callTimestamps[0] > RPC_RATE_WINDOW_MS) {
      callTimestamps.shift();
    }
    if (callTimestamps.length >= RPC_RATE_MAX_CALLS) {
      throw new Error("插件 RPC 调用频率超限，已被宿主限流");
    }
    callTimestamps.push(now);
  };

  const recordAudit = (entry: {
    permission: PluginPermission;
    action: string;
    targetSummary: string;
    inputDetail?: string;
    outputDetail?: string;
    status: "success" | "failed" | "denied";
    errorMessage?: string;
  }) => {
    const meta = PLUGIN_PERMISSION_META[entry.permission];
    void invoke("record_plugin_audit_event", {
      record: {
        pluginId: params.pluginId,
        pluginName: "",
        permission: entry.permission,
        action: entry.action,
        riskLevel: meta?.risk || "medium",
        targetSummary: entry.targetSummary,
        inputDetail: entry.inputDetail || "",
        outputDetail: entry.outputDetail || "",
        status: entry.status,
        exitCode: null,
        durationMs: 0,
        errorMessage: entry.errorMessage || ""
      }
    }).catch(() => {});
  };

  const requirePermission = (perm: PluginPermission, actionHint = "rpc") => {
    if (!permissionSet.has(perm)) {
      recordAudit({
        permission: perm,
        action: actionHint,
        targetSummary: `未授权尝试调用 ${actionHint}`,
        status: "denied",
        errorMessage: `缺少所需权限: ${perm}`
      });
      throw new Error(`缺少所需权限: ${perm}`);
    }
  };

  return async function dispatch(
    method: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    checkRateLimit();

    const serializedSize = JSON.stringify(args).length;
    if (serializedSize > MAX_RPC_PAYLOAD_BYTES) {
      throw new Error("插件 RPC 请求载荷超过 4MB 上限");
    }

    switch (method) {
      case "init":
        return {
          pluginId: params.pluginId,
          version: params.version,
          grantedPermissions: Array.from(permissionSet),
          theme: params.host.getTheme(),
          launchParams: params.launchParams || {}
        };

      case "storage.get": {
        requirePermission("storage");
        const key = String(args.key || "");
        if (!key) throw new Error("storage.get 缺少 key");
        const raw = await invoke<string | null>("get_plugin_kv", {
          pluginId: params.pluginId,
          key
        });
        return raw ? JSON.parse(raw) : null;
      }

      case "storage.set": {
        requirePermission("storage");
        const key = String(args.key || "");
        if (!key) throw new Error("storage.set 缺少 key");
        await invoke("set_plugin_kv", {
          pluginId: params.pluginId,
          key,
          valueJson: JSON.stringify(args.value ?? null)
        });
        emitPluginStorageChange(params.pluginId, key, args.value ?? null);
        return true;
      }

      case "storage.remove": {
        requirePermission("storage");
        const key = String(args.key || "");
        if (!key) throw new Error("storage.remove 缺少 key");
        await invoke("delete_plugin_kv", {
          pluginId: params.pluginId,
          key
        });
        emitPluginStorageChange(params.pluginId, key, undefined);
        return true;
      }

      case "ui.notify":
        params.host.notify(
          String(args.message || ""),
          (args.tone as PluginNoticeTone) || "info"
        );
        return true;

      case "ui.confirm":
        return params.host.confirm({
          title: String(args.title || "确认操作"),
          message: String(args.message || ""),
          confirmText: args.confirmText ? String(args.confirmText) : undefined,
          danger: Boolean(args.danger)
        });

      case "ui.openPlugin":
        params.host.openPlugin(
          String(args.pluginId || ""),
          (args.params as Record<string, unknown>) || undefined
        );
        return true;

      case "ui.closeSelf":
        params.host.closeSelf();
        return true;

      case "ui.setTabStatus": {
        const rawTone = String(args.tone ?? "none");
        const allowedTones = new Set(["none", "idle", "success", "warning", "error"]);
        if (!allowedTones.has(rawTone)) {
          throw new Error(`不支持的 Tab 状态指示类型: ${rawTone}`);
        }
        const tooltip =
          typeof args.tooltip === "string" ? args.tooltip.trim().slice(0, 120) : undefined;
        params.host.setTabStatus?.(
          rawTone as "none" | "idle" | "success" | "warning" | "error",
          tooltip
        );
        return true;
      }

      case "theme.getCurrent":
        return params.host.getTheme();

      case "clipboard.readText": {
        requirePermission("clipboard:read", method);
        const text = await navigator.clipboard.readText();
        recordAudit({
          permission: "clipboard:read",
          action: method,
          targetSummary: `读取剪贴板文本 (${text.length} 字符)`,
          status: "success"
        });
        return text;
      }

      case "clipboard.writeText":
        requirePermission("clipboard:write", method);
        await navigator.clipboard.writeText(String(args.text || ""));
        recordAudit({
          permission: "clipboard:write",
          action: method,
          targetSummary: `写入剪贴板文本 (${String(args.text || "").length} 字符)`,
          status: "success"
        });
        return true;

      case "clipboard.writeImage": {
        requirePermission("clipboard:write", method);
        const dataUrl = String(args.dataUrl || "");
        const response = await fetch(dataUrl);
        const blob = await response.blob();
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
        recordAudit({
          permission: "clipboard:write",
          action: method,
          targetSummary: `写入剪贴板图片 (${blob.type}, ${blob.size} bytes)`,
          status: "success"
        });
        return true;
      }

      case "fs.openFile":
        requirePermission("dialog:open", method);
        recordAudit({
          permission: "dialog:open",
          action: method,
          targetSummary: "打开文件选择对话框",
          inputDetail: JSON.stringify({ multiple: Boolean(args.multiple), filters: args.filters }),
          status: "success"
        });
        return params.host.openFileDialog({
          multiple: Boolean(args.multiple),
          filters: Array.isArray(args.filters)
            ? (args.filters as Array<{ name: string; extensions: string[] }>)
            : undefined
        });

      case "fs.saveFile":
        requirePermission("dialog:save", method);
        recordAudit({
          permission: "dialog:save",
          action: method,
          targetSummary: `保存文件对话框 (${String(args.defaultName || "export.txt")})`,
          status: "success"
        });
        return params.host.saveFileDialog({
          defaultName: String(args.defaultName || "export.txt"),
          contentBase64: String(args.contentBase64 || ""),
          filters: Array.isArray(args.filters)
            ? (args.filters as Array<{ name: string; extensions: string[] }>)
            : undefined
        });

      case "workspace.getActiveSourceSummary":
        requirePermission("workspace:read", method);
        recordAudit({
          permission: "workspace:read",
          action: method,
          targetSummary: "读取当前激活数据源摘要",
          status: "success"
        });
        return params.host.getActiveSourceSummary();

      case "workspace.getActiveEditorSelection":
        requirePermission("workspace:read", method);
        recordAudit({
          permission: "workspace:read",
          action: method,
          targetSummary: "读取当前编辑器选区",
          status: "success"
        });
        return params.host.getActiveEditorSelection();

      case "workspace.insertTextToActiveEditor":
        requirePermission("workspace:write", method);
        params.host.insertTextToActiveEditor(String(args.text || ""));
        recordAudit({
          permission: "workspace:write",
          action: method,
          targetSummary: `向编辑器插入文本 (${String(args.text || "").length} 字符)`,
          inputDetail: String(args.text || ""),
          status: "success"
        });
        return true;

      case "events.emit": {
        const eventName = String(args.eventName || "").trim();
        if (!eventName || eventName.startsWith("host:") || eventName.startsWith("terminal:")) {
          throw new Error(`禁止通过通用事件总线发射保留前缀事件: ${eventName}`);
        }
        emitPluginEvent(eventName, args.payload);
        return true;
      }

      case "capabilities.invoke": {
        const capName = String(args.capabilityName || "");
        const payload = (args.payload as Record<string, unknown>) || {};
        if (
          capName === "terminal:fill-command" ||
          capName === "terminal:run-command" ||
          capName === "terminal:fill-new-tab"
        ) {
          requirePermission("terminal:send", capName);
          emitPluginEvent(`host:${capName}`, payload);
          recordAudit({
            permission: "terminal:send",
            action: capName,
            targetSummary: String(payload.command || capName),
            inputDetail: JSON.stringify(payload),
            status: "success"
          });
          return true;
        }
        if (capName.startsWith("cli:")) {
          requirePermission("cli:exec", capName);
          return dispatchManagedCli(capName, payload, params.pluginId, params.host.confirm);
        }
        const route = CAPABILITY_ROUTES[capName];
        if (!route) {
          throw new Error(`未授权或未知的宿主能力: ${capName}`);
        }
        requirePermission(route.permission, capName);
        recordAudit({
          permission: route.permission,
          action: capName,
          targetSummary: capName,
          inputDetail: JSON.stringify(payload),
          status: "success"
        });
        return invoke(route.command, payload);
      }

      case "mcp.progress": {
        requirePermission("ai:provider");
        const callId = String(args.callId || "");
        if (callId) {
          params.host.onMcpProgress?.(callId);
        }
        return true;
      }

      default:
        throw new Error(`未知或未授权的插件 RPC 方法: ${method}`);
    }
  };
}
