// DataStudio 标准插件 SDK（v2.0）：零依赖，供外部 `.sstplugin` 沙箱页面直接调用。

export type PluginNoticeTone = "info" | "success" | "warning" | "error";

export type PluginTheme = {
  mode: "light" | "dark";
  tokens: Record<string, string>;
};

export type McpToolHandler = (
  args: Record<string, unknown>,
  context: {
    callId: string;
    reportProgress: () => void;
  }
) => Promise<unknown> | unknown;

export interface PluginSdkContext {
  readonly pluginId: string;
  readonly version: string;
  readonly grantedPermissions: readonly string[];
  readonly launchParams: Record<string, unknown>;
  readonly initialTheme: PluginTheme;
  readonly lifecycle: {
    onLaunch: (handler: (params: Record<string, unknown>) => void) => () => void;
    onActivate: (handler: () => void) => () => void;
    onDeactivate: (handler: () => void) => () => void;
    onPermissionsChanged: (handler: (grantedPermissions: string[]) => void) => () => void;
    onBeforeClose: (
      handler: () => boolean | Promise<boolean> | void | Promise<void>
    ) => () => void;
    onClosed: (handler: () => void) => () => void;
  };

  storage: {
    get: <T = unknown>(key: string) => Promise<T | null>;
    set: <T = unknown>(key: string, value: T) => Promise<void>;
    remove: (key: string) => Promise<void>;
    onChange: (handler: (change: { key: string; value: unknown }) => void) => () => void;
  };

  ui: {
    notify: (message: string, tone?: PluginNoticeTone) => Promise<void>;
    confirm: (options: {
      title: string;
      message: string;
      confirmText?: string;
      danger?: boolean;
    }) => Promise<boolean>;
    openPlugin: (pluginId: string, params?: Record<string, unknown>) => Promise<void>;
    closeSelf: () => Promise<void>;
    setTabStatus: (
      tone: "none" | "idle" | "success" | "warning" | "error",
      tooltip?: string
    ) => Promise<void>;
  };

  theme: {
    getCurrent: () => Promise<PluginTheme>;
    onChange: (handler: (theme: PluginTheme) => void) => () => void;
  };

  clipboard: {
    readText: () => Promise<string>;
    writeText: (text: string) => Promise<void>;
    writeImage: (dataUrl: string) => Promise<void>;
  };

  fs: {
    openFile: (options?: {
      multiple?: boolean;
      filters?: Array<{ name: string; extensions: string[] }>;
    }) => Promise<Array<{ name: string; contentBase64: string }> | null>;
    saveFile: (options: {
      defaultName: string;
      contentBase64: string;
      filters?: Array<{ name: string; extensions: string[] }>;
    }) => Promise<boolean>;
  };

  workspace: {
    getActiveSourceSummary: () => Promise<{ id: string; name: string; sourceType: string } | null>;
    getActiveEditorSelection: () => Promise<string>;
    insertTextToActiveEditor: (text: string) => Promise<void>;
  };

  events: {
    emit: <T = unknown>(eventName: string, payload: T) => Promise<void>;
    on: <T = unknown>(eventName: string, handler: (payload: T) => void) => () => void;
  };

  capabilities: {
    invoke: <T = unknown>(capabilityName: string, payload?: Record<string, unknown>) => Promise<T>;
  };

  mcp: {
    registerToolHandler: (toolName: string, handler: McpToolHandler) => () => void;
  };
}

