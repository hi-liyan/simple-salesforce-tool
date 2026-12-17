import { invoke } from "@tauri-apps/api/core";

/** 宿主确认弹窗回调类型（避免与 PluginRpcGateway 产生循环依赖）。 */
export type ManagedCliConfirmFn = (input: {
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
}) => Promise<boolean>;

/** 单个命令预览参数的最大展示长度，防止确认框被超长参数撑爆。 */
const MAX_CONFIRM_ARGS_CHARS = 480;

/** 截断展示即将执行的真实命令与参数，供用户二次确认。 */
function formatCommandPreview(binary: string, args: string[]): string {
  const full = [binary, ...args].join(" ");
  return full.length > MAX_CONFIRM_ARGS_CHARS ? `${full.slice(0, MAX_CONFIRM_ARGS_CHARS)}…` : full;
}

/** 异步记录插件权限审计事件（取消/校验失败等）。 */
function recordCliAudit(params: {
  pluginId: string;
  action: string;
  targetSummary: string;
  inputDetail: string;
  status: string;
  errorMessage?: string;
}): void {
  void invoke("record_plugin_audit_event", {
    record: {
      pluginId: params.pluginId,
      pluginName: "",
      permission: "cli:exec",
      action: params.action,
      riskLevel: "high",
      targetSummary: params.targetSummary,
      inputDetail: params.inputDetail,
      outputDetail: "",
      status: params.status,
      exitCode: null,
      durationMs: 0,
      errorMessage: params.errorMessage || ""
    }
  }).catch(() => {});
}

/** 通用受控 CLI RPC 分发器：不绑定任何特定外部软件或插件。 */
export async function dispatchManagedCli(
  name: string,
  payload: Record<string, unknown>,
  pluginId: string,
  confirm: ManagedCliConfirmFn
): Promise<unknown> {
  if (name === "cli:list") {
    return invoke("list_plugin_cli_tasks", { pluginId });
  }
  if (name === "cli:poll") {
    if (typeof payload.taskId !== "string" || !payload.taskId.trim()) {
      throw new Error("缺少任务 ID。");
    }
    const cursor = typeof payload.cursor === "number" ? payload.cursor : undefined;
    return invoke("poll_plugin_cli_task", { pluginId, taskId: payload.taskId, cursor });
  }
  if (name === "cli:stop") {
    if (typeof payload.taskId !== "string" || !payload.taskId.trim()) {
      throw new Error("缺少任务 ID。");
    }
    recordCliAudit({
      pluginId,
      action: "cli:stop",
      targetSummary: `stop task ${payload.taskId}`,
      inputDetail: JSON.stringify({ taskId: payload.taskId }),
      status: "success"
    });
    return invoke("stop_plugin_cli_task", { pluginId, taskId: payload.taskId });
  }
  if (name !== "cli:start") {
    throw new Error(`未知的受控 CLI 操作: ${name}`);
  }

  const binary = typeof payload.binary === "string" ? payload.binary.trim() : "";
  if (!binary) {
    throw new Error("缺少目标可执行程序名（binary）。");
  }
  const args = Array.isArray(payload.args)
    ? payload.args.map((item) => String(item))
    : [];
  const checkLocalPort =
    typeof payload.checkLocalPort === "number" && Number.isInteger(payload.checkLocalPort)
      ? payload.checkLocalPort
      : undefined;

  // 行内注释：默认强制弹出宿主确认框，如实展示真实将要执行的 binary 与 args，防止插件文案欺诈。
  const requireConfirm = payload.requireConfirm !== false;
  if (requireConfirm) {
    const customTitle =
      typeof payload.confirmTitle === "string" && payload.confirmTitle.trim()
        ? payload.confirmTitle.trim().slice(0, 80)
        : `允许插件调用本地程序 ${binary}`;
    const customDetail =
      typeof payload.confirmDetail === "string" && payload.confirmDetail.trim()
        ? `${payload.confirmDetail.trim().slice(0, 240)}\n\n`
        : "";
    const portLine = checkLocalPort ? `\n本地端口预检：127.0.0.1:${checkLocalPort}` : "";
    const preview = formatCommandPreview(binary, args);
    const approved = await confirm({
      title: customTitle,
      message: `${customDetail}即将执行：\n${preview}${portLine}`,
      confirmText: "允许执行",
      danger: Boolean(checkLocalPort)
    });
    if (!approved) {
      recordCliAudit({
        pluginId,
        action: "cli:start",
        targetSummary: `${binary} ${args.join(" ")}`.trim(),
        inputDetail: JSON.stringify({ binary, args, checkLocalPort }),
        status: "cancelled",
        errorMessage: "用户在宿主确认框中取消执行。"
      });
      return null;
    }
  }

  return invoke("start_plugin_cli_task", {
    pluginId,
    request: {
      binary,
      args,
      checkLocalPort
    }
  });
}
