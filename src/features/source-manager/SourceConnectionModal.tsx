import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  Globe,
  Link2,
  Loader2,
  Lock,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  X
} from "lucide-react";
import { api } from "../../api";
import { getDataSourceDriver, listDataSourceDrivers } from "../../drivers/registry";
import type { ConnectionCommonMeta, DataSourceDriver, DriverConnectionField } from "../../drivers/types";
import type { SalesforceSource } from "../../types";
import { getSourceColor, SOURCE_COLOR_PRESETS } from "../main/QueryPanel/logic/sourceColor";

export type SourceConnectionModalMode = "create" | "edit" | "duplicate";

// 弹窗内部配置分区标签。
type ModalSectionTab = "connection" | "security" | "advanced";

type SourceConnectionModalProps = {
  // 是否打开弹窗。
  open: boolean;
  // 模式：新建、编辑、复制。
  mode: SourceConnectionModalMode;
  // 编辑或复制时的目标数据源。
  source?: SalesforceSource | null;
  // 关闭弹窗回调。
  onClose: () => void;
  // 保存成功回调（返回创建或更新后的数据源 ID）。
  onSaved: (sourceId?: string) => Promise<void> | void;
  // 触发 OAuth 浏览器授权窗口回调。
  onOpenOAuthWindow?: () => void;
};

// 初始化驱动字段默认值。
function buildDefaultValues(driver: DataSourceDriver): Record<string, string> {
  const result: Record<string, string> = {};
  driver.connectionSchema.fields.forEach((field) => {
    result[field.key] = field.defaultValue ?? "";
  });
  return result;
}

