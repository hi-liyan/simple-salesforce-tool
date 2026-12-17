import { emitPluginEvent } from "./events.ts";
import type {
  ExternalPluginManifest,
  InstalledPluginRecord,
  PluginCategory,
  PluginMountTarget,
  PluginPermission,
  RegisteredPlugin
} from "./types.ts";

// 全局插件注册表：按 pluginId 存储已安装的外部插件元信息。
const pluginRegistry = new Map<string, RegisteredPlugin>();

// 注册或更新一个外部插件条目。
export function registerExternalPluginRecord(record: InstalledPluginRecord): RegisteredPlugin {
  let parsedManifest: Partial<ExternalPluginManifest> = {};
  try {
    parsedManifest = JSON.parse(record.manifestJson || "{}") as Partial<ExternalPluginManifest>;
  } catch {
    parsedManifest = {};
  }

  let grantedPermissions: PluginPermission[] = [];
  try {
    grantedPermissions = JSON.parse(record.grantedPermissions || "[]") as PluginPermission[];
  } catch {
    grantedPermissions = parsedManifest.permissions || [];
  }

  const mountTargets: PluginMountTarget[] =
    Array.isArray(parsedManifest.mountTargets) && parsedManifest.mountTargets.length > 0
      ? parsedManifest.mountTargets
      : ["workspace-tab"];

  const registered: RegisteredPlugin = {
    id: record.pluginId,
    name: record.name,
    version: record.version,
    apiVersion: record.apiVersion || "^2.0.0",
    description: record.description,
    author: parsedManifest.author,
    category: (record.category as PluginCategory) || "dev-tool",
    mountTargets,
    allowMultipleTabs: Boolean(parsedManifest.allowMultipleTabs),
    declaredPermissions: Array.isArray(parsedManifest.permissions) ? parsedManifest.permissions : [],
    grantedPermissions,
    networkDomains: Array.isArray(parsedManifest.networkDomains) ? parsedManifest.networkDomains : [],
    cliBinaries: Array.isArray(parsedManifest.cliBinaries) ? parsedManifest.cliBinaries : [],
    entryPath: parsedManifest.entry || "dist/index.html",
    enabled: record.enabled,
    mcp: parsedManifest.mcp || null
  };

  pluginRegistry.set(record.pluginId, registered);
  return registered;
}

// 批量同步后端已安装插件列表至前端注册表。
export function syncInstalledPluginsToRegistry(records: InstalledPluginRecord[]): void {
  const prevPermissions = new Map<string, string>();
  for (const [id, item] of pluginRegistry.entries()) {
    prevPermissions.set(id, JSON.stringify(item.grantedPermissions));
  }
  pluginRegistry.clear();
  records.forEach((record) => {
    const next = registerExternalPluginRecord(record);
    const oldSerialized = prevPermissions.get(next.id);
    if (oldSerialized !== undefined && oldSerialized !== JSON.stringify(next.grantedPermissions)) {
      emitPluginEvent("host:permissions-changed", {
        pluginId: next.id,
        grantedPermissions: next.grantedPermissions
      });
    }
  });
}

// 注销指定插件（用于卸载后清理）。
export function unregisterPlugin(pluginId: string): void {
  pluginRegistry.delete(pluginId);
}

// 根据 ID 获取插件信息。
export function getPlugin(pluginId: string): RegisteredPlugin | undefined {
  return pluginRegistry.get(pluginId);
}

// 列出全部已注册插件。
export function listPlugins(): RegisteredPlugin[] {
  return Array.from(pluginRegistry.values());
}

// 按挂载位置过滤插件列表（仅返回已启用插件）。
export function listPluginsByMountTarget(target: PluginMountTarget): RegisteredPlugin[] {
  return listPlugins().filter((plugin) => plugin.enabled && plugin.mountTargets.includes(target));
}

// 按分类过滤插件列表。
export function listPluginsByCategory(category: PluginCategory): RegisteredPlugin[] {
  return listPlugins().filter((plugin) => plugin.category === category);
}
