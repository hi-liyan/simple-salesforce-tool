import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../api/index.ts";
import { pickLocalFilesWithInput, readHostTheme, triggerDownloadBase64 } from "./hostUtils.ts";
import { PluginIframeHost, type PluginSandboxHandle } from "./PluginIframeHost.tsx";
import type { PluginHostBridge } from "./PluginRpcGateway.ts";
import { getPlugin } from "./registry.ts";
import type { PluginNoticeTone } from "./types.ts";

// 后端 AI Agent 下发的外部插件 MCP 工具调用事件载荷。
type PluginMcpInvokeEventPayload = {
  callId: string;
  sessionId: string;
  pluginId: string;
  toolName: string;
  arguments: Record<string, unknown>;
};

type ConfirmDialogState = {
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
  resolve: (confirmed: boolean) => void;
};

type HeadlessPluginEntry = {
  pluginId: string;
  lastUsedAt: number;
};

type PluginRuntimeContextValue = {
  // 构建指定挂载实例的宿主桥接对象。
  createHostBridge: (onCloseSelf: () => void) => PluginHostBridge;
  // 注册/注销活跃插件沙箱句柄（供 MCP 调用与主题推送）。
  registerSandboxHandle: (pluginId: string, handle: PluginSandboxHandle | null) => void;
};

const PluginRuntimeContext = createContext<PluginRuntimeContextValue | null>(null);

// Headless 后台沙箱空闲回收时间（60 秒）。
const HEADLESS_IDLE_TTL_MS = 60_000;

type PluginRuntimeProviderProps = {
  children: ReactNode;
  onNotify: (message: string, tone?: PluginNoticeTone) => void;
  onOpenPlugin: (pluginId: string, params?: Record<string, unknown>) => void;
  getActiveSourceSummary: () => { id: string; name: string; sourceType: string } | null;
  getActiveEditorSelection?: () => string;
  insertTextToActiveEditor?: (text: string) => void;
};

