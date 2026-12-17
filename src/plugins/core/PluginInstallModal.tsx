import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ShieldAlert, Sparkles } from "lucide-react";
import {
  PLUGIN_PERMISSION_META,
  type PluginPackageInspection,
  type PluginPermission
} from "./types.ts";

type PluginInstallModalProps = {
  // 待审批的插件包预览数据。
  inspection: PluginPackageInspection;
  // 是否正在安装中。
  installing?: boolean;
  // 取消安装回调。
  onCancel: () => void;
  // 确认授权并安装回调（传出用户实际勾选批准的权限）。
  onConfirm: (approvedPermissions: PluginPermission[]) => void;
};

// 风险徽章样式映射。
const RISK_BADGE: Record<
  "low" | "medium" | "high",
  { text: string; className: string }
> = {
  low: { text: "低风险", className: "bg-success/15 text-success" },
  medium: { text: "中风险", className: "bg-warning/15 text-warning" },
  high: { text: "高风险", className: "bg-error/15 text-error" }
};

// 插件安装与权限审批弹窗：支持按项勾选权限、高危提示与升级权限增量对比。
export function PluginInstallModal({
  inspection,
  installing = false,
  onCancel,
  onConfirm
}: PluginInstallModalProps) {
  const { manifest, packageSha256, isUpgrade, previousVersion, previousGrantedPermissions } =
    inspection;

  const [selectedPermissions, setSelectedPermissions] = useState<Set<PluginPermission>>(
    () => new Set(manifest.permissions)
  );

  const previousSet = useMemo(
    () => new Set(previousGrantedPermissions || []),
    [previousGrantedPermissions]
  );

  const togglePermission = (perm: PluginPermission) => {
    setSelectedPermissions((prev) => {
      const next = new Set(prev);
      if (next.has(perm)) {
        next.delete(perm);
      } else {
        next.add(perm);
      }
      return next;
    });
  };

  const mcpToolsCount = manifest.mcp?.tools?.length || 0;

  return (
    <div className="mb-3 rounded-xl border border-primary/35 bg-primary/5 p-3.5 text-[12px]">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 font-semibold text-base-content">
            <span>
              {isUpgrade
                ? `升级插件：${manifest.name} (v${previousVersion || "?"} → v${manifest.version})`
                : `安装新插件：${manifest.name} (v${manifest.version})`}
            </span>
            {mcpToolsCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                <Sparkles size={10} />
                提供 {mcpToolsCount} 个 AI 工具
              </span>
            )}
          </div>
          <p className="mt-1 text-[11px] text-neutral/75">
            ID: <code className="rounded bg-base-200 px-1">{manifest.id}</code>
            {manifest.author ? ` · 作者: ${manifest.author}` : ""}
          </p>
          <p className="mt-0.5 text-[10px] text-neutral/60">
            SHA-256: <code className="break-all">{packageSha256}</code>
          </p>
        </div>
      </div>

      <div className="mt-3">
        <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-base-content/90">
          <span>权限审批（可按需取消勾选非必要权限）：</span>
          {!manifest.permissions.includes("network:http") && (
            <span className="inline-flex items-center gap-1 text-[10px] text-success">
              <CheckCircle2 size={11} />
              默认完全离线沙箱
            </span>
          )}
        </div>

        {manifest.permissions.length === 0 ? (
          <div className="rounded-lg border border-base-300/80 bg-base-100/70 px-3 py-2 text-[11px] text-neutral/70">
            该插件未申请任何敏感权限，将在完全隔离的离线沙箱中运行。
          </div>
        ) : (
          <div className="space-y-1.5">
            {manifest.permissions.map((perm) => {
              const meta = PLUGIN_PERMISSION_META[perm] || {
                label: perm,
                risk: "medium" as const,
                description: "外部声明权限"
              };
              const riskBadge = RISK_BADGE[meta.risk];
              const isNewInUpgrade = isUpgrade && !previousSet.has(perm);
              const checked = selectedPermissions.has(perm);
              return (
                <label
                  key={perm}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border border-base-300/80 bg-base-100/85 px-2.5 py-2 hover:border-primary/40"
                >
                  <input
                    type="checkbox"
                    className="checkbox checkbox-primary checkbox-xs mt-0.5"
                    checked={checked}
                    onChange={() => togglePermission(perm)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-base-content">{meta.label}</span>
                      <code className="rounded bg-base-200 px-1 text-[10px] text-neutral/80">
                        {perm}
                      </code>
                      <span className={`rounded px-1.5 py-0.5 text-[10px] ${riskBadge.className}`}>
                        {riskBadge.text}
                      </span>
                      {isNewInUpgrade && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                          <AlertTriangle size={10} />
                          本次升级新增
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-neutral/70">{meta.description}</p>
                    {perm === "network:http" && manifest.networkDomains && manifest.networkDomains.length > 0 && (
                      <p className="mt-0.5 text-[10px] text-warning">
                        <ShieldAlert size={10} className="mr-1 inline" />
                        允许域名：{manifest.networkDomains.join(", ")}
                      </p>
                    )}
                    {perm === "cli:exec" && manifest.cliBinaries && manifest.cliBinaries.length > 0 && (
                      <p className="mt-0.5 text-[10px] text-warning">
                        <ShieldAlert size={10} className="mr-1 inline" />
                        允许调用程序：{manifest.cliBinaries.join(", ")}
                      </p>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={installing}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary btn-xs"
          disabled={installing}
          onClick={() => onConfirm(Array.from(selectedPermissions))}
        >
          {installing ? "正在安装..." : "授权并安装"}
        </button>
      </div>
    </div>
  );
}
