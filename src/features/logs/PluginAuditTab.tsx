import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, Copy, RefreshCw, Search, ShieldAlert, Trash2, X } from "lucide-react";
import { Select } from "../../components/Select";

// 插件权限审计条目（与后端 PluginAuditEntry 对齐）。
export type PluginAuditEntry = {
  id: number;
  pluginId: string;
  pluginName: string;
  permission: string;
  action: string;
  riskLevel: string;
  targetSummary: string;
  inputDetail: string;
  outputDetail: string;
  status: string;
  exitCode: number | null;
  durationMs: number;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
};

// 状态中文标签与样式映射。
const STATUS_META: Record<string, { label: string; className: string }> = {
  running: { label: "运行中", className: "bg-info/15 text-info" },
  success: { label: "成功", className: "bg-success/15 text-success" },
  failed: { label: "失败", className: "bg-error/15 text-error" },
  stopped: { label: "已停止", className: "bg-warning/15 text-warning" },
  denied: { label: "已拦截", className: "bg-error/20 text-error font-semibold" },
  cancelled: { label: "已取消", className: "bg-neutral/15 text-neutral/75" }
};

// 插件权限审计视图：支持按插件、权限与状态过滤，以及输入/输出详情检视。
export function PluginAuditTab() {
  const [items, setItems] = useState<PluginAuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [pluginFilter, setPluginFilter] = useState("");
  const [permissionFilter, setPermissionFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [selectedItem, setSelectedItem] = useState<PluginAuditEntry | null>(null);
  const [copiedKey, setCopiedKey] = useState("");

  // 从后端加载插件权限审计记录。
  const loadAudits = useCallback(async () => {
    setLoading(true);
    setErrorMsg("");
    try {
      const rows = await invoke<PluginAuditEntry[]>("list_plugin_audit_logs", {
        pluginId: pluginFilter || null,
        permission: permissionFilter || null,
        status: statusFilter || null,
        limit: 200
      });
      setItems(rows);
      setSelectedItem((prev) => (prev ? rows.find((r) => r.id === prev.id) || null : rows[0] || null));
    } catch (err) {
      setErrorMsg(`加载插件权限审计失败：${String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [pluginFilter, permissionFilter, statusFilter]);

  useEffect(() => {
    let cancelled = false;
    void invoke<PluginAuditEntry[]>("list_plugin_audit_logs", {
      pluginId: pluginFilter || null,
      permission: permissionFilter || null,
      status: statusFilter || null,
      limit: 200
    })
      .then((rows) => {
        if (cancelled) return;
        setErrorMsg("");
        setItems(rows);
        setSelectedItem((prev) => (prev ? rows.find((r) => r.id === prev.id) || null : rows[0] || null));
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(`加载插件权限审计失败：${String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [pluginFilter, permissionFilter, statusFilter]);

  // 清空当前筛选或全部插件审计日志。
  const handleClear = async () => {
    try {
      await invoke("clear_plugin_audit_logs", {
        pluginId: pluginFilter || null
      });
      setItems([]);
      setSelectedItem(null);
    } catch (err) {
      setErrorMsg(`清空插件审计失败：${String(err)}`);
    }
  };

  // 动态提取出现过的插件与权限选项供下拉筛选。
  const pluginOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const item of items) {
      if (!seen.has(item.pluginId)) {
        seen.set(item.pluginId, item.pluginName || item.pluginId);
      }
    }
    return [
      { value: "", label: "全部插件" },
      ...Array.from(seen.entries()).map(([id, name]) => ({ value: id, label: name === id ? id : `${name} (${id})` }))
    ];
  }, [items]);

  const permissionOptions = useMemo(() => {
    const perms = Array.from(new Set(items.map((item) => item.permission))).sort();
    return [{ value: "", label: "全部权限" }, ...perms.map((p) => ({ value: p, label: p }))];
  }, [items]);

  const statusOptions = [
    { value: "", label: "全部状态" },
    { value: "running", label: "运行中" },
    { value: "success", label: "成功" },
    { value: "denied", label: "已拦截" },
    { value: "failed", label: "失败" },
    { value: "stopped", label: "已停止" },
    { value: "cancelled", label: "已取消" }
  ];

  // 本地关键字过滤。
  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.pluginId.toLowerCase().includes(q) ||
        item.pluginName.toLowerCase().includes(q) ||
        item.permission.toLowerCase().includes(q) ||
        item.action.toLowerCase().includes(q) ||
        item.targetSummary.toLowerCase().includes(q) ||
        item.inputDetail.toLowerCase().includes(q) ||
        item.outputDetail.toLowerCase().includes(q)
    );
  }, [items, keyword]);

  // 复制输入/输出文本。
  const handleCopy = (key: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? "" : prev)), 1500);
    });
  };

  return (
    <div className="flex h-full flex-col">
      {/* 顶部过滤栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-base-300/70 bg-base-200/35 px-4 py-2.5 text-[12px]">
        <div className="w-44">
          <Select value={pluginFilter} onChange={setPluginFilter} options={pluginOptions} size="xs" />
        </div>
        <div className="w-36">
          <Select value={permissionFilter} onChange={setPermissionFilter} options={permissionOptions} size="xs" />
        </div>
        <div className="w-28">
          <Select value={statusFilter} onChange={setStatusFilter} options={statusOptions} size="xs" />
        </div>
        <div className="relative min-w-[180px] flex-1">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral/50" />
          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索插件、命令、输入或输出内容…"
            className="input input-bordered input-xs h-7 w-full pl-7 pr-7 text-[12px]"
          />
          {keyword && (
            <button
              type="button"
              onClick={() => setKeyword("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral/50 hover:text-neutral"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => void loadAudits()}
          disabled={loading}
          className="btn btn-ghost btn-xs h-7 gap-1 border border-base-300/80"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          <span>刷新</span>
        </button>
        <button
          type="button"
          onClick={() => void handleClear()}
          disabled={items.length === 0}
          className="btn btn-ghost btn-xs h-7 gap-1 border border-base-300/80 text-error/80 hover:bg-error/10"
        >
          <Trash2 size={12} />
          <span>清空</span>
        </button>
      </div>

      {errorMsg && (
        <div className="border-b border-error/20 bg-error/10 px-4 py-1.5 text-[11px] text-error">{errorMsg}</div>
      )}

      {/* 主体左右分栏：左侧审计列表 + 右侧输入输出详情 */}
      <div className="flex min-h-0 flex-1">
        <div className="w-[46%] overflow-y-auto border-r border-base-300/70">
          {filteredItems.length === 0 ? (
            <div className="flex h-full items-center justify-center p-6 text-[12px] text-neutral/55">
              {loading ? "正在加载插件权限审计…" : "暂无匹配的插件权限审计记录"}
            </div>
          ) : (
            <div className="divide-y divide-base-300/60">
              {filteredItems.map((item) => {
                const statusMeta = STATUS_META[item.status] || {
                  label: item.status,
                  className: "bg-neutral/15 text-neutral/75"
                };
                const selected = selectedItem?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedItem(item)}
                    className={`flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors ${
                      selected ? "bg-primary/10" : "hover:bg-base-200/45"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[12px] font-semibold text-base-content">
                          {item.pluginName || item.pluginId}
                        </span>
                        <code className="shrink-0 rounded bg-base-200 px-1.5 py-0.5 text-[10px] text-neutral/80">
                          {item.permission}
                        </code>
                      </div>
                      <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${statusMeta.className}`}>
                        {statusMeta.label}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[11px] text-neutral/80">
                      {item.targetSummary || item.action}
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-neutral/55">
                      <span>{item.action}</span>
                      <span>
                        {item.durationMs > 0 ? `${item.durationMs}ms · ` : ""}
                        {new Date(item.createdAt).toLocaleString()}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 右侧详情检视区 */}
        <div className="flex-1 overflow-y-auto bg-base-200/20 p-4">
          {!selectedItem ? (
            <div className="flex h-full items-center justify-center text-[12px] text-neutral/55">
              选择左侧一条审计记录查看完整输入与输出
            </div>
          ) : (
            <div className="space-y-3 text-[12px]">
              <div className="rounded-xl border border-base-300/80 bg-base-100 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {selectedItem.status === "denied" || selectedItem.status === "failed" ? (
                      <ShieldAlert size={15} className="text-error" />
                    ) : (
                      <CheckCircle2 size={15} className="text-success" />
                    )}
                    <span className="font-semibold">{selectedItem.pluginName || selectedItem.pluginId}</span>
                    <code className="rounded bg-base-200 px-1.5 py-0.5 text-[10px]">{selectedItem.pluginId}</code>
                  </div>
                  <span className="text-[11px] text-neutral/60">
                    退出码：{selectedItem.exitCode ?? "-"} · 耗时：{selectedItem.durationMs} ms
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5 text-[11px] text-neutral/80">
                  <div>
                    <span className="text-neutral/55">权限：</span>
                    <code>{selectedItem.permission}</code>
                  </div>
                  <div>
                    <span className="text-neutral/55">动作：</span>
                    <code>{selectedItem.action}</code>
                  </div>
                </div>
                {selectedItem.errorMessage && (
                  <div className="mt-2 rounded-lg border border-error/25 bg-error/10 px-2.5 py-1.5 text-[11px] text-error">
                    {selectedItem.errorMessage}
                  </div>
                )}
              </div>

              {/* 输入参数详情 */}
              <div className="rounded-xl border border-base-300/80 bg-base-100 p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-neutral/80">输入参数 / 请求载荷（Input）</span>
                  {selectedItem.inputDetail && (
                    <button
                      type="button"
                      onClick={() => handleCopy("input", selectedItem.inputDetail)}
                      className="btn btn-ghost btn-xs h-6 gap-1 text-[10px]"
                    >
                      <Copy size={11} />
                      <span>{copiedKey === "input" ? "已复制" : "复制"}</span>
                    </button>
                  )}
                </div>
                <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-base-200/70 p-2.5 font-mono text-[11px] leading-relaxed">
                  {selectedItem.inputDetail || "（无输入详情）"}
                </pre>
              </div>

              {/* 输出内容详情 */}
              <div className="rounded-xl border border-base-300/80 bg-base-100 p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-neutral/80">执行输出（Output / stdout &amp; stderr）</span>
                  {selectedItem.outputDetail && (
                    <button
                      type="button"
                      onClick={() => handleCopy("output", selectedItem.outputDetail)}
                      className="btn btn-ghost btn-xs h-6 gap-1 text-[10px]"
                    >
                      <Copy size={11} />
                      <span>{copiedKey === "output" ? "已复制" : "复制"}</span>
                    </button>
                  )}
                </div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-base-200/70 p-2.5 font-mono text-[11px] leading-relaxed">
                  {selectedItem.outputDetail || "（无输出内容）"}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
