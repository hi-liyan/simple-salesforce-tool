import { useEffect, useMemo, useRef } from "react";
import { subscribePluginEvent, subscribePluginStorageChange } from "./events.ts";
import { createPluginRpcDispatcher, type PluginHostBridge } from "./PluginRpcGateway.ts";
import type { PluginPermission } from "./types.ts";

// 插件向宿主发起的 RPC 请求。
type RpcRequestMessage = {
  channel: "sst:plugin-rpc";
  requestId: string;
  method: string;
  args?: Record<string, unknown>;
};

// 插件对宿主下发指令（如 mcp.callTool）的响应。
type HostPushResponseMessage = {
  channel: "sst:plugin-host-push-response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
};

// 插件向宿主订阅事件的控制消息。
type EventControlMessage = {
  channel: "sst:plugin-event-sub";
  action: "subscribe" | "unsubscribe";
  eventName: string;
};

export type PluginSandboxHandle = {
  pluginId: string;
  callMcpTool: (
    callId: string,
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ ok: boolean; content: string }>;
  pushTheme: (theme: { mode: "light" | "dark"; tokens: Record<string, string> }) => void;
  requestBeforeClose: () => Promise<boolean>;
};

type PluginIframeHostProps = {
  pluginId: string;
  version: string;
  entryPath: string;
  grantedPermissions: PluginPermission[];
  hostBridge: PluginHostBridge;
  launchParams?: Record<string, unknown>;
  mode?: "ui" | "headless";
  onRegisterHandle?: (handle: PluginSandboxHandle | null) => void;
  onReady?: () => void;
};

// 生成跨平台 Tauri 自定义协议 URL（Windows WebView2 使用 http://plugin.localhost/<id>/<path>）。
export function resolvePluginAssetUrl(pluginId: string, entryPath: string): string {
  const cleanEntry = entryPath.replace(/^\/+/, "");
  const isWindows =
    typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent);
  if (isWindows) {
    return `http://plugin.localhost/${encodeURIComponent(pluginId)}/${cleanEntry}`;
  }
  return `plugin://${encodeURIComponent(pluginId)}/${cleanEntry}`;
}