// 统一新建/编辑/复制数据源弹窗：参考 DataGrip / TablePlus 布局，由 DataSourceDriver.connectionSchema 驱动。
export function SourceConnectionModal({
  open,
  mode,
  source,
  onClose,
  onSaved,
  onOpenOAuthWindow
}: SourceConnectionModalProps) {
  const drivers = useMemo(() => listDataSourceDrivers(), []);

  // 当前选中的驱动类型。
  const [selectedKind, setSelectedKind] = useState<string>(drivers[0]?.kind || "salesforce");
  // 当前激活的配置分区标签。
  const [activeTab, setActiveTab] = useState<ModalSectionTab>("connection");
  // 通用连接元信息。
  const [commonMeta, setCommonMeta] = useState<ConnectionCommonMeta>({
    name: "",
    color: "",
    environment: "default",
    readOnly: false
  });
  // 驱动专属字段值。
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  // 密码字段明文切换映射。
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  // 编辑态密钥加载中。
  const [hydrating, setHydrating] = useState(false);
  // 提交保存中。
  const [submitting, setSubmitting] = useState(false);
  // 连接测试中。
  const [testing, setTesting] = useState(false);
  // 测试或保存反馈消息。
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const activeDriver = useMemo(() => getDataSourceDriver(selectedKind), [selectedKind]);
  const isCliManaged = useMemo(
    () => mode === "edit" && Boolean(source && activeDriver.connectionSchema.isCliManagedSource?.(source)),
    [mode, source, activeDriver]
  );

  // 通过驱动 schema 实时生成连接地址预览（零硬编码分支）。
  const endpointPreview = useMemo(() => {
    try {
      return activeDriver.connectionSchema.buildPayload(fieldValues, commonMeta).instanceUrl || "";
    } catch {
      return "";
    }
  }, [activeDriver, fieldValues, commonMeta]);

  // 打开弹窗时初始化表单或回填现有数据源与密钥。
  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    setRevealedKeys({});
    setActiveTab("connection");

    if (mode === "create" || !source) {
      const initialDriver = drivers[0] || activeDriver;
      setSelectedKind(initialDriver.kind);
      setCommonMeta({ name: "", color: "", environment: "default", readOnly: false });
      setFieldValues(buildDefaultValues(initialDriver));
      return;
    }

    const driver = getDataSourceDriver(source.sourceType);
    setSelectedKind(driver.kind);
    const cfg = (source.configJson || {}) as Record<string, unknown>;
    const envRaw = String(cfg.environment || "default").toLowerCase();
    const environment: ConnectionCommonMeta["environment"] =
      envRaw === "prod" || envRaw === "staging" ? envRaw : "default";
    setCommonMeta({
      name: mode === "duplicate" ? `${source.name} (副本)` : source.name,
      color: getSourceColor(source),
      environment,
      readOnly: Boolean(cfg.readOnly)
    });
    setFieldValues(driver.connectionSchema.extractFormValues(source, null));

    let active = true;
    setHydrating(true);
    void api
      .getSourceSecretView(source.id)
      .then((secretView) => {
        if (!active) return;
        setFieldValues(driver.connectionSchema.extractFormValues(source, secretView));
      })
      .catch(() => {})
      .finally(() => {
        if (active) setHydrating(false);
      });

    return () => {
      active = false;
    };
  }, [open, mode, source, drivers]);

  // 切换驱动类型（仅新建模式可用）。
  function handleSelectDriver(kind: string) {
    if (mode !== "create") return;
    const nextDriver = getDataSourceDriver(kind);
    setSelectedKind(nextDriver.kind);
    setFieldValues(buildDefaultValues(nextDriver));
    setFeedback(null);
    setActiveTab("connection");
  }

  // 测试当前配置连通性。
  async function handleTestConnection() {
    setFeedback(null);
    setTesting(true);
    const startedAt = performance.now();
    try {
      const payload = activeDriver.connectionSchema.buildPayload(fieldValues, commonMeta);
      await api.testSourceConnection(payload);
      const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
      setFeedback({ tone: "success", text: `连接成功（${elapsed} ms）` });
    } catch (err) {
      setFeedback({ tone: "error", text: `连接失败：${String(err)}` });
    } finally {
      setTesting(false);
    }
  }

  // 保存数据源（新建、更新或复制）。
  async function handleSave() {
    if (!commonMeta.name.trim()) {
      setActiveTab("connection");
      setFeedback({ tone: "error", text: "请输入连接名称" });
      return;
    }
    setFeedback(null);
    setSubmitting(true);
    try {
      const payload = activeDriver.connectionSchema.buildPayload(fieldValues, commonMeta);
      const saved =
        mode === "edit" && source
          ? await api.updateSource(source.id, payload)
          : await api.createSource(payload);
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setFeedback({ tone: "error", text: `保存失败：${String(err)}` });
    } finally {
      setSubmitting(false);
    }
  }

  // 渲染单个驱动声明字段（完整支持 text / number / password / select / radio）。
  function renderDriverField(field: DriverConnectionField) {
    const value = fieldValues[field.key] ?? field.defaultValue ?? "";
    const isPassword = field.type === "password";
    const revealed = Boolean(revealedKeys[field.key]);
    const disabled = (isCliManaged && field.key !== "apiVersion") || hydrating;
    const spanClass = field.colSpan === 2 ? "col-span-2" : "col-span-1";

    return (
      <div key={field.key} className={spanClass}>
        <label className="mb-1.5 flex items-center gap-1 text-[11.5px] font-medium text-neutral/85">
          <span>{field.label}</span>
          {field.required && <span className="text-error">*</span>}
        </label>

        {field.type === "radio" && field.options && field.options.length > 0 ? (
          <div
            role="radiogroup"
            aria-label={field.label}
            className={`grid gap-2 ${
              field.options.length >= 3 ? "grid-cols-3" : field.options.length === 2 ? "grid-cols-2" : "grid-cols-1"
            }`}
          >
            {field.options.map((opt) => {
              const checked = value === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={disabled}
                  onClick={() => setFieldValues((prev) => ({ ...prev, [field.key]: opt.value }))}
                  className={`flex flex-col items-start rounded-xl border px-3 py-2.5 text-left transition-all ${
                    checked
                      ? "border-primary bg-primary/8 ring-1 ring-primary/25 shadow-2xs"
                      : "border-base-300 bg-base-100 hover:border-primary/40 hover:bg-base-200/40"
                  } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className={`text-[12px] font-semibold ${checked ? "text-primary" : "text-neutral"}`}>
                      {opt.label}
                    </span>
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                        checked ? "border-primary bg-primary" : "border-base-300 bg-base-100"
                      }`}
                    >
                      {checked && <span className="h-1.5 w-1.5 rounded-full bg-primary-content" />}
                    </span>
                  </div>
                  {opt.description && (
                    <span className="mt-1 text-[10.5px] leading-snug text-neutral/60">{opt.description}</span>
                  )}
                </button>
              );
            })}
          </div>
        ) : field.type === "select" && field.options ? (
          <select
            className="select select-bordered select-sm w-full rounded-lg text-[12px]"
            value={value}
            disabled={disabled}
            onChange={(event) => setFieldValues((prev) => ({ ...prev, [field.key]: event.target.value }))}
          >
            {field.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ) : (
          <div className="relative">
            <input
              type={isPassword && !revealed ? "password" : field.type === "number" ? "number" : "text"}
              className={`input input-bordered input-sm w-full rounded-lg text-[12px] ${isPassword ? "pr-8" : ""}`}
              placeholder={field.placeholder}
              value={value}
              disabled={disabled}
              onChange={(event) => setFieldValues((prev) => ({ ...prev, [field.key]: event.target.value }))}
            />
            {isPassword && (
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setRevealedKeys((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral/50 hover:text-neutral"
                title={revealed ? "隐藏" : "显示"}
              >
                {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            )}
          </div>
        )}

        {field.helpText && <p className="mt-1 text-[10.5px] leading-relaxed text-neutral/60">{field.helpText}</p>}
      </div>
    );
  }

  if (!open) return null;

  const authFields = activeDriver.connectionSchema.fields.filter((f) => f.group === "auth");
  const securityFields = activeDriver.connectionSchema.fields.filter((f) => f.group === "security");
  const advancedFields = activeDriver.connectionSchema.fields.filter((f) => f.group === "advanced");
  const modalTitle =
    mode === "edit"
      ? `编辑连接 · ${source?.name || ""}`
      : mode === "duplicate"
        ? "复制连接"
        : "新建数据源连接";

  const envBadgeClass =
    commonMeta.environment === "prod"
      ? "border-error/40 bg-error/10 text-error"
      : commonMeta.environment === "staging"
        ? "border-warning/40 bg-warning/10 text-warning"
        : "border-base-300 bg-base-200/70 text-neutral/70";
  const envLabel =
    commonMeta.environment === "prod"
      ? "PROD"
      : commonMeta.environment === "staging"
        ? "STAGING"
        : "DEV";

  const navTabs: { id: ModalSectionTab; label: string; icon: typeof Link2; badge?: string }[] = [
    { id: "connection", label: "连接配置", icon: Link2 },
    {
      id: "security",
      label: "安全与事务",
      icon: ShieldCheck,
      badge: commonMeta.readOnly ? "只读" : undefined
    },
    ...(advancedFields.length > 0 ? [{ id: "advanced" as const, label: "高级选项", icon: SlidersHorizontal }] : [])
  ];

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/35 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="relative flex h-[600px] max-h-[90vh] w-[840px] max-w-[94vw] overflow-hidden rounded-2xl border border-base-300 bg-base-100 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* 左侧颜色标识条（参考 TablePlus 视觉标记）。 */}
        <div
          className="w-1.5 shrink-0 transition-colors"
          style={{ backgroundColor: commonMeta.color || "transparent" }}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          {/* 弹窗标题栏：显示标题与当前环境/安全状态徽章。 */}
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-base-300/80 bg-base-100 px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Database size={15} />
              </div>
              <h2 className="truncate text-[14px] font-semibold text-neutral">{modalTitle}</h2>
              <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${activeDriver.badgeClassName}`}>
                {activeDriver.displayName}
              </span>
              <span className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${envBadgeClass}`}>
                {envLabel}
              </span>
              {commonMeta.readOnly && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
                  <Lock size={10} />
                  只读
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral/65 hover:bg-base-200 hover:text-neutral"
              title="关闭"
            >
              <X size={15} />
            </button>
          </div>

          {/* 主体区域：新建模式显示左侧驱动选择栏 + 右侧配置工作区。 */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {mode === "create" && (
              <aside className="w-[216px] shrink-0 overflow-y-auto border-r border-base-300/80 bg-base-200/35 p-3">
                <div className="mb-2 px-1 text-[10.5px] font-semibold uppercase tracking-wide text-neutral/55">
                  数据源类型
                </div>
                <div className="space-y-1.5">
                  {drivers.map((driver) => {
                    const active = driver.kind === activeDriver.kind;
                    return (
                      <button
                        key={driver.kind}
                        type="button"
                        onClick={() => handleSelectDriver(driver.kind)}
                        className={`flex w-full flex-col items-start rounded-xl border p-2.5 text-left transition-all ${
                          active
                            ? "border-primary/50 bg-base-100 shadow-xs ring-1 ring-primary/15"
                            : "border-transparent bg-base-100/55 hover:border-base-300 hover:bg-base-100"
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-[12.5px] font-semibold text-neutral">{driver.displayName}</span>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${driver.badgeClassName}`}>
                            {driver.badgeLabel}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[10.5px] leading-relaxed text-neutral/60">
                          {driver.connectionSchema.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </aside>
            )}

            {/* 右侧配置工作区：顶部标识条 + 分区 Tabs + 表单内容区。 */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-base-200/15">
              {/* 顶部名称、环境与实时 URI 预览。 */}
              <div className="shrink-0 border-b border-base-300/70 bg-base-100 px-5 pb-3 pt-3.5">
                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="mb-1 block text-[11px] font-medium text-neutral/75">
                      连接名称 <span className="text-error">*</span>
                    </label>
                    <input
                      autoFocus
                      type="text"
                      className="input input-bordered input-sm w-full rounded-lg text-[12.5px]"
                      placeholder="例如：生产库 / UAT Sandbox"
                      value={commonMeta.name}
                      onChange={(event) => setCommonMeta((prev) => ({ ...prev, name: event.target.value }))}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-neutral/75">环境标识</label>
                    <select
                      className="select select-bordered select-sm w-full rounded-lg text-[12px]"
                      value={commonMeta.environment}
                      onChange={(event) =>
                        setCommonMeta((prev) => ({
                          ...prev,
                          environment: event.target.value as ConnectionCommonMeta["environment"]
                        }))
                      }
                    >
                      <option value="default">开发 / 默认 (default)</option>
                      <option value="staging">预发 / 测试 (staging)</option>
                      <option value="prod">生产环境 (prod)</option>
                    </select>
                  </div>
                </div>

                {/* 实时连接地址预览条。 */}
                <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-base-300/60 bg-base-200/40 px-2.5 py-1.5 text-[11px] text-neutral/65">
                  <span className="shrink-0 font-medium text-neutral/50">URI</span>
                  <span className="truncate font-mono text-neutral/80">{endpointPreview || "待填写连接参数"}</span>
                </div>

                {/* 分区导航 Tabs（参考 DataGrip）。 */}
                <div className="mt-3 flex items-center gap-1">
                  {navTabs.map((tab) => {
                    const Icon = tab.icon;
                    const active = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveTab(tab.id)}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                          active
                            ? "bg-primary/10 text-primary"
                            : "text-neutral/65 hover:bg-base-200/70 hover:text-neutral"
                        }`}
                      >
                        <Icon size={13} />
                        <span>{tab.label}</span>
                        {tab.badge && (
                          <span className="rounded bg-warning/20 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-warning">
                            {tab.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Tab 内容区。 */}
              <div className="min-h-0 flex-1 overflow-y-auto p-5">
                {activeTab === "connection" && (
                  <div className="space-y-3">
                    {isCliManaged && (
                      <div className="rounded-xl border border-info/35 bg-info/10 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-neutral/85">
                        当前数据源由 Salesforce CLI 自动同步托管，连接凭证不支持手动修改；您仍可调整名称、环境标识、只读保护锁、标签颜色与 API Version。
                      </div>
                    )}

                    {activeDriver.connectionSchema.supportsOAuthLogin && onOpenOAuthWindow && !isCliManaged && (
                      <div className="flex items-center justify-between rounded-xl border border-primary/30 bg-primary/5 px-3.5 py-2.5">
                        <div className="flex items-center gap-2 text-[12px]">
                          <Globe size={14} className="text-primary" />
                          <span className="text-neutral/85">推荐使用浏览器 OAuth 授权自动同步 Org 凭证</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenOAuthWindow();
                          }}
                          className="btn btn-primary btn-xs rounded-lg"
                        >
                          OAuth 登录
                        </button>
                      </div>
                    )}

                    <div className="rounded-xl border border-base-300/80 bg-base-100 p-4 shadow-2xs">
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-[12px] font-semibold text-neutral">连接与认证参数</span>
                        {hydrating && (
                          <span className="inline-flex items-center gap-1 text-[11px] text-neutral/55">
                            <Loader2 size={12} className="animate-spin" />
                            正在读取加密凭证...
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3">{authFields.map(renderDriverField)}</div>
                    </div>
                  </div>
                )}

                {activeTab === "security" && (
                  <div className="space-y-3.5">
                    {/* 只读保护模式开关卡片。 */}
                    <label
                      className={`flex cursor-pointer items-center justify-between rounded-xl border p-4 transition-colors ${
                        commonMeta.readOnly
                          ? "border-warning/60 bg-warning/8"
                          : "border-base-300/80 bg-base-100 hover:border-warning/40"
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <div
                          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                            commonMeta.readOnly ? "bg-warning/20 text-warning" : "bg-base-200 text-neutral/55"
                          }`}
                        >
                          <Lock size={15} />
                        </div>
                        <div>
                          <div className="flex items-center gap-2 text-[12.5px] font-semibold text-neutral">
                            <span>只读保护模式 (Read-Only)</span>
                            {commonMeta.readOnly && (
                              <span className="rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
                                已启用
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] leading-relaxed text-neutral/65">
                            开启后后端安全网关将硬拦截一切新增、更新、删除、DDL、写 CTE、多语句绕过与导出文件操作，并自动记录审计日志。
                          </div>
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        className="toggle toggle-warning toggle-sm shrink-0"
                        checked={commonMeta.readOnly}
                        onChange={(event) => setCommonMeta((prev) => ({ ...prev, readOnly: event.target.checked }))}
                      />
                    </label>

                    {/* 生产环境提示。 */}
                    {commonMeta.environment === "prod" && (
                      <div className="flex items-start gap-2.5 rounded-xl border border-error/30 bg-error/8 px-3.5 py-2.5 text-[11.5px] text-error">
                        <ShieldAlert size={14} className="mt-0.5 shrink-0" />
                        <span>当前连接已标记为生产环境（prod），所有未开启只读锁的写操作与 DDL 均需二次确认。</span>
                      </div>
                    )}

                    {/* 驱动声明的安全与事务字段（如 MySQL 全局事务模式 Radio）。 */}
                    {securityFields.length > 0 && (
                      <div className="rounded-xl border border-base-300/80 bg-base-100 p-4 shadow-2xs">
                        <div className="grid grid-cols-2 gap-3">{securityFields.map(renderDriverField)}</div>
                      </div>
                    )}

                    {/* 来源标签颜色。 */}
                    <div className="rounded-xl border border-base-300/80 bg-base-100 p-4 shadow-2xs">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-[12px] font-semibold text-neutral">标签颜色标识</div>
                          <div className="mt-0.5 text-[11px] text-neutral/60">
                            用于左侧连接栏、弹窗色条与查询 Tab 顶部快速区分环境。
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setCommonMeta((prev) => ({ ...prev, color: "" }))}
                            className={`rounded-md border px-2 py-0.5 text-[10.5px] ${
                              !commonMeta.color ? "border-primary bg-primary/10 text-primary" : "border-base-300 text-neutral/65"
                            }`}
                          >
                            无
                          </button>
                          {SOURCE_COLOR_PRESETS.map((preset) => {
                            const active = commonMeta.color.toUpperCase() === preset.color.toUpperCase();
                            return (
                              <button
                                key={preset.color}
                                type="button"
                                title={preset.label}
                                onClick={() => setCommonMeta((prev) => ({ ...prev, color: preset.color }))}
                                className={`h-5 w-5 rounded-full border-2 transition-transform ${
                                  active ? "scale-110 border-neutral" : "border-transparent hover:scale-105"
                                }`}
                                style={{ backgroundColor: preset.color }}
                              />
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {activeTab === "advanced" && advancedFields.length > 0 && (
                  <div className="rounded-xl border border-base-300/80 bg-base-100 p-4 shadow-2xs">
                    <div className="mb-3 text-[12px] font-semibold text-neutral">高级连接参数</div>
                    <div className="grid grid-cols-2 gap-3">{advancedFields.map(renderDriverField)}</div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 底部操作栏：左侧测试连接 + 内联状态反馈，右侧取消/保存。 */}
          <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-t border-base-300/80 bg-base-100 px-4">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <button
                type="button"
                className="btn btn-outline btn-sm shrink-0 rounded-lg"
                onClick={() => void handleTestConnection()}
                disabled={testing || submitting || hydrating}
              >
                {testing && <Loader2 size={13} className="animate-spin" />}
                {testing ? "测试中..." : "测试连接"}
              </button>

              {feedback && (
                <div
                  className={`flex min-w-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] ${
                    feedback.tone === "success"
                      ? "border-success/35 bg-success/10 text-success"
                      : "border-error/35 bg-error/10 text-error"
                  }`}
                >
                  {feedback.tone === "success" ? (
                    <CheckCircle2 size={13} className="shrink-0" />
                  ) : (
                    <ShieldAlert size={13} className="shrink-0" />
                  )}
                  <span className="truncate" title={feedback.text}>
                    {feedback.text}
                  </span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className="btn btn-ghost btn-sm rounded-lg"
                onClick={onClose}
                disabled={submitting}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm rounded-lg px-4"
                onClick={() => void handleSave()}
                disabled={submitting || hydrating}
              >
                {submitting && <Loader2 size={13} className="animate-spin" />}
                {submitting ? "保存中..." : mode === "edit" ? "保存变更" : "创建连接"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