// 全局插件运行时提供者：统一管理宿主能力桥接、确认弹窗、主题广播与 AI MCP Headless 沙箱池。
export function PluginRuntimeProvider({
  children,
  onNotify,
  onOpenPlugin,
  getActiveSourceSummary,
  getActiveEditorSelection,
  insertTextToActiveEditor
}: PluginRuntimeProviderProps) {
  const [confirmState, setConfirmState] = useState<ConfirmDialogState | null>(null);
  const [headlessPlugins, setHeadlessPlugins] = useState<HeadlessPluginEntry[]>([]);

  // 活跃沙箱句柄表：pluginId -> Set<PluginSandboxHandle>。
  const sandboxHandlesRef = useRef(new Map<string, Set<PluginSandboxHandle>>());
  // 等待 Headless 插件握手就绪的回调队列。
  const readyWaitersRef = useRef(new Map<string, Array<() => void>>());

  const registerSandboxHandle = useCallback(
    (pluginId: string, handle: PluginSandboxHandle | null) => {
      const map = sandboxHandlesRef.current;
      if (handle) {
        const set = map.get(pluginId) || new Set<PluginSandboxHandle>();
        set.add(handle);
        map.set(pluginId, set);
      } else {
        // 组件卸载时由具体实例清理，此处若仅传 null 则检查集合。
        const set = map.get(pluginId);
        if (set && set.size === 0) {
          map.delete(pluginId);
        }
      }
    },
    []
  );

  // 监听宿主主题变化并实时广播至全部活跃插件沙箱。
  useEffect(() => {
    const observer = new MutationObserver(() => {
      const theme = readHostTheme();
      sandboxHandlesRef.current.forEach((handles) => {
        handles.forEach((handle) => handle.pushTheme(theme));
      });
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"]
    });
    return () => observer.disconnect();
  }, []);

  // 定时清理空闲超时的 Headless 后台插件实例。
  useEffect(() => {
    if (headlessPlugins.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setHeadlessPlugins((prev) => prev.filter((item) => now - item.lastUsedAt < HEADLESS_IDLE_TTL_MS));
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [headlessPlugins.length]);

  const createHostBridge = useCallback(
    (onCloseSelf: () => void): PluginHostBridge => ({
      notify: onNotify,
      confirm: (options) =>
        new Promise<boolean>((resolve) => {
          setConfirmState({ ...options, resolve });
        }),
      openPlugin: onOpenPlugin,
      closeSelf: onCloseSelf,
      getTheme: readHostTheme,
      getActiveSourceSummary,
      getActiveEditorSelection: () => getActiveEditorSelection?.() || "",
      insertTextToActiveEditor: (text) => {
        if (!insertTextToActiveEditor) {
          throw new Error("当前没有可用的查询编辑器写入能力");
        }
        insertTextToActiveEditor(text);
      },
      openFileDialog: pickLocalFilesWithInput,
      saveFileDialog: async (options) =>
        triggerDownloadBase64(options.defaultName, options.contentBase64),
      onMcpProgress: (callId) => {
        void api.renewPluginToolTimeout(callId).catch(() => {});
      }
    }),
    [onNotify, onOpenPlugin, getActiveSourceSummary, getActiveEditorSelection, insertTextToActiveEditor]
  );

  // 监听后端 AI Agent 发来的插件 MCP 工具调用请求并路由到活跃或 Headless 沙箱。
  useEffect(() => {
    const unlistenPromise = listen<PluginMcpInvokeEventPayload>(
      "ai-plugin-tool-request",
      async (event) => {
        const { callId, pluginId, toolName, arguments: args } = event.payload;
        try {
          const manifest = getPlugin(pluginId);
          if (!manifest || !manifest.enabled) {
            await api.submitPluginToolResult(callId, false, `插件 ${pluginId} 未安装或已禁用`);
            return;
          }
          if (!manifest.grantedPermissions.includes("ai:provider")) {
            await api.submitPluginToolResult(callId, false, `插件 ${pluginId} 未获得 ai:provider 权限`);
            return;
          }

          let handles = sandboxHandlesRef.current.get(pluginId);
          let targetHandle = handles ? Array.from(handles)[0] : undefined;

          // 若当前无活跃 UI 实例，则在 Headless 后台沙箱中按需拉起并等待就绪。
          if (!targetHandle) {
            await new Promise<void>((resolve, reject) => {
              const timeout = window.setTimeout(
                () => reject(new Error(`启动插件 ${manifest.name} 后台沙箱超时`)),
                10_000
              );
              const waiters = readyWaitersRef.current.get(pluginId) || [];
              waiters.push(() => {
                window.clearTimeout(timeout);
                resolve();
              });
              readyWaitersRef.current.set(pluginId, waiters);
              setHeadlessPlugins((prev) => {
                const exists = prev.some((p) => p.pluginId === pluginId);
                if (exists) {
                  return prev.map((p) =>
                    p.pluginId === pluginId ? { ...p, lastUsedAt: Date.now() } : p
                  );
                }
                return [...prev, { pluginId, lastUsedAt: Date.now() }];
              });
            });
            handles = sandboxHandlesRef.current.get(pluginId);
            targetHandle = handles ? Array.from(handles)[0] : undefined;
          } else {
            setHeadlessPlugins((prev) =>
              prev.map((p) => (p.pluginId === pluginId ? { ...p, lastUsedAt: Date.now() } : p))
            );
          }

          if (!targetHandle) {
            await api.submitPluginToolResult(callId, false, `插件 ${pluginId} 沙箱句柄不可用`);
            return;
          }

          const result = await targetHandle.callMcpTool(callId, toolName, args || {});
          await api.submitPluginToolResult(callId, result.ok, result.content);
        } catch (error) {
          await api.submitPluginToolResult(callId, false, String(error)).catch(() => {});
        }
      }
    );

    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  const contextValue = useMemo<PluginRuntimeContextValue>(
    () => ({ createHostBridge, registerSandboxHandle }),
    [createHostBridge, registerSandboxHandle]
  );

  return (
    <PluginRuntimeContext.Provider value={contextValue}>
      {children}

      {/* Headless 后台沙箱容器池：仅在 AI 调用未挂载 UI 的插件 MCP 工具时按需拉起 */}
      {headlessPlugins.map((entry) => {
        const plugin = getPlugin(entry.pluginId);
        if (!plugin || !plugin.enabled) return null;
        return (
          <HeadlessSandboxRunner
            key={`headless-${entry.pluginId}`}
            pluginId={plugin.id}
            version={plugin.version}
            entryPath={plugin.entryPath}
            grantedPermissions={plugin.grantedPermissions}
            hostBridge={createHostBridge(() => {})}
            onRegisterHandle={(handle) => registerSandboxHandle(plugin.id, handle)}
            onReady={() => {
              const waiters = readyWaitersRef.current.get(plugin.id) || [];
              readyWaitersRef.current.delete(plugin.id);
              waiters.forEach((fn) => fn());
            }}
          />
        );
      })}

      {/* 统一插件 ui.confirm 宿主确认弹窗 */}
      {confirmState && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]">
          <div className="w-full max-w-[400px] rounded-2xl border border-base-300 bg-base-100 p-4 shadow-2xl">
            <h4 className="text-[14px] font-semibold text-base-content">{confirmState.title}</h4>
            <p className="mt-2 whitespace-pre-wrap text-[12px] leading-relaxed text-neutral/80">
              {confirmState.message}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => {
                  confirmState.resolve(false);
                  setConfirmState(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className={`btn btn-xs ${confirmState.danger ? "btn-error" : "btn-primary"}`}
                onClick={() => {
                  confirmState.resolve(true);
                  setConfirmState(null);
                }}
              >
                {confirmState.confirmText || "确认"}
              </button>
            </div>
          </div>
        </div>
      )}
    </PluginRuntimeContext.Provider>
  );
}

// Headless 沙箱包装组件：确保挂载与卸载时精确管理句柄。
function HeadlessSandboxRunner({
  pluginId,
  version,
  entryPath,
  grantedPermissions,
  hostBridge,
  onRegisterHandle,
  onReady
}: {
  pluginId: string;
  version: string;
  entryPath: string;
  grantedPermissions: ReturnType<typeof getPlugin> extends infer T
    ? T extends { grantedPermissions: infer P }
      ? P
      : never
    : never;
  hostBridge: PluginHostBridge;
  onRegisterHandle: (handle: PluginSandboxHandle | null) => void;
  onReady: () => void;
}) {
  return (
    <PluginIframeHost
      pluginId={pluginId}
      version={version}
      entryPath={entryPath}
      grantedPermissions={grantedPermissions}
      hostBridge={hostBridge}
      mode="headless"
      onRegisterHandle={onRegisterHandle}
      onReady={onReady}
    />
  );
}

// 获取插件运行时上下文（必须在 PluginRuntimeProvider 内部使用）。
export function usePluginRuntime(): PluginRuntimeContextValue {
  const ctx = useContext(PluginRuntimeContext);
  if (!ctx) {
    throw new Error("usePluginRuntime 必须在 PluginRuntimeProvider 内部调用");
  }
  return ctx;
}