// 外部插件 iframe 沙箱宿主：隔离 DOM/样式/JS 运行时，仅通过受控 RPC 暴露标准宿主能力。
export function PluginIframeHost({
  pluginId,
  version,
  entryPath,
  grantedPermissions,
  hostBridge,
  launchParams,
  mode = "ui",
  onRegisterHandle,
  onReady
}: PluginIframeHostProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const srcUrl = useMemo(() => resolvePluginAssetUrl(pluginId, entryPath), [pluginId, entryPath]);

  // 维护宿主 -> 插件主动推送的待响应 Promise。
  const pendingPushRef = useRef(
    new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  );
  // 维护插件订阅的宿主事件退订函数。
  const subscribedEventsRef = useRef(new Map<string, () => void>());

  const dispatcher = useMemo(
    () =>
      createPluginRpcDispatcher({
        pluginId,
        version,
        grantedPermissions,
        launchParams,
        host: hostBridge
      }),
    [pluginId, version, grantedPermissions, launchParams, hostBridge]
  );

  // 向沙箱注册/注销控制句柄（供 MCP 调度与主题广播）。
  useEffect(() => {
    const pushToPlugin = (method: string, payload: unknown) => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return Promise.reject(new Error("插件沙箱尚未就绪"));
      const requestId = `host-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise<unknown>((resolve, reject) => {
        pendingPushRef.current.set(requestId, { resolve, reject });
        target.postMessage(
          {
            channel: "sst:plugin-host-push",
            requestId,
            method,
            payload
          },
          "*"
        );
      });
    };

    const handle: PluginSandboxHandle = {
      pluginId,
      callMcpTool: async (callId, toolName, args) => {
        try {
          const result = await pushToPlugin("mcp.callTool", {
            callId,
            toolName,
            arguments: args
          });
          const text =
            typeof result === "string" ? result : JSON.stringify(result ?? {}, null, 2);
          return { ok: true, content: text };
        } catch (error) {
          return { ok: false, content: String(error) };
        }
      },
      pushTheme: (theme) => {
        iframeRef.current?.contentWindow?.postMessage(
          {
            channel: "sst:plugin-host-event",
            eventName: "theme:changed",
            payload: theme
          },
          "*"
        );
      },
      requestBeforeClose: async () => {
        try {
          const allowed = await pushToPlugin("lifecycle.beforeClose", {});
          return allowed !== false;
        } catch {
          return true;
        }
      }
    };

    onRegisterHandle?.(handle);
    return () => {
      onRegisterHandle?.(null);
    };
  }, [pluginId, onRegisterHandle]);

  // 订阅同 pluginId 的多实例存储变更并推送至当前 iframe。
  useEffect(() => {
    return subscribePluginStorageChange(pluginId, (change) => {
      iframeRef.current?.contentWindow?.postMessage(
        {
          channel: "sst:plugin-host-event",
          eventName: "storage:changed",
          payload: change
        },
        "*"
      );
    });
  }, [pluginId]);

  // 监听来自当前 iframe 的 RPC 请求、事件订阅与 push 响应。
  useEffect(() => {
    const subscribedMap = subscribedEventsRef.current;
    const pendingMap = pendingPushRef.current;

    const handleMessage = async (event: MessageEvent) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;

      const raw = event.data as
        | RpcRequestMessage
        | HostPushResponseMessage
        | EventControlMessage
        | undefined;
      if (!raw || typeof raw !== "object" || !("channel" in raw)) return;

      // 1) 处理插件对宿主 push 指令的响应（如 mcp.callTool）。
      if (raw.channel === "sst:plugin-host-push-response") {
        const waiter = pendingMap.get(raw.requestId);
        if (!waiter) return;
        pendingMap.delete(raw.requestId);
        if (raw.ok) {
          waiter.resolve(raw.result);
        } else {
          waiter.reject(new Error(raw.error || "插件执行失败"));
        }
        return;
      }

      // 2) 处理插件对全局事件的订阅/退订（禁止订阅 host: / terminal: 保留频道）。
      if (raw.channel === "sst:plugin-event-sub") {
        if (
          !raw.eventName ||
          raw.eventName.startsWith("host:") ||
          raw.eventName.startsWith("terminal:")
        ) {
          return;
        }
        if (raw.action === "subscribe") {
          if (!subscribedMap.has(raw.eventName)) {
            const unsub = subscribePluginEvent(raw.eventName, (payload) => {
              targetWindow.postMessage(
                {
                  channel: "sst:plugin-host-event",
                  eventName: raw.eventName,
                  payload
                },
                "*"
              );
            });
            subscribedMap.set(raw.eventName, unsub);
          }
        } else if (raw.action === "unsubscribe" && raw.eventName) {
          const unsub = subscribedMap.get(raw.eventName);
          unsub?.();
          subscribedMap.delete(raw.eventName);
        }
        return;
      }

      // 3) 处理标准插件 RPC 调用。
      if (raw.channel === "sst:plugin-rpc" && raw.requestId) {
        const reply = (ok: boolean, result?: unknown, error?: string) => {
          targetWindow.postMessage(
            {
              channel: "sst:plugin-rpc-response",
              requestId: raw.requestId,
              ok,
              result,
              error
            },
            "*"
          );
        };

        try {
          const result = await dispatcher(raw.method, raw.args || {});
          reply(true, result);
          if (raw.method === "init") {
            onReady?.();
          }
        } catch (error) {
          reply(false, undefined, error instanceof Error ? error.message : String(error));
        }
      }
    };

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
      subscribedMap.forEach((unsub) => unsub());
      subscribedMap.clear();
      pendingMap.forEach((waiter) => waiter.reject(new Error("插件沙箱已卸载")));
      pendingMap.clear();
    };
  }, [dispatcher, onReady]);

  return (
    <iframe
      ref={iframeRef}
      title={`plugin-${pluginId}-${mode}`}
      src={srcUrl}
      sandbox="allow-scripts allow-forms allow-downloads"
      className={
        mode === "headless"
          ? "pointer-events-none fixed -left-[9999px] -top-[9999px] h-px w-px opacity-0"
          : "h-full w-full border-0 bg-base-100"
      }
    />
  );
}
