import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Download, FileCode2, RefreshCw, Search, Trash2 } from "lucide-react";
import { aiApi } from "../../api/ai";
import { Select } from "../../components/Select";
import type { SalesforceSource } from "../../types";
import type { AiPromptAuditRecord, PromptRegistryInfoView } from "../../types/ai";

type AiPromptAuditTabProps = {
  // 数据源列表（用于按数据源筛选）。
  sources: SalesforceSource[];
};

type InspectorTabKey = "system" | "messages" | "tools" | "response" | "registry";

// 格式化 JSON 文本以便在审计检查器中可读展示。
function formatJsonPretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw || "[]"), null, 2);
  } catch {
    return raw;
  }
}

// 格式化审计时间戳为本地紧凑字符串。
function formatAuditTime(iso: string): string {
  try {
    const dt = new Date(iso);
    return dt.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  } catch {
    return iso;
  }
}

// AI 提示词与模型调用审计面板：支持筛选、导出 JSON、清空以及分栏查看完整下发 Prompt 与版本指纹。
export function AiPromptAuditTab({ sources }: AiPromptAuditTabProps) {
  const [records, setRecords] = useState<AiPromptAuditRecord[]>([]);
  const [registryInfo, setRegistryInfo] = useState<PromptRegistryInfoView | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [inspectorTab, setInspectorTab] = useState<InspectorTabKey>("system");
  const [copiedKey, setCopiedKey] = useState("");

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [list, registry] = await Promise.all([
        aiApi.listPromptAudits(sourceFilter || undefined, 200),
        aiApi.getPromptRegistryInfo()
      ]);
      setRecords(list);
      setRegistryInfo(registry);
      setSelectedId((prev) => (list.some((item) => item.id === prev) ? prev : list[0]?.id || ""));
    } finally {
      setLoading(false);
    }
  }, [sourceFilter]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      aiApi.listPromptAudits(sourceFilter || undefined, 200),
      aiApi.getPromptRegistryInfo()
    ]).then(([list, registry]) => {
      if (!active) return;
      setRecords(list);
      setRegistryInfo(registry);
      setSelectedId((prev) => (list.some((item) => item.id === prev) ? prev : list[0]?.id || ""));
    });
    return () => {
      active = false;
    };
  }, [sourceFilter]);

  // 按关键字过滤审计列表。
  const filteredRecords = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return records;
    return records.filter(
      (item) =>
        item.model.toLowerCase().includes(q) ||
        item.sourceName.toLowerCase().includes(q) ||
        item.systemPrompt.toLowerCase().includes(q) ||
        item.messagesJson.toLowerCase().includes(q) ||
        item.responseText.toLowerCase().includes(q)
    );
  }, [keyword, records]);

  const activeRecord = useMemo(
    () => filteredRecords.find((r) => r.id === selectedId) || filteredRecords[0] || null,
    [filteredRecords, selectedId]
  );

  function handleCopy(key: string, text: string) {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(""), 1600);
    });
  }

  function handleExportJson() {
    const blob = new Blob([JSON.stringify(filteredRecords, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `ai-prompt-audit-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function handleClear() {
    await aiApi.clearPromptAudits();
    setRecords([]);
    setSelectedId("");
  }

  const sourceOptions = useMemo(
    () => [
      { value: "", label: "全部数据源" },
      ...sources.map((s) => ({ value: s.id, label: s.name }))
    ],
    [sources]
  );

  return (
    <div className="flex h-full flex-col">
      {/* 顶部工具栏：数据源筛选、关键词搜索、版本指纹展示、导出与清空。 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-base-300/70 px-4 py-2.5 text-[12px]">
        <div className="w-44">
          <Select
            size="sm"
            className="w-full"
            value={sourceFilter}
            options={sourceOptions}
            onChange={setSourceFilter}
            ariaLabel="按数据源筛选提示词审计"
          />
        </div>
        <label className="flex h-7 min-w-[180px] flex-1 items-center gap-1.5 rounded-lg border border-base-300 bg-base-100 px-2">
          <Search size={12} className="shrink-0 text-neutral/50" />
          <input
            type="text"
            className="min-w-0 flex-1 bg-transparent text-[11px] outline-none"
            placeholder="搜索模型、提示词、上下文或响应..."
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </label>
        {registryInfo && (
          <span
            className="rounded-md bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-medium text-primary"
            title="当前集中维护的系统提示词版本指纹"
          >
            Prompt {registryInfo.promptVersion}
          </span>
        )}
        <button
          type="button"
          onClick={() => void loadData()}
          disabled={loading}
          className="btn btn-outline btn-xs gap-1 rounded-lg"
        >
          <RefreshCw size={11} className={loading ? "animate-spin" : ""} />
          <span>刷新</span>
        </button>
        <button
          type="button"
          onClick={handleExportJson}
          disabled={filteredRecords.length === 0}
          className="btn btn-outline btn-xs gap-1 rounded-lg"
        >
          <Download size={11} />
          <span>导出 JSON</span>
        </button>
        <button
          type="button"
          onClick={() => void handleClear()}
          disabled={records.length === 0}
          className="btn btn-ghost btn-xs gap-1 rounded-lg text-error"
        >
          <Trash2 size={11} />
          <span>清空</span>
        </button>
      </div>

      {/* 主体左右分栏：左侧调用轨迹列表 + 右侧分栏 Request Inspector。 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="w-[330px] shrink-0 overflow-y-auto border-r border-base-300/70 p-2">
          {filteredRecords.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-neutral/55">
              暂无 AI 提示词审计记录
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredRecords.map((item) => {
                const selected = item.id === activeRecord?.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    className={`w-full rounded-xl border p-2.5 text-left text-[11px] transition-colors ${
                      selected
                        ? "border-primary/50 bg-primary/8"
                        : "border-base-300/70 bg-base-100 hover:bg-base-200/40"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono font-semibold text-neutral">
                        {item.model || "unknown"}
                      </span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium ${
                          item.status === "success"
                            ? "bg-success/15 text-success"
                            : item.status === "cancelled"
                              ? "bg-warning/15 text-warning-content"
                              : "bg-error/15 text-error"
                        }`}
                      >
                        {item.callKind === "context_compact_summary" ? "摘要" : `T${item.turn}`} · {item.status}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-neutral/60">
                      <span className="truncate">{item.sourceName || "-"}</span>
                      <span className="shrink-0">{formatAuditTime(item.createdAt)}</span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-neutral/55">
                      <span>in:{item.inputTokens}</span>
                      <span>out:{item.outputTokens}</span>
                      <span>{item.latencyMs}ms</span>
                      <span className="ml-auto">{item.promptVersion}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-base-200/20">
          <div className="flex items-center justify-between border-b border-base-300/70 px-3 py-2">
            <div className="flex items-center gap-1 rounded-lg bg-base-200/80 p-0.5 text-[11px]">
              {(
                [
                  { key: "system", label: "System Prompt" },
                  { key: "messages", label: "Messages 上下文" },
                  { key: "tools", label: "Tools" },
                  { key: "response", label: "模型输出" },
                  { key: "registry", label: "内置提示词模板" }
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setInspectorTab(tab.key)}
                  className={`rounded-md px-2 py-1 transition-colors ${
                    inspectorTab === tab.key
                      ? "bg-base-100 font-semibold text-primary shadow-2xs"
                      : "text-neutral/70 hover:text-neutral"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeRecord && inspectorTab !== "registry" && (
              <button
                type="button"
                onClick={() => {
                  const text =
                    inspectorTab === "system"
                      ? activeRecord.systemPrompt
                      : inspectorTab === "messages"
                        ? formatJsonPretty(activeRecord.messagesJson)
                        : inspectorTab === "tools"
                          ? formatJsonPretty(activeRecord.toolsJson)
                          : activeRecord.responseText || activeRecord.errorMessage;
                  handleCopy(inspectorTab, text);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-base-300 bg-base-100 px-2 py-1 text-[11px] hover:bg-base-200"
              >
                {copiedKey === inspectorTab ? <Check size={11} className="text-success" /> : <Copy size={11} />}
                <span>{copiedKey === inspectorTab ? "已复制" : "复制内容"}</span>
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3 text-[11px]">
            {inspectorTab === "registry" ? (
              <div className="space-y-3">
                {registryInfo?.templates.map((tpl) => (
                  <div key={tpl.key} className="rounded-xl border border-base-300 bg-base-100 p-3">
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="flex items-center gap-1.5 font-semibold text-neutral">
                        <FileCode2 size={13} className="text-primary" />
                        <span>{tpl.name}</span>
                      </span>
                      <span className="font-mono text-[10px] text-neutral/55">{tpl.key}</span>
                    </div>
                    <p className="mb-2 text-[11px] text-neutral/65">{tpl.description}</p>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-base-200/55 p-2.5 font-mono text-[11px] leading-relaxed">
                      {tpl.content}
                    </pre>
                  </div>
                ))}
              </div>
            ) : !activeRecord ? (
              <div className="py-12 text-center text-neutral/55">请在左侧选择一条调用记录查看详情</div>
            ) : (
              <pre className="whitespace-pre-wrap break-words rounded-xl border border-base-300 bg-base-100 p-3 font-mono text-[11px] leading-relaxed">
                {inspectorTab === "system" && activeRecord.systemPrompt}
                {inspectorTab === "messages" && formatJsonPretty(activeRecord.messagesJson)}
                {inspectorTab === "tools" && formatJsonPretty(activeRecord.toolsJson)}
                {inspectorTab === "response" &&
                  [
                    activeRecord.errorMessage ? `[错误]\n${activeRecord.errorMessage}` : "",
                    activeRecord.reasoningText ? `[思考过程]\n${activeRecord.reasoningText}` : "",
                    activeRecord.toolCallsJson && activeRecord.toolCallsJson !== "[]"
                      ? `[工具调用]\n${formatJsonPretty(activeRecord.toolCallsJson)}`
                      : "",
                    activeRecord.responseText ? `[正文回复]\n${activeRecord.responseText}` : ""
                  ]
                    .filter(Boolean)
                    .join("\n\n")}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
