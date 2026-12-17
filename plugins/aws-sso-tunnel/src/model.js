/** 由浏览器插件 SDK 按插件 ID 隔离的配置键。 */
export const STORAGE_KEY = "forward-presets-v1";

/** 本地预设上限，保持轻量的插件 KV。 */
export const MAX_PRESETS = 30;

/** 构造宿主可接受的请求作用域字段。 */
export function scope(profile, region) {
  const values = {};
  if (profile.trim()) values.profile = profile.trim();
  if (region?.trim()) values.region = region.trim();
  return values;
}

/** 校验预设及命令字段，只保留用户填写的公开连接配置。 */
export function readTarget(raw) {
  const { profile, region } = scope(raw.profile ?? "", raw.region ?? "");
  const target = String(raw.target ?? "").trim();
  const host = String(raw.host ?? "").trim();
  const remotePort = Number(raw.remotePort);
  const localPort = Number(raw.localPort);
  if (profile && !/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,127}$/.test(profile)) {
    throw new Error("Profile 名称含不支持的字符。");
  }
  if (!region || region.length > 40 || !/^[a-z]+(?:-[a-z]+)+-\d+$/.test(region)) {
    throw new Error("请输入 SSM 节点所在 Region。");
  }
  if (!/^(?:i|mi)-(?:[0-9a-f]{8}|[0-9a-f]{17})$/i.test(target)) {
    throw new Error("请输入有效的 SSM 托管节点 ID。");
  }
  if (
    host.length > 253 ||
    !host
      .replace(/\.$/, "")
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
  ) {
    throw new Error("请输入远端 DNS 名称或 IPv4 地址；不要包含协议或端口。");
  }
  for (const port of [remotePort, localPort]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("端口必须是 1 至 65535 的整数。");
    }
  }
  return { ...scope(profile ?? "", region), target, host, remotePort, localPort };
}

/** 加载旧存储时过滤损坏或重复项，不回填凭证等未知字段。 */
export function normalizePresets(value) {
  const seen = new Set();
  const presets = [];
  for (const row of Array.isArray(value) ? value : []) {
    try {
      if (typeof row?.id !== "string" || !row.id || seen.has(row.id) || typeof row.name !== "string" || !row.name.trim()) {
        continue;
      }
      presets.push({ id: row.id, name: row.name.trim().slice(0, 80), ...readTarget(row) });
      seen.add(row.id);
      if (presets.length === MAX_PRESETS) break;
    } catch {
      // 单条损坏数据不影响恢复其他预设。
    }
  }
  return presets;
}

/** 构造通用的 `cli:start` 参数数组，所有 AWS 命令拼装均留在插件本体。 */
export function buildAwsCliRequest(spec) {
  const scopeArgs = [];
  if (spec.profile) scopeArgs.push("--profile", spec.profile);
  if (spec.region) scopeArgs.push("--region", spec.region);

  if (spec.kind === "profiles") {
    return {
      binary: "aws",
      args: ["configure", "list-profiles"],
      requireConfirm: false
    };
  }
  if (spec.kind === "login") {
    return {
      binary: "aws",
      args: ["sso", "login", ...scopeArgs],
      requireConfirm: true,
      confirmTitle: "AWS SSO 登录",
      confirmDetail: `Profile：${spec.profile || "由 AWS CLI 默认解析"}\n授权会在浏览器中完成。`
    };
  }
  if (spec.kind === "identity") {
    return {
      binary: "aws",
      args: ["sts", "get-caller-identity", "--query", "[Account,Arn]", "--output", "text", ...scopeArgs],
      requireConfirm: false
    };
  }
  if (spec.kind === "terminate") {
    return {
      binary: "aws",
      args: ["ssm", "terminate-session", "--session-id", spec.sessionId, ...scopeArgs],
      requireConfirm: false
    };
  }
  const paramsJson = JSON.stringify({
    host: [spec.host],
    portNumber: [String(spec.remotePort)],
    localPortNumber: [String(spec.localPort)]
  });
  return {
    binary: "aws",
    args: [
      "ssm",
      "start-session",
      "--target",
      spec.target,
      "--document-name",
      "AWS-StartPortForwardingSessionToRemoteHost",
      "--parameters",
      paramsJson,
      ...scopeArgs
    ],
    checkLocalPort: spec.localPort,
    requireConfirm: true,
    confirmTitle: "启动数据库转发",
    confirmDetail: `Profile：${spec.profile || "由 AWS CLI 默认解析"}\nRegion：${spec.region}\n托管节点：${spec.target}\n127.0.0.1:${spec.localPort} → ${spec.host}:${spec.remotePort}`
  };
}

