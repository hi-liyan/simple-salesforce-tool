import { useRef, useState } from "react";
import {
  ArrowLeft,
  Blocks,
  CheckCircle2,
  Info,
  Puzzle,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle
} from "lucide-react";
import { api } from "../../api/index.ts";
import { PluginInstallModal } from "./PluginInstallModal.tsx";
import {
  registerExternalPluginRecord,
  syncInstalledPluginsToRegistry,
  unregisterPlugin
} from "./registry.ts";
import {
  PLUGIN_PERMISSION_META,
  type PluginPackageInspection,
  type RegisteredPlugin
} from "./types.ts";

type PluginCenterModalProps = {
  open: boolean;
  plugins: RegisteredPlugin[];
  onClose: () => void;
  onLaunchPlugin: (pluginId: string, forceNewTab?: boolean) => void;
  onPluginUninstalled: (pluginId: string) => void;
  onRegistryChanged: () => void;
};

// 插件中心浮岛弹窗：支持安装审批、启用/禁用、查看详情与权限、二次确认卸载。
export function PluginCenterModal({
  open,
  plugins,
  onClose,
  onLaunchPlugin,
  onPluginUninstalled,
  onRegistryChanged
}: PluginCenterModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [installError, setInstallError] = useState("");
  const [installing, setInstalling] = useState(false);
  const [pendingInstall, setPendingInstall] = useState<{
    bytes: number[];
    inspection: PluginPackageInspection;
  } | null>(null);

  // 当前查看详情的插件 ID。
  const [detailPluginId, setDetailPluginId] = useState<string | null>(null);
  // 待二次确认卸载的插件。
  const [pendingUninstall, setPendingUninstall] = useState<RegisteredPlugin | null>(null);
  const [clearDataOnUninstall, setClearDataOnUninstall] = useState(true);
  const [uninstalling, setUninstalling] = useState(false);

  if (!open) return null;

  const detailPlugin = detailPluginId ? plugins.find((p) => p.id === detailPluginId) || null : null;

  const handleClose = () => {
    setPendingInstall(null);
    setPendingUninstall(null);
    setDetailPluginId(null);
    setInstallError("");
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-[680px] rounded-2xl border border-base-300 bg-base-100 p-4 shadow-2xl">
        {/* 头部标题栏 */}
        <div className="mb-3 flex items-center justify-between border-b border-base-300/70 pb-2.5">
          <div className="flex items-center gap-2 text-[14px] font-semibold">
            {detailPlugin ? (
              <button
                type="button"
                onClick={() => setDetailPluginId(null)}
                className="flex h-6 w-6 items-center justify-center rounded-md text-neutral/70 hover:bg-base-200"
                title="返回插件列表"
              >
                <ArrowLeft size={14} />
              </button>
            ) : (
              <Blocks size={16} className="text-primary" />
            )}
            <span>{detailPlugin ? `插件详情 · ${detailPlugin.name}` : "插件中心"}</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".sstplugin,.zip"
              className="hidden"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                setInstallError("");
                try {
                  const buffer = await file.arrayBuffer();
                  const bytes = Array.from(new Uint8Array(buffer));
                  const inspection = (await api.inspectPluginPackageBytes(
                    bytes
                  )) as PluginPackageInspection;
                  setPendingInstall({ bytes, inspection });
                  setDetailPluginId(null);
                } catch (error) {
                  setInstallError(String(error));
                }
              }}
            />
            {!detailPlugin && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="btn btn-primary btn-xs gap-1"
              >
                <Upload size={12} />
                安装 .sstplugin
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral/70 hover:bg-base-200"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {installError && (
          <div className="mb-3 rounded-lg border border-error/40 bg-error/10 px-3 py-2 text-[12px] text-error">
            {installError}
          </div>
        )}

        {/* 安装权限审批弹窗 */}
        {pendingInstall && (
          <PluginInstallModal
            inspection={pendingInstall.inspection}
            installing={installing}
            onCancel={() => setPendingInstall(null)}
            onConfirm={async (approvedPermissions) => {
              setInstalling(true);
              try {
                const installed = await api.installPluginPackageBytes(
                  pendingInstall.bytes,
                  approvedPermissions
                );
                registerExternalPluginRecord(installed);
                setPendingInstall(null);
                onRegistryChanged();
              } catch (error) {
                setInstallError(String(error));
              } finally {
                setInstalling(false);
              }
            }}
          />
        )}

        {/* 卸载二次确认卡片 */}
        {pendingUninstall && (
          <div className="mb-3 rounded-xl border border-error/40 bg-error/5 p-3.5 text-[12px]">
            <div className="font-semibold text-error">
              确认卸载插件「{pendingUninstall.name}」？
            </div>
            <p className="mt-1 text-[11px] text-neutral/75">
              插件 ID：<code className="rounded bg-base-200 px-1">{pendingUninstall.id}</code>
              ，卸载后将移除插件安装目录并关闭已打开的相关标签页。
            </p>
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-base-content">
              <input
                type="checkbox"
                className="checkbox checkbox-error checkbox-xs"
                checked={clearDataOnUninstall}
                onChange={(e) => setClearDataOnUninstall(e.target.checked)}
              />
              <span>同时清除该插件保存在本地的隔离存储数据（plugin_kv_store）</span>
            </label>
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={uninstalling}
                onClick={() => setPendingUninstall(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-error btn-xs"
                disabled={uninstalling}
                onClick={async () => {
                  setUninstalling(true);
                  try {
                    const targetId = pendingUninstall.id;
                    await api.uninstallPlugin(targetId, !clearDataOnUninstall);
                    unregisterPlugin(targetId);
                    onPluginUninstalled(targetId);
                    setPendingUninstall(null);
                    if (detailPluginId === targetId) {
                      setDetailPluginId(null);
                    }
                    onRegistryChanged();
                  } catch (error) {
                    setInstallError(String(error));
                  } finally {
                    setUninstalling(false);
                  }
                }}
              >
                {uninstalling ? "正在卸载..." : "确认卸载"}
              </button>
            </div>
          </div>
        )}

        {/* 详情视图 vs 列表视图 */}
        {detailPlugin ? (
          <PluginDetailView
            plugin={detailPlugin}
            onOpen={(forceNewTab) => onLaunchPlugin(detailPlugin.id, forceNewTab)}
            onRequestUninstall={() => {
              setClearDataOnUninstall(true);
              setPendingUninstall(detailPlugin);
            }}
          />
        ) : (
          <div className="grid max-h-[60vh] grid-cols-2 gap-2.5 overflow-auto pr-0.5">
            {plugins.length === 0 && (
              <div className="col-span-2 rounded-xl border border-dashed border-base-300 bg-base-200/30 px-4 py-8 text-center text-[12px] text-neutral/70">
                暂无已安装插件，可点击右上角「安装 .sstplugin」导入本地插件包。
              </div>
            )}
            {plugins.map((plugin) => {
              const isDisabled = plugin.enabled === false;
              return (
                <div
                  key={plugin.id}
                  className={`flex items-start gap-2.5 rounded-xl border border-base-300/80 bg-base-200/35 p-3 transition-colors ${isDisabled ? "opacity-60" : "hover:border-primary/40 hover:bg-primary/5"}`}
                >
                  <button
                    type="button"
                    disabled={isDisabled}
                    onClick={() => onLaunchPlugin(plugin.id)}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <Puzzle size={16} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[13px] font-semibold">{plugin.name}</span>
                        <span className="rounded bg-base-300/60 px-1.5 py-0.5 text-[10px] text-neutral/70">
                          v{plugin.version}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-neutral/70">
                        {plugin.description}
                      </p>
                    </div>
                  </button>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <input
                      type="checkbox"
                      className="toggle toggle-xs toggle-primary"
                      checked={!isDisabled}
                      title={isDisabled ? "启用插件" : "禁用插件"}
                      onChange={async () => {
                        await api.setInstalledPluginEnabled(plugin.id, Boolean(isDisabled));
                        const records = await api.listInstalledPlugins();
                        syncInstalledPluginsToRegistry(records);
                        onRegistryChanged();
                      }}
                    />
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        title="查看插件信息与权限"
                        className="btn btn-ghost btn-xs px-1 text-neutral/75 hover:text-primary"
                        onClick={() => setDetailPluginId(plugin.id)}
                      >
                        <Info size={12} />
                      </button>
                      <button
                        type="button"
                        title="卸载插件"
                        className="btn btn-ghost btn-xs px-1 text-error"
                        onClick={() => {
                          setClearDataOnUninstall(true);
                          setPendingUninstall(plugin);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// 插件详情子视图：展示元信息、权限授权状态、网络策略与 MCP 工具。
function PluginDetailView({
  plugin,
  onOpen,
  onRequestUninstall
}: {
  plugin: RegisteredPlugin;
  onOpen: (forceNewTab?: boolean) => void;
  onRequestUninstall: () => void;
}) {
  const grantedSet = new Set(plugin.grantedPermissions);
  const allPerms = Array.from(new Set([...plugin.declaredPermissions, ...plugin.grantedPermissions]));
  const mcpTools = plugin.mcp?.tools || [];

  return (
    <div className="max-h-[65vh] space-y-3 overflow-auto pr-1 text-[12px]">
      <div className="rounded-xl border border-base-300/80 bg-base-200/30 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-[14px] font-semibold">
              <span>{plugin.name}</span>
              <span className="rounded bg-base-300/70 px-1.5 py-0.5 text-[10px]">
                v{plugin.version}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] ${plugin.enabled ? "bg-success/15 text-success" : "bg-neutral/15 text-neutral/70"}`}
              >
                {plugin.enabled ? "已启用" : "已禁用"}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-neutral/75">{plugin.description}</p>
          </div>
          <div className="flex items-center gap-1.5">
            {plugin.enabled && (
              <>
                <button type="button" className="btn btn-primary btn-xs" onClick={() => onOpen(false)}>
                  打开
                </button>
                {plugin.mountTargets.includes("workspace-tab") && (
                  <button
                    type="button"
                    className="btn btn-outline btn-xs"
                    onClick={() => onOpen(true)}
                    title="强制在工作区新开一个独立实例标签页"
                  >
                    新开实例 Tab
                  </button>
                )}
              </>
            )}
            <button type="button" className="btn btn-ghost btn-xs text-error" onClick={onRequestUninstall}>
              卸载
            </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 border-t border-base-300/60 pt-2.5 text-[11px]">
          <div>
            <span className="text-neutral/60">插件 ID：</span>
            <code className="rounded bg-base-200 px-1">{plugin.id}</code>
          </div>
          <div>
            <span className="text-neutral/60">兼容 API：</span>
            <span>{plugin.apiVersion}</span>
          </div>
          <div>
            <span className="text-neutral/60">作者 / 分类：</span>
            <span>
              {plugin.author || "未署名"} · {plugin.category}
            </span>
          </div>
          <div>
            <span className="text-neutral/60">多实例支持：</span>
            <span>{plugin.allowMultipleTabs ? "默认允许打开多个 Tab" : "默认单实例（可手动新开 Tab）"}</span>
          </div>
          <div className="col-span-2">
            <span className="text-neutral/60">挂载目标：</span>
            <span>{plugin.mountTargets.join(", ")}</span>
          </div>
        </div>
      </div>

      {/* 权限状态列表 */}
      <div className="rounded-xl border border-base-300/80 bg-base-100 p-3">
        <div className="mb-2 flex items-center justify-between text-[12px] font-semibold">
          <span>权限清单与授权状态</span>
          {!grantedSet.has("network:http") ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-normal text-success">
              <CheckCircle2 size={12} />
              网络已隔离（connect-src &apos;none&apos;）
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] font-normal text-warning">
              <ShieldAlert size={12} />
              已授权外部网络访问
              {plugin.networkDomains.length > 0 ? ` (${plugin.networkDomains.join(", ")})` : ""}
            </span>
          )}
        </div>
        {allPerms.length === 0 ? (
          <div className="text-[11px] text-neutral/65">未申请任何系统权限。</div>
        ) : (
          <div className="space-y-1.5">
            {allPerms.map((perm) => {
              const meta = PLUGIN_PERMISSION_META[perm] || {
                label: perm,
                risk: "medium" as const,
                description: "外部声明权限"
              };
              const granted = grantedSet.has(perm);
              return (
                <div
                  key={perm}
                  className="flex items-center justify-between rounded-lg border border-base-300/60 bg-base-200/25 px-2.5 py-1.5"
                >
                  <div className="min-w-0 pr-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">{meta.label}</span>
                      <code className="rounded bg-base-200 px-1 text-[10px] text-neutral/75">
                        {perm}
                      </code>
                    </div>
                    <p className="mt-0.5 text-[11px] text-neutral/70">{meta.description}</p>
                    {perm === "cli:exec" && plugin.cliBinaries.length > 0 && (
                      <p className="mt-0.5 text-[10px] text-warning">
                        允许调用程序：{plugin.cliBinaries.join(", ")}
                      </p>
                    )}
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${granted ? "bg-success/15 text-success" : "bg-neutral/15 text-neutral/70"}`}
                  >
                    {granted ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
                    {granted ? "已授权" : "未授权"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 类 MCP 工具列表 */}
      {mcpTools.length > 0 && (
        <div className="rounded-xl border border-base-300/80 bg-base-100 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold">
            <Sparkles size={13} className="text-primary" />
            <span>暴露的 AI 能力（MCP Tools）</span>
          </div>
          <div className="space-y-1.5">
            {mcpTools.map((tool) => (
              <div
                key={tool.name}
                className="rounded-lg border border-base-300/60 bg-base-200/25 px-2.5 py-1.5"
              >
                <div className="flex items-center gap-2">
                  <code className="font-semibold text-primary">{tool.name}</code>
                  {tool.title && <span className="text-[11px] text-base-content">{tool.title}</span>}
                  {tool.requiresConfirmation && (
                    <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                      需人工确认
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-neutral/70">{tool.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
