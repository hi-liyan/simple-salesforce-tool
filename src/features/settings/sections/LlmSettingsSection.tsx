import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CheckCircle2, ChevronDown, Plus, RefreshCw, Save, Search, Sparkles, Star, Trash2, Wifi } from "lucide-react";
import { aiApi } from "../../../api/ai";
import { Select } from "../../../components/Select";
import { useAiStore } from "../../../store/useAiStore";
import type { AiConfigView } from "../../../types/ai";

// 常规上下文窗口大小预置选项（单位：K tokens）。
const CONTEXT_WINDOW_PRESETS_K = [16, 32, 64, 128, 200, 1024];

const PROVIDER_PRESETS: Array<{ value: string; label: string; defaultUrl: string; defaultModel: string; apiStyle: string }> = [
  { value: "openai", label: "OpenAI", defaultUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini", apiStyle: "completions" },
  { value: "deepseek", label: "DeepSeek", defaultUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", apiStyle: "completions" },
  { value: "qwen", label: "通义千问 (Qwen)", defaultUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-plus", apiStyle: "completions" },
  { value: "claude", label: "Anthropic Claude", defaultUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-20250514", apiStyle: "anthropic_messages" },
  { value: "ollama", label: "Ollama (本地)", defaultUrl: "http://127.0.0.1:11434/v1", defaultModel: "qwen2.5-coder:7b", apiStyle: "completions" },
  { value: "custom", label: "自定义 OpenAI 兼容", defaultUrl: "https://api.openai.com/v1", defaultModel: "gpt-4.1-mini", apiStyle: "completions" }
];

// AI / LLM 多模型配置管理分区（支持新增、切换默认、AEAD 加密密钥、测试连通性）。
export function LlmSettingsSection() {
  const [configs, setConfigs] = useState<AiConfigView[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("默认模型配置");
  const [provider, setProvider] = useState("openai");
  const [apiStyle, setApiStyle] = useState("completions");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [model, setModel] = useState("gpt-4o-mini");
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [contextWindowK, setContextWindowK] = useState(64);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const modelComboRef = useRef<HTMLDivElement | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [timeoutMs, setTimeoutMs] = useState(60000);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState("");
  const [notice, setNotice] = useState("");

  async function refreshList(selectId?: string) {
    const list = await aiApi.listConfigs().catch(() => []);
    setConfigs(list);
    void useAiStore.getState().loadConfigs();
    const target = (selectId ? list.find((c) => c.id === selectId) : null) || list.find((c) => c.isDefault) || list[0];
    if (target) {
      loadIntoForm(target);
    }
  }

  function loadIntoForm(cfg: AiConfigView) {
    setEditingId(cfg.id);
    setName(cfg.name);
    setProvider(cfg.provider);
    setApiStyle(cfg.apiStyle || "completions");
    setBaseUrl(cfg.baseUrl);
    setModel(cfg.model);
    setAvailableModels(cfg.availableModels || []);
    setContextWindowK(cfg.contextWindowK || 64);
    setTimeoutMs(cfg.timeoutMs || 60000);
    setApiKeyInput("");
    setModelDropdownOpen(false);
  }

  function startCreateNew() {
    setEditingId(null);
    setName("新模型配置");
    setProvider("openai");
    setApiStyle("completions");
    setBaseUrl("https://api.openai.com/v1");
    setModel("gpt-4o-mini");
    setAvailableModels([]);
    setContextWindowK(64);
    setTimeoutMs(60000);
    setApiKeyInput("");
    setModelDropdownOpen(false);
    setNotice("");
  }

  useEffect(() => {
    let active = true;
    void aiApi
      .listConfigs()
      .catch(() => [])
      .then((list) => {
        if (!active) return;
        setConfigs(list);
        void useAiStore.getState().loadConfigs();
        const target = list.find((c) => c.isDefault) || list[0];
        if (target) {
          setEditingId(target.id);
          setName(target.name);
          setProvider(target.provider);
          setApiStyle(target.apiStyle || "completions");
          setBaseUrl(target.baseUrl);
          setModel(target.model);
          setAvailableModels(target.availableModels || []);
          setContextWindowK(target.contextWindowK || 64);
          setTimeoutMs(target.timeoutMs || 60000);
          setApiKeyInput("");
          setModelDropdownOpen(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  // 点击外部时关闭模型下拉选择框。
  useEffect(() => {
    if (!modelDropdownOpen) return;
    function handleOutside(event: MouseEvent) {
      if (!modelComboRef.current?.contains(event.target as Node)) {
        setModelDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [modelDropdownOpen]);

  // 过滤可用模型列表供下拉点选。
  const filteredAvailableModels = useMemo(() => {
    const baseList = Array.from(new Set([model, ...availableModels].filter((m) => m.trim().length > 0)));
    const q = modelFilter.trim().toLowerCase();
    if (!q) return baseList;
    return baseList.filter((m) => m.toLowerCase().includes(q));
  }, [availableModels, model, modelFilter]);

  // 拉取远端模型列表并自动维护持久化。
  async function handleFetchModels() {
    setFetchingModels(true);
    setNotice("");
    try {
      const models = await aiApi.fetchModelsPreview({
        configId: editingId,
        baseUrl: baseUrl.trim(),
        apiStyle,
        apiKey: apiKeyInput.trim() || null
      });
      setAvailableModels(models);
      if (models.length > 0) {
        if (!models.includes(model)) {
          setModel(models[0]);
        }
        setModelDropdownOpen(true);
        setNotice(`已获取并更新 ${models.length} 个可用模型。`);
      } else {
        setNotice("接口未返回可用模型，请手动输入模型名称。");
      }
      if (editingId) {
        void useAiStore.getState().loadConfigs();
      }
    } catch (err) {
      setNotice(`获取模型列表失败：${String(err)}`);
    } finally {
      setFetchingModels(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setNotice("");
    try {
      const saved = await aiApi.saveConfig({
        id: editingId,
        name: name.trim(),
        provider,
        apiStyle,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        availableModels: availableModels.length > 0 ? availableModels : undefined,
        contextWindowK: Math.max(8, Math.min(2048, Number(contextWindowK) || 64)),
        apiKey: apiKeyInput.trim() ? apiKeyInput.trim() : null,
        timeoutMs: Number(timeoutMs) || 60000
      });
      setApiKeyInput("");
      setNotice("AI 模型配置已加密保存。");
      await refreshList(saved.id);
    } catch (err) {
      setNotice(`保存失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(configId: string) {
    setTestingId(configId);
    setNotice("");
    try {
      const res = await aiApi.testConfigConnection(configId);
      setNotice(`${res.message}（耗时 ${res.latencyMs}ms）`);
    } catch (err) {
      setNotice(`连通性测试失败：${String(err)}`);
    } finally {
      setTestingId("");
    }
  }

  const editingConfig = editingId ? configs.find((c) => c.id === editingId) || null : null;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-neutral">
            <Sparkles size={16} className="text-primary" />
            <span>AI 与多模型配置</span>
          </h3>
          <p className="mt-0.5 text-[12px] text-neutral/65">
            支持管理多个 OpenAI 兼容 / Claude / DeepSeek / 本地 Ollama 模型，密钥采用系统 AEAD 加密存储。
          </p>
        </div>
        <button type="button" onClick={startCreateNew} className="btn btn-outline btn-xs gap-1 rounded-lg">
          <Plus size={12} />
          <span>新增配置</span>
        </button>
      </div>

      {/* 已保存配置列表。 */}
      {configs.length > 0 && (
        <div className="space-y-1.5">
          {configs.map((cfg) => (
            <div
              key={cfg.id}
              onClick={() => loadIntoForm(cfg)}
              className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px] transition-colors ${
                editingId === cfg.id
                  ? "border-primary/50 bg-primary/8"
                  : "border-base-300/80 bg-base-200/20 hover:bg-base-200/40"
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-semibold">{cfg.name}</span>
                  {cfg.isDefault && (
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      默认
                    </span>
                  )}
                  <span className="rounded bg-base-300/60 px-1.5 py-0.5 text-[10px] text-neutral/70">
                    {cfg.model}
                  </span>
                </div>
                <p className="mt-0.5 truncate font-mono text-[10px] text-neutral/55">{cfg.baseUrl}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                {!cfg.isDefault && (
                  <button
                    type="button"
                    title="设为默认"
                    onClick={async () => {
                      await aiApi.setDefaultConfig(cfg.id);
                      await refreshList(cfg.id);
                    }}
                    className="btn btn-ghost btn-xs px-1.5 text-neutral/70"
                  >
                    <Star size={12} />
                  </button>
                )}
                <button
                  type="button"
                  title="测试连接"
                  disabled={testingId === cfg.id}
                  onClick={() => void handleTest(cfg.id)}
                  className="btn btn-ghost btn-xs px-1.5 text-primary"
                >
                  <Wifi size={12} />
                </button>
                <button
                  type="button"
                  title="删除配置"
                  onClick={async () => {
                    await aiApi.deleteConfig(cfg.id);
                    await refreshList();
                  }}
                  className="btn btn-ghost btn-xs px-1.5 text-error"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 编辑/新建表单。 */}
      <div className="space-y-3 rounded-xl border border-base-300/80 bg-base-200/20 p-3.5">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-neutral">配置名称</label>
            <input
              type="text"
              className="input input-bordered input-sm w-full rounded-lg text-[12px]"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-neutral">提供商预设</label>
            <Select
              size="md"
              className="w-full"
              value={provider}
              options={PROVIDER_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
              onChange={(next) => {
                setProvider(next);
                const preset = PROVIDER_PRESETS.find((p) => p.value === next);
                if (preset) {
                  setApiStyle(preset.apiStyle);
                  if (!editingId) {
                    setBaseUrl(preset.defaultUrl);
                    setModel(preset.defaultModel);
                  }
                }
              }}
              ariaLabel="提供商预设"
            />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[12px] font-medium text-neutral">Base URL</label>
          <input
            type="text"
            className="input input-bordered input-sm w-full rounded-lg text-[12px]"
            placeholder="例如：https://api.openai.com/v1"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div ref={modelComboRef} className="relative col-span-2">
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="text-[12px] font-medium text-neutral">模型名称 (Model)</label>
              <button
                type="button"
                disabled={fetchingModels || !baseUrl.trim()}
                onClick={() => void handleFetchModels()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
                title="从远端接口获取可用模型列表并保存"
              >
                <RefreshCw size={11} className={fetchingModels ? "animate-spin" : ""} />
                <span>
                  {fetchingModels
                    ? "获取中..."
                    : availableModels.length > 0
                      ? `刷新模型 (${availableModels.length})`
                      : "获取模型"}
                </span>
              </button>
            </div>
            <div className="relative flex items-center">
              <input
                type="text"
                className="input input-bordered input-sm w-full rounded-lg pr-8 text-[12px]"
                placeholder="例如：gpt-4o-mini / deepseek-chat"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
              {availableModels.length > 0 && (
                <button
                  type="button"
                  title="从已获取模型中选择"
                  onClick={() => {
                    setModelFilter("");
                    setModelDropdownOpen((v) => !v);
                  }}
                  className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded text-neutral/60 hover:bg-base-200 hover:text-neutral"
                >
                  <ChevronDown size={13} />
                </button>
              )}
            </div>

            {modelDropdownOpen && filteredAvailableModels.length > 0 && (
              <div className="absolute left-0 top-full z-30 mt-1 w-full rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl">
                <div className="relative mb-1.5">
                  <Search
                    size={12}
                    className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-neutral/45"
                  />
                  <input
                    type="text"
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                    placeholder="搜索已获取的模型..."
                    className="w-full rounded-lg border border-base-300 bg-base-200/35 py-1 pl-6 pr-2 text-[11px] outline-none focus:border-primary/60"
                  />
                </div>
                <div className="max-h-44 space-y-0.5 overflow-y-auto">
                  {filteredAvailableModels.map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => {
                        setModel(item);
                        setModelDropdownOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left font-mono text-[11px] ${
                        item === model ? "bg-primary/10 font-semibold text-primary" : "hover:bg-base-200/70"
                      }`}
                    >
                      <span className="truncate">{item}</span>
                      {item === model && <Check size={12} className="shrink-0" />}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-neutral">超时 (ms)</label>
            <input
              type="number"
              min={3000}
              max={300000}
              className="input input-bordered input-sm w-full rounded-lg text-[12px]"
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value) || 60000)}
            />
          </div>
        </div>

        {/* 会话上下文窗口大小配置（以 K tokens 为单位 + 常规预置选项）。 */}
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <label className="text-[12px] font-medium text-neutral">上下文窗口大小 (K)</label>
            <span className="text-[10px] text-neutral/55">达到阈值时自动两级摘要压缩</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {CONTEXT_WINDOW_PRESETS_K.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setContextWindowK(preset)}
                className={`rounded-lg border px-2 py-1 font-mono text-[11px] transition-colors ${
                  contextWindowK === preset
                    ? "border-primary/60 bg-primary/12 font-semibold text-primary"
                    : "border-base-300 bg-base-100 text-neutral/75 hover:bg-base-200/60"
                }`}
              >
                {preset}K
              </button>
            ))}
            <div className="ml-auto flex items-center gap-1">
              <input
                type="number"
                min={8}
                max={2048}
                className="input input-bordered input-xs w-20 rounded-lg text-right font-mono text-[11px]"
                value={contextWindowK}
                onChange={(e) => setContextWindowK(Math.max(8, Math.min(2048, Number(e.target.value) || 64)))}
              />
              <span className="text-[11px] text-neutral/60">K</span>
            </div>
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-[12px] font-medium text-neutral">API Key（编辑时留空表示保留当前密钥）</label>
            <span className="text-[11px] text-neutral/60">
              当前状态：{editingConfig?.apiKeyConfigured ? `已配置 (${editingConfig.apiKeyMasked})` : "未配置"}
            </span>
          </div>
          <input
            type="password"
            className="input input-bordered input-sm w-full rounded-lg text-[12px]"
            placeholder="输入 API Key"
            value={apiKeyInput}
            onChange={(event) => setApiKeyInput(event.target.value)}
          />
        </div>
      </div>

      {notice && (
        <p className="flex items-center gap-1.5 text-[12px] text-primary">
          <CheckCircle2 size={13} />
          <span>{notice}</span>
        </p>
      )}

      <div className="flex justify-end gap-2">
        {editingId && (
          <button
            type="button"
            className="btn btn-outline btn-sm gap-1.5 rounded-lg"
            disabled={testingId === editingId}
            onClick={() => void handleTest(editingId)}
          >
            <Wifi size={13} />
            <span>{testingId === editingId ? "测试中..." : "测试连接"}</span>
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary btn-sm gap-1.5 rounded-lg"
          onClick={() => void handleSave()}
          disabled={saving}
        >
          <Save size={13} />
          <span>{saving ? "保存中..." : editingId ? "更新配置" : "保存新配置"}</span>
        </button>
      </div>
    </div>
  );
}
