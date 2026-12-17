// DataStudio 标准外部插件 SDK (v2.0) — 零依赖浏览器运行版
export async function initPluginSdk(timeoutMs = 10000) {
  const pendingRpc = new Map();
  const eventListeners = new Map();
  const mcpToolHandlers = new Map();
  const beforeCloseHandlers = new Set();

  const callRpc = (method, args = {}) => {
    const requestId = `sdk-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingRpc.delete(requestId);
        reject(new Error(`插件 RPC 调用超时: ${method}`));
      }, timeoutMs);
      pendingRpc.set(requestId, { resolve, reject, timer });
      window.parent.postMessage({ channel: "sst:plugin-rpc", requestId, method, args }, "*");
    });
  };

  window.addEventListener("message", async (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.channel === "sst:plugin-rpc-response" && typeof data.requestId === "string") {
      const waiter = pendingRpc.get(data.requestId);
      if (!waiter) return;
      window.clearTimeout(waiter.timer);
      pendingRpc.delete(data.requestId);
      if (data.ok) waiter.resolve(data.result);
      else waiter.reject(new Error(String(data.error || "未知 RPC 错误")));
      return;
    }

    if (data.channel === "sst:plugin-host-event" && typeof data.eventName === "string") {
      const set = eventListeners.get(data.eventName);
      if (!set) return;
      set.forEach((handler) => {
        try {
          handler(data.payload);
        } catch {
          // 忽略单个监听器异常
        }
      });
      return;
    }

    if (data.channel === "sst:plugin-host-push" && typeof data.requestId === "string") {
      const replyPush = (ok, result, error) => {
        window.parent.postMessage(
          { channel: "sst:plugin-host-push-response", requestId: data.requestId, ok, result, error },
          "*"
        );
      };
      try {
        if (data.method === "mcp.callTool") {
          const payload = data.payload || {};
          const handler = mcpToolHandlers.get(payload.toolName);
          if (!handler) throw new Error(`插件未注册 MCP 工具处理器: ${payload.toolName}`);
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
  });

  const subscribeHostEvent = (eventName, handler) => {
    let set = eventListeners.get(eventName);
    const isFirst = !set;
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(handler);
    if (isFirst && eventName !== "theme:changed" && eventName !== "storage:changed") {
      window.parent.postMessage({ channel: "sst:plugin-event-sub", action: "subscribe", eventName }, "*");
    }
    return () => {
      const current = eventListeners.get(eventName);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        eventListeners.delete(eventName);
        if (eventName !== "theme:changed" && eventName !== "storage:changed") {
          window.parent.postMessage({ channel: "sst:plugin-event-sub", action: "unsubscribe", eventName }, "*");
        }
      }
    };
  };

  const initInfo = await callRpc("init");
  const initialLaunchParams = initInfo.launchParams || {};

  // 统一生命周期钩子：封装冷启动、热传参、Tab 前后台切换、权限变更与关闭前清理。
  const lifecycle = {
    onLaunch: (handler) => {
      if (initialLaunchParams && Object.keys(initialLaunchParams).length > 0) {
        try {
          handler(initialLaunchParams);
        } catch {
          // 忽略单个监听器异常
        }
      }
      return subscribeHostEvent("host:launch-params", (payload) => {
        if (payload && payload.pluginId === initInfo.pluginId) {
          handler(payload.params || {});
        }
      });
    },
    onActivate: (handler) => {
      const unsubHost = subscribeHostEvent("host:tab-visibility", (payload) => {
        if (payload && payload.pluginId === initInfo.pluginId && payload.active === true) {
          handler();
        }
      });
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
      const unsubHost = subscribeHostEvent("host:tab-visibility", (payload) => {
        if (payload && payload.pluginId === initInfo.pluginId && payload.active === false) {
          handler();
        }
      });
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
      subscribeHostEvent("host:permissions-changed", (payload) => {
        if (payload && payload.pluginId === initInfo.pluginId && Array.isArray(payload.grantedPermissions)) {
          handler(payload.grantedPermissions);
        }
      }),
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
      const unsubHost = subscribeHostEvent("host:before-close", (payload) => {
        if (payload && payload.pluginId === initInfo.pluginId) {
          invokeOnce();
        }
      });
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
    grantedPermissions: initInfo.grantedPermissions || [],
    launchParams: initialLaunchParams,
    initialTheme: initInfo.theme || { mode: "light", tokens: {} },
    lifecycle,
    storage: {
      get: (key) => callRpc("storage.get", { key }),
      set: (key, value) => callRpc("storage.set", { key, value }),
      remove: (key) => callRpc("storage.remove", { key }),
      onChange: (handler) => subscribeHostEvent("storage:changed", handler)
    },
    ui: {
      notify: (message, tone = "info") => callRpc("ui.notify", { message, tone }),
      confirm: (options) => callRpc("ui.confirm", options),
      openPlugin: (pluginId, params) => callRpc("ui.openPlugin", { pluginId, params }),
      closeSelf: () => callRpc("ui.closeSelf"),
      setTabStatus: (tone, tooltip) => callRpc("ui.setTabStatus", { tone, tooltip })
    },
    theme: {
      getCurrent: () => callRpc("theme.getCurrent"),
      onChange: (handler) => subscribeHostEvent("theme:changed", handler)
    },
    clipboard: {
      readText: () => callRpc("clipboard.readText"),
      writeText: (text) => callRpc("clipboard.writeText", { text }),
      writeImage: (dataUrl) => callRpc("clipboard.writeImage", { dataUrl })
    },
    fs: {
      openFile: (options) => callRpc("fs.openFile", options || {}),
      saveFile: (options) => callRpc("fs.saveFile", options)
    },
    workspace: {
      getActiveSourceSummary: () => callRpc("workspace.getActiveSourceSummary"),
      getActiveEditorSelection: () => callRpc("workspace.getActiveEditorSelection"),
      insertTextToActiveEditor: (text) => callRpc("workspace.insertTextToActiveEditor", { text })
    },
    events: {
      emit: (eventName, payload) => callRpc("events.emit", { eventName, payload }),
      on: (eventName, handler) => subscribeHostEvent(eventName, handler)
    },
    capabilities: {
      invoke: (capabilityName, payload) => callRpc("capabilities.invoke", { capabilityName, payload: payload || {} })
    },
    mcp: {
      registerToolHandler: (toolName, handler) => {
        mcpToolHandlers.set(toolName, handler);
        return () => mcpToolHandlers.delete(toolName);
      }
    }
  };
}