/** 从通用宿主任务视图的 `args` 反解析出 AWS 任务元数据，用于标签页重开后恢复显示。 */
export function classifyAwsTask(binary, args = []) {
  if (binary !== "aws" || !Array.isArray(args)) return null;
  const readFlag = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const profile = readFlag("--profile");
  const region = readFlag("--region");
  if (args[0] === "configure" && args[1] === "list-profiles") {
    return { kind: "profiles" };
  }
  if (args[0] === "sso" && args[1] === "login") {
    return { kind: "login", profile };
  }
  if (args[0] === "sts" && args[1] === "get-caller-identity") {
    return { kind: "identity", profile, region };
  }
  if (args[0] === "ssm" && args[1] === "start-session") {
    const target = readFlag("--target") || "";
    let host = "";
    let remotePort;
    let localPort;
    try {
      const parsed = JSON.parse(readFlag("--parameters") || "{}");
      host = parsed.host?.[0] || "";
      remotePort = parsed.portNumber?.[0] ? Number(parsed.portNumber[0]) : undefined;
      localPort = parsed.localPortNumber?.[0] ? Number(parsed.localPortNumber[0]) : undefined;
    } catch {
      // 忽略畸形参数。
    }
    return { kind: "tunnel", profile, region, target, host, remotePort, localPort };
  }
  return null;
}

/** 在插件内部增量解析宿主返回的 stdout/stderr 行流。 */
export function parseAwsTaskLines(meta, lines, state = {}) {
  const next = {
    profiles: [...(state.profiles || [])],
    account: state.account || "",
    arn: state.arn || "",
    sessionId: state.sessionId || "",
    tunnelReady: Boolean(state.tunnelReady),
    errorHint: state.errorHint || ""
  };
  for (const item of Array.isArray(lines) ? lines : []) {
    const text = String(item?.text || "").trim();
    if (!text) continue;
    if (item.stream === "stdout") {
      if (meta?.kind === "profiles" && /^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,127}$/.test(text)) {
        if (!next.profiles.includes(text) && next.profiles.length < 256) next.profiles.push(text);
      } else if (meta?.kind === "identity") {
        const parts = text.split(/\s+/);
        if (parts.length >= 2 && /^\d{12}$/.test(parts[0]) && parts[1].startsWith("arn:")) {
          next.account = parts[0];
          next.arn = parts[1];
        }
      } else if (meta?.kind === "tunnel") {
        const sidMatch = text.match(/^Starting session with SessionId:\s*(\S+)$/);
        if (sidMatch) next.sessionId = sidMatch[1];
        if (next.sessionId && meta.localPort && text === `Port ${meta.localPort} opened for sessionId ${next.sessionId}.`) {
          next.tunnelReady = true;
        }
      }
    } else if (item.stream === "stderr") {
      const lower = text.toLowerCase();
      if (lower.includes("sessionmanagerplugin") || lower.includes("session manager plugin")) {
        next.errorHint = "未找到可用的 AWS Session Manager plugin。";
      } else if (lower.includes("token has expired") || lower.includes("error loading sso token")) {
        next.errorHint = "SSO 登录已过期或不存在，请重新登录。";
      } else if (lower.includes("accessdenied")) {
        next.errorHint = "当前 AWS 身份未获授该操作所需权限。";
      } else if (lower.includes("targetnotconnected")) {
        next.errorHint = "SSM 托管节点未连接，请检查节点和区域。";
      } else if (lower.includes("address already in use")) {
        next.errorHint = "本地端口已被占用。";
      }
    }
  }
  return next;
}

/** 根据当前任务列表推导工作区 Tab 右侧状态圆点（success=绿点, warning=黄点, idle=灰点, none=无）。 */
export function resolveTunnelTabStatus(tasks, getParsed) {
  const tunnelTasks = (Array.isArray(tasks) ? tasks : []).filter((row) => row._meta?.kind === "tunnel");
  const ready = tunnelTasks.filter((row) => row.phase === "running" && getParsed(row.id)?.tunnelReady);
  if (ready.length > 0) {
    const endpoints = ready.map((row) => `127.0.0.1:${row._meta.localPort}`).join(", ");
    return { tone: "success", tooltip: `隧道监听中：${endpoints}` };
  }
  const starting = tunnelTasks.filter((row) => row.phase === "starting" || row.phase === "running");
  if (starting.length > 0) {
    return { tone: "idle", tooltip: "隧道正在建立连接…" };
  }
  const latestTunnel = tunnelTasks[0];
  if (latestTunnel && (latestTunnel.phase === "failed" || (latestTunnel.phase === "exited" && latestTunnel.exitCode !== 0))) {
    const hint = getParsed(latestTunnel.id)?.errorHint || latestTunnel.message || "隧道异常中断";
    return { tone: "warning", tooltip: `隧道异常中断：${hint}` };
  }
  return { tone: "none", tooltip: "" };
}

/** 检查当前任务列表中是否已有占用指定本地端口的活跃隧道。 */
export function findActiveTunnelByPort(tasks, localPort) {
  return (Array.isArray(tasks) ? tasks : []).find(
    (row) =>
      row._meta?.kind === "tunnel" &&
      row._meta?.localPort === localPort &&
      ["starting", "running", "stopping"].includes(row.phase)
  );
}
