// 全局插件事件总线与多实例存储变更广播器。

type EventHandler = (payload: unknown) => void;
type StorageChangeHandler = (payload: { pluginId: string; key: string; value: unknown }) => void;

const eventListeners = new Map<string, Set<EventHandler>>();
const storageChangeListeners = new Map<string, Set<StorageChangeHandler>>();

// 订阅全局插件事件。
export function subscribePluginEvent(eventName: string, handler: EventHandler): () => void {
  const listeners = eventListeners.get(eventName) || new Set<EventHandler>();
  listeners.add(handler);
  eventListeners.set(eventName, listeners);
  return () => {
    listeners.delete(handler);
    if (listeners.size === 0) {
      eventListeners.delete(eventName);
    }
  };
}

// 广播全局插件事件。
export function emitPluginEvent(eventName: string, payload: unknown): void {
  const listeners = eventListeners.get(eventName);
  if (!listeners) return;
  listeners.forEach((handler) => {
    try {
      handler(payload);
    } catch {
      // 单个监听器异常不应阻断其他订阅方。
    }
  });
}

// 订阅指定插件的 KV 存储变更（用于同插件多实例同步）。
export function subscribePluginStorageChange(
  pluginId: string,
  handler: StorageChangeHandler
): () => void {
  const listeners = storageChangeListeners.get(pluginId) || new Set<StorageChangeHandler>();
  listeners.add(handler);
  storageChangeListeners.set(pluginId, listeners);
  return () => {
    listeners.delete(handler);
    if (listeners.size === 0) {
      storageChangeListeners.delete(pluginId);
    }
  };
}

// 广播指定插件的 KV 存储变更。
export function emitPluginStorageChange(pluginId: string, key: string, value: unknown): void {
  const listeners = storageChangeListeners.get(pluginId);
  if (!listeners) return;
  listeners.forEach((handler) => {
    try {
      handler({ pluginId, key, value });
    } catch {
      // 忽略单个监听器异常。
    }
  });
}