// 初始化插件 SDK 并与宿主完成 RPC 握手。
export async function initPluginSdk(timeoutMs = 10_000): Promise<PluginSdkContext> {
  const pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: number }
  >();
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const mcpToolHandlers = new Map<string, McpToolHandler>();
  const beforeCloseHandlers = new Set<() => boolean | Promise<boolean> | void | Promise<void>>();

  const callRpc = <T = unknown>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    const requestId = `sdk-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingRpc.delete(requestId);
        reject(new Error(`插件 RPC 调用超时: ${method}`));
      }, timeoutMs);

      pendingRpc.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      });

      window.parent.postMessage(
        {
          channel: "sst:plugin-rpc",
          requestId,
          method,
          args
        },
        "*"
      );
    });
  };

  const handleMessage = async (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const data = event.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") return;

    // 1) RPC 响应回传。
    if (data.channel === "sst:plugin-rpc-response" && typeof data.requestId === "string") {
      const waiter = pendingRpc.get(data.requestId);
      if (!waiter) return;
      window.clearTimeout(waiter.timer);
      pendingRpc.delete(data.requestId);
      if (data.ok) {
        waiter.resolve(data.result);
      } else {
        waiter.reject(new Error(String(data.error || "未知 RPC 错误")));
      }
      return;
    }

    // 2) 宿主事件推送（主题、存储同步、全局事件）。
    if (data.channel === "sst:plugin-host-event" && typeof data.eventName === "string") {
      const set = eventListeners.get(data.eventName);
      if (!set) return;
      set.forEach((handler) => {
        try {
          handler(data.payload);
        } catch {
          // 忽略单个监听器异常。
        }
      });
      return;
    }

    // 3) 宿主主动指令推送（如 AI 调用插件 MCP 工具）。
    if (data.channel === "sst:plugin-host-push" && typeof data.requestId === "string") {
      const replyPush = (ok: boolean, result?: unknown, error?: string) => {
        window.parent.postMessage(
          {
            channel: "sst:plugin-host-push-response",
            requestId: data.requestId,
            ok,
            result,
            error
          },
          "*"
        );
      };

      try {
        if (data.method === "mcp.callTool") {
          const payload = (data.payload as {
            callId: string;
            toolName: string;
            arguments: Record<string, unknown>;
          }) || { callId: "", toolName: "", arguments: {} };
          const handler = mcpToolHandlers.get(payload.toolName);
          if (!handler) {
            throw new Error(`插件未注册 MCP 工具处理器: ${payload.toolName}`);
          }
          const result = await handler(payload.arguments || {}, {
            callId: payload.callId,
            reportProgress: () => {
              void callRpc("mcp.progress", { callId: payload.callId }).catch(() => {});
            }
          });
          replyPush(true, result);
          return;
        }
        if (data.method === "lifecycle.beforeClose") {
          for (const handler of Array.from(beforeCloseHandlers)) {
            const allowed = await handler();
            if (allowed === false) {
              replyPush(true, false);
              return;
            }
          }
          replyPush(true, true);
          return;
        }
        throw new Error(`未知宿主推送方法: ${String(data.method)}`);
      } catch (error) {
        replyPush(false, undefined, error instanceof Error ? error.message : String(error));
      }
    }
  };

  window.addEventListener("message", handleMessage);

  const subscribeHostEvent = <T = unknown>(eventName: string, handler: (payload: T) => void) => {
    let set = eventListeners.get(eventName);
    const isFirst = !set;
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(handler as (payload: unknown) => void);
    if (isFirst && eventName !== "theme:changed" && eventName !== "storage:changed") {
      window.parent.postMessage(
        { channel: "sst:plugin-event-sub", action: "subscribe", eventName },
        "*"
      );
    }
    return () => {
      const current = eventListeners.get(eventName);
      if (!current) return;
      current.delete(handler as (payload: unknown) => void);
      if (current.size === 0) {
        eventListeners.delete(eventName);
        if (eventName !== "theme:changed" && eventName !== "storage:changed") {
          window.parent.postMessage(
            { channel: "sst:plugin-event-sub", action: "unsubscribe", eventName },
            "*"
          );
        }
      }
    };
  };

  const initInfo = await callRpc<{
    pluginId: string;
    version: string;
    grantedPermissions: string[];
    theme: PluginTheme;
    launchParams: Record<string, unknown>;
  }>("init");

  const initialLaunchParams = initInfo.launchParams || {};

  // 统一生命周期钩子：封装冷启动、热传参、Tab 前后台切换、权限变更与关闭前清理。
  const lifecycle: PluginSdkContext["lifecycle"] = {
    onLaunch: (handler) => {
      if (initialLaunchParams && Object.keys(initialLaunchParams).length > 0) {
        try {
          handler(initialLaunchParams);
        } catch {
          // 忽略单个监听器异常
        }
      }
      return subscribeHostEvent<{ pluginId?: string; params?: Record<string, unknown> }>(
        "host:launch-params",
        (payload) => {
          if (payload && payload.pluginId === initInfo.pluginId) {
            handler(payload.params || {});
          }
        }
      );
    },
    onActivate: (handler) => {
      const unsubHost = subscribeHostEvent<{ pluginId?: string; active?: boolean }>(
        "host:tab-visibility",
        (payload) => {
          if (payload && payload.pluginId === initInfo.pluginId && payload.active === true) {
            handler();
          }
        }
      );
      const onVis = () => {
        if (!document.hidden) handler();
      };
      document.addEventListener("visibilitychange", onVis);
      return () => {
        unsubHost();
        document.removeEventListener("visibilitychange", onVis);
      };
    },
    onDeactivate: (handler) => {
      const unsubHost = subscribeHostEvent<{ pluginId?: string; active?: boolean }>(
        "host:tab-visibility",
        (payload) => {
          if (payload && payload.pluginId === initInfo.pluginId && payload.active === false) {
            handler();
          }
        }
      );
      const onVis = () => {
        if (document.hidden) handler();
      };
      document.addEventListener("visibilitychange", onVis);
      return () => {
        unsubHost();
        document.removeEventListener("visibilitychange", onVis);
      };
    },
    onPermissionsChanged: (handler) =>
      subscribeHostEvent<{ pluginId?: string; grantedPermissions?: string[] }>(
        "host:permissions-changed",
        (payload) => {
          if (
            payload &&
            payload.pluginId === initInfo.pluginId &&
            Array.isArray(payload.grantedPermissions)
          ) {
            handler(payload.grantedPermissions);
          }
        }
      ),
    onBeforeClose: (handler) => {
      beforeCloseHandlers.add(handler);
      return () => {
        beforeCloseHandlers.delete(handler);
      };
    },
    onClosed: (handler) => {
      let fired = false;
      const invokeOnce = () => {
        if (fired) return;
        fired = true;
        handler();
      };
      const unsubHost = subscribeHostEvent<{ pluginId?: string }>(
        "host:before-close",
        (payload) => {
          if (payload && payload.pluginId === initInfo.pluginId) {
            invokeOnce();
          }
        }
      );
      window.addEventListener("pagehide", invokeOnce, { once: true });
      return () => {
        unsubHost();
        window.removeEventListener("pagehide", invokeOnce);
      };
    }
  };

  return {
    pluginId: initInfo.pluginId,
    version: initInfo.version,
    grantedPermissions: initInfo.grantedPermissions,
    launchParams: initialLaunchParams,
    initialTheme: initInfo.theme,
    lifecycle,
    storage: {
      get: (key) => callRpc("storage.get", { key }),
      set: async (key, value) => {
        await callRpc("storage.set", { key, value });
      },
      remove: async (key) => {
        await callRpc("storage.remove", { key });
      },
      onChange: (handler) => subscribeHostEvent("storage:changed", handler)
    },
    ui: {
      notify: async (message, tone = "info") => {
        await callRpc("ui.notify", { message, tone });
      },
      confirm: (options) => callRpc<boolean>("ui.confirm", options),
      openPlugin: async (pluginId, params) => {
        await callRpc("ui.openPlugin", { pluginId, params });
      },
      closeSelf: async () => {
        await callRpc("ui.closeSelf");
      },
      setTabStatus: async (tone, tooltip) => {
        await callRpc("ui.setTabStatus", { tone, tooltip });
      }
    },
    theme: {
      getCurrent: () => callRpc<PluginTheme>("theme.getCurrent"),
      onChange: (handler) => subscribeHostEvent<PluginTheme>("theme:changed", handler)
    },
    clipboard: {
      readText: () => callRpc<string>("clipboard.readText"),
      writeText: async (text) => {
        await callRpc("clipboard.writeText", { text });
      },
      writeImage: async (dataUrl) => {
        await callRpc("clipboard.writeImage", { dataUrl });
      }
    },
    fs: {
      openFile: (options) => callRpc("fs.openFile", options || {}),
      saveFile: (options) => callRpc("fs.saveFile", options)
    },
    workspace: {
      getActiveSourceSummary: () => callRpc("workspace.getActiveSourceSummary"),
      getActiveEditorSelection: () => callRpc("workspace.getActiveEditorSelection"),
      insertTextToActiveEditor: async (text) => {
        await callRpc("workspace.insertTextToActiveEditor", { text });
      }
    },
    events: {
      emit: async (eventName, payload) => {
        await callRpc("events.emit", { eventName, payload });
      },
      on: (eventName, handler) => subscribeHostEvent(eventName, handler)
    },
    capabilities: {
      invoke: (capabilityName, payload) =>
        callRpc("capabilities.invoke", { capabilityName, payload: payload || {} })
    },
    mcp: {
      registerToolHandler: (toolName, handler) => {
        mcpToolHandlers.set(toolName, handler);
        return () => {
          mcpToolHandlers.delete(toolName);
        };
      }
    }
  };
}
