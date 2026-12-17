import { initPluginSdk } from "../../shared/sst-sdk.js";
import {
  MAX_PRESETS,
  STORAGE_KEY,
  buildAwsCliRequest,
  classifyAwsTask,
  findActiveTunnelByPort,
  normalizePresets,
  parseAwsTaskLines,
  readTarget,
  resolveTunnelTabStatus,
  scope
} from "./model.js";

/** 当前沙箱内的静态控件。 */
const byId = (id) => document.getElementById(id);
/** 预设表单里的公开参数。 */
const fields = ["name", "profile", "region", "target", "host", "remotePort", "localPort"];
/** 需要受控 CLI 权限的操作按钮。 */
const cliButtons = ["profilesButton", "login", "identity", "start"];
/** 人类可读的任务阶段。 */
const phaseNames = {
  starting: "正在启动",
  running: "运行中",
  stopping: "正在停止",
  exited: "已结束",
  stopped: "已停止",
  failed: "失败"
};
/** 任务类型标签。 */
const taskNames = {
  profiles: "读取 Profile",
  login: "SSO 登录",
  identity: "核验身份",
  tunnel: "数据库隧道"
};

let ctx;
let cliReady = false;
let terminalReady = false;
let storageReady = false;
let busy = false;
let saving = false;
let fetching = false;
let presets = [];
let tasks = [];
/** 最近一次同步到宿主 Tab 的状态签名，避免重复 RPC。 */
let lastTabStatusSig = "";
/** 最近一次读取到的可用 Profile 列表。 */
let availableProfiles = [];
/** 下拉菜单是否展开。 */
let profileMenuOpen = false;
/** 按 taskId 缓存游标与插件侧解析后的增量状态。 */
const parsedByTaskId = new Map();
let selectedId = "";
let pollTimer;

/** 显示宿主操作结果或错误。 */
function notice(text, error = false) {
  const status = byId("status");
  status.textContent = error && text instanceof Error ? text.message : String(text);
  status.dataset.tone = error ? "error" : "normal";
}

/** 写入成功前锁住保存和删除；执行按钮按宿主就绪状态控制。 */
function controls() {
  for (const id of cliButtons) byId(id).disabled = !cliReady || busy;
  byId("configure").disabled = !terminalReady || busy;
  byId("save").disabled = !storageReady || saving;
  for (const button of document.querySelectorAll("[data-delete]")) button.disabled = !storageReady || saving;
}

/** 只收集界面声明的字段，不读取终端、配置文件或凭证。 */
function formValues() {
  return Object.fromEntries(fields.map((name) => [name, byId(name).value]));
}

/** 选择已保存配置时恢复字段。 */
function applyPreset(preset) {
  selectedId = preset.id ?? "";
  for (const field of fields) byId(field).value = preset[field] ?? "";
  renderEndpoint();
  renderPresets();
}

/** 本地地址只是预览，直到隧道解析到 Session Manager 就绪行才表示实际监听。 */
function renderEndpoint() {
  const port = byId("localPort");
  byId("endpoint").textContent = port.validity.valid ? `本地连接：127.0.0.1:${port.value}` : "请输入有效本地端口。";
  const values = formValues();
  const identity = tasks.find((row) => {
    const meta = row._meta;
    const parsed = parsedByTaskId.get(row.id);
    return (
      meta?.kind === "identity" &&
      row.phase === "exited" &&
      row.exitCode === 0 &&
      parsed?.account &&
      (meta.profile ?? "") === values.profile.trim() &&
      (meta.region ?? "") === values.region.trim()
    );
  });
  const caller = byId("caller");
  const parsedId = identity ? parsedByTaskId.get(identity.id) : null;
  caller.hidden = !parsedId?.account;
  caller.textContent = parsedId?.account ? `最近核验：${parsedId.account} · ${parsedId.arn}` : "";
}

/** 创建只含文本的 DOM 节点。 */
function node(tag, text, cls = "") {
  const element = document.createElement(tag);
  element.className = cls;
  element.textContent = text;
  return element;
}

/** 创建可访问的行内按钮。 */
function button(text, action) {
  const element = node("button", text);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}

/** 展示隔离存储里的预设；套用按钮不会启动会话。 */
function renderPresets() {
  byId("presetEmpty").hidden = presets.length > 0;
  byId("presetCount").textContent = presets.length ? `${presets.length} 项` : "";
  byId("presetList").replaceChildren(
    ...presets.map((preset) => {
      const row = node("li", "", "row");
      const text = node("div", "", "row-text");
      text.append(
        node("p", `${preset.name}${preset.id === selectedId ? " · 编辑中" : ""}`, "label"),
        node("p", `${preset.host}:${preset.remotePort} · ${preset.profile ?? "CLI 默认解析"}`, "hint")
      );
      const actions = node("div", "", "buttons");
      const remove = button("删除", () => void deletePreset(preset));
      remove.dataset.delete = "";
      remove.setAttribute("aria-label", `删除预设 ${preset.name}`);
      actions.append(button("载入", () => applyPreset(preset)), remove);
      row.append(text, actions);
      return row;
    })
  );
  controls();
}

/** 写入标准插件存储，失败时保持原有列表和当前表单。 */
async function persist(next, message, nextId = selectedId) {
  if (!storageReady || saving) return;
  saving = true;
  controls();
  try {
    await ctx.storage.set(STORAGE_KEY, next);
    presets = next;
    selectedId = nextId;
    renderPresets();
    notice(message);
  } catch (error) {
    notice(error, true);
  } finally {
    saving = false;
    controls();
  }
}

/** 删除预设不影响正在运行的隧道。 */
async function deletePreset(preset) {
  const approved = await ctx.ui
    .confirm({ title: "删除预设", message: `删除「${preset.name}」？运行中的隧道不受影响。`, danger: true })
    .catch((error) => {
      notice(error, true);
      return false;
    });
  if (approved) {
    await persist(
      presets.filter((row) => row.id !== preset.id),
      "已删除预设。",
      selectedId === preset.id ? "" : selectedId
    );
  }
}

/** 发起通用受控 CLI 任务；宿主负责权限核验与确认框。 */
async function startTask(spec) {
  if (!cliReady || busy) return;
  if (spec.kind === "tunnel") {
    const conflict = findActiveTunnelByPort(tasks, spec.localPort);
    if (conflict) {
      notice(`本地端口 ${spec.localPort} 已被当前运行中的隧道占用，请更换端口或先停止原隧道。`, true);
      return;
    }
  }
  busy = true;
  controls();
  try {
    const req = buildAwsCliRequest(spec);
    const accepted = await ctx.capabilities.invoke("cli:start", req);
    notice(accepted ? "宿主已受理，请查看任务状态。" : "已取消，没有执行命令。");
    await refreshTasks();
  } catch (error) {
    notice(error, true);
  } finally {
    busy = false;
    controls();
  }
}

/** 请求停止指定任务；若是 SSM 隧道且已取得 sessionId，则补偿结束远端会话。 */
async function stopTask(task, control) {
  control.disabled = true;
  try {
    await ctx.capabilities.invoke("cli:stop", { taskId: task.id });
    const parsed = parsedByTaskId.get(task.id);
    if (task._meta?.kind === "tunnel" && parsed?.sessionId) {
      void ctx.capabilities
        .invoke(
          "cli:start",
          buildAwsCliRequest({
            kind: "terminate",
            sessionId: parsed.sessionId,
            profile: task._meta.profile,
            region: task._meta.region
          })
        )
        .catch(() => {});
    }
    await refreshTasks();
  } catch (error) {
    notice(error, true);
  } finally {
    if (control.isConnected) control.disabled = false;
  }
}

/** 渲染自定义 Profile 下拉菜单，替代原生 datalist 黑色模糊弹层。 */
function renderProfileMenu(filterText = "") {
  const menu = byId("profileMenu");
  const inputEl = byId("profile");
  const current = inputEl.value.trim();
  const q = filterText.trim().toLowerCase();
  const matched = q
    ? availableProfiles.filter((name) => name.toLowerCase().includes(q))
    : availableProfiles;

  const items = [];
  const defaultBtn = node("button", "留空（由 AWS CLI 默认解析）", "combo-item");
  defaultBtn.type = "button";
  defaultBtn.dataset.empty = "true";
  defaultBtn.setAttribute("role", "option");
  defaultBtn.setAttribute("aria-selected", current === "" ? "true" : "false");
  defaultBtn.addEventListener("click", () => {
    inputEl.value = "";
    setProfileMenuOpen(false);
    renderEndpoint();
    inputEl.focus();
  });
  items.push(defaultBtn);

  for (const name of matched) {
    const item = node("button", name, "combo-item");
    item.type = "button";
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", current === name ? "true" : "false");
    item.addEventListener("click", () => {
      inputEl.value = name;
      setProfileMenuOpen(false);
      renderEndpoint();
      inputEl.focus();
    });
    items.push(item);
  }

  if (availableProfiles.length === 0) {
    items.push(node("div", "暂无缓存列表，点击右侧「读取 Profile」获取", "combo-empty"));
  } else if (matched.length === 0) {
    items.push(node("div", "无匹配项，将直接使用当前输入值", "combo-empty"));
  }

  menu.replaceChildren(...items);
}

/** 开关自定义 Profile 下拉菜单。 */
function setProfileMenuOpen(open, filterText = "") {
  profileMenuOpen = open;
  const menu = byId("profileMenu");
  const inputEl = byId("profile");
  inputEl.setAttribute("aria-expanded", open ? "true" : "false");
  menu.hidden = !open;
  if (open) {
    renderProfileMenu(filterText);
  }
}

/** 展示最近的活动和已完成任务。 */
function renderTasks() {
  const latestProfilesTask = tasks.find(
    (row) => row._meta?.kind === "profiles" && row.phase === "exited" && row.exitCode === 0
  );
  availableProfiles = latestProfilesTask ? parsedByTaskId.get(latestProfilesTask.id)?.profiles ?? [] : [];
  if (profileMenuOpen) {
    renderProfileMenu(byId("profile").value);
  }
  byId("sessionEmpty").hidden = tasks.length > 0;
  const active = tasks.filter((row) => ["starting", "running", "stopping"].includes(row.phase));
  const recent = tasks.filter((row) => !active.includes(row)).slice(0, 8);
  byId("sessions").replaceChildren(
    ...[...active, ...recent].map((task) => {
      const meta = task._meta;
      const parsed = parsedByTaskId.get(task.id);
      const row = node("li", "", "row");
      const text = node("div", "", "row-text");
      const phaseLabel =
        meta?.kind === "tunnel" && task.phase === "running" && parsed?.tunnelReady
          ? "监听已就绪"
          : task.phase === "exited" && task.exitCode !== 0
            ? "失败"
            : phaseNames[task.phase] || task.phase;
      const title = node("p", `${taskNames[meta?.kind] || task.binary} · ${phaseLabel}`, "label");
      title.dataset.phase = task.phase === "exited" ? (task.exitCode === 0 ? "succeeded" : "failed") : task.phase;
      const target =
        meta?.kind === "tunnel" ? `127.0.0.1:${meta.localPort} → ${meta.host}:${meta.remotePort} · ` : "";
      const profile = meta?.kind !== "profiles" ? `${meta?.profile ?? "CLI 默认解析"} · ` : "";
      let detail = task.message;
      if (parsed?.errorHint && (task.phase === "failed" || (task.phase === "exited" && task.exitCode !== 0))) {
        detail = parsed.errorHint;
      } else if (task.phase === "running" && parsed?.tunnelReady) {
        detail = "本地监听已就绪；数据库仍需单独认证。";
      } else if (meta?.kind === "identity" && task.phase === "exited" && task.exitCode === 0 && parsed?.account) {
        detail = `${parsed.account} · ${parsed.arn}`;
      } else if (meta?.kind === "profiles" && task.phase === "exited" && task.exitCode === 0) {
        detail = parsed?.profiles?.length
          ? `已读取 ${parsed.profiles.length} 个 Profile：${parsed.profiles.join(", ")}`
          : "未发现已配置的 Profile。";
      }
      text.append(title, node("p", `${target}${profile}${detail}`, "hint"));
      row.append(text);
      if (["starting", "running", "stopping"].includes(task.phase)) {
        const stop = button(task.phase === "stopping" ? "正在停止" : "停止", () => void stopTask(task, stop));
        stop.disabled = task.phase === "stopping";
        stop.setAttribute("aria-label", `停止${taskNames[meta?.kind] || task.binary} ${meta?.localPort ?? ""}`.trim());
        row.append(stop);
      }
      return row;
    })
  );
  renderEndpoint();
  const nextStatus = resolveTunnelTabStatus(tasks, (id) => parsedByTaskId.get(id));
  const sig = `${nextStatus.tone}|${nextStatus.tooltip}`;
  if (ctx?.ui?.setTabStatus && sig !== lastTabStatusSig) {
    lastTabStatusSig = sig;
    void ctx.ui.setTabStatus(nextStatus.tone, nextStatus.tooltip).catch(() => {});
  }
}

/** 轮询通用宿主任务列表与增量输出行，并在插件内解析 AWS 状态。 */
async function refreshTasks() {
  if (fetching) return;
  fetching = true;
  try {
    const rawList = await ctx.capabilities.invoke("cli:list");
    const enriched = [];
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const meta = classifyAwsTask(item.binary, item.args);
      if (!meta) continue;
      let prev = parsedByTaskId.get(item.id) || { cursor: 0 };
      if ((item.nextCursor ?? 0) > prev.cursor || ["starting", "running", "stopping"].includes(item.phase)) {
        const polled = await ctx.capabilities.invoke("cli:poll", { taskId: item.id, cursor: prev.cursor });
        if (polled?.lines?.length) {
          prev = { ...parseAwsTaskLines(meta, polled.lines, prev), cursor: polled.nextCursor };
          parsedByTaskId.set(item.id, prev);
        } else if (typeof polled?.nextCursor === "number") {
          prev.cursor = polled.nextCursor;
          parsedByTaskId.set(item.id, prev);
        }
      }
      enriched.push({ ...item, _meta: meta });
    }
    cliReady = true;
    byId("pollStatus").textContent = "宿主已连接";
    tasks = enriched;
    renderTasks();
  } catch (error) {
    cliReady = false;
    byId("pollStatus").textContent = error instanceof Error ? error.message : "无法查询任务状态。";
  } finally {
    fetching = false;
    controls();
  }
}

/** 连接必要的 UI 事件，所有进程操作均由用户点击发起。 */
function bind() {
  byId("tunnelForm").addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      void startTask({ kind: "tunnel", ...readTarget(formValues()) });
    } catch (error) {
      notice(error, true);
    }
  });
  byId("save").onclick = () => {
    if (!byId("tunnelForm").reportValidity()) return;
    try {
      const raw = formValues();
      const name = raw.name.trim();
      if (!name) throw new Error("保存预设前请填写预设名称。");
      if (!selectedId && presets.length >= MAX_PRESETS) {
        throw new Error(`最多保存 ${MAX_PRESETS} 个预设，请先删除不使用的预设。`);
      }
      const preset = { id: selectedId || crypto.getRandomValues(new Uint32Array(3)).join("-"), name, ...readTarget(raw) };
      const next = [preset, ...presets.filter((row) => row.id !== preset.id)];
      void persist(next, "预设已保存。", preset.id);
    } catch (error) {
      notice(error, true);
    }
  };
  byId("configure").onclick = async () => {
    if (busy || !terminalReady) return;
    busy = true;
    controls();
    try {
      const approved = await ctx.ui.confirm({
        title: "配置 AWS SSO Profile",
        message: "将在新的集成终端预填 aws configure sso。确认命令后按 Enter；浏览器授权后回到终端选账户和角色。",
        confirmText: "打开新终端"
      });
      if (!approved) {
        notice("已取消，没有打开向导。");
        return;
      }
      await ctx.capabilities.invoke("terminal:fill-new-tab", {
        command: "aws configure sso",
        title: "AWS SSO 配置"
      });
      notice("配置命令已预填，请在新终端按 Enter。完成后点击「读取 Profile」。");
    } catch (error) {
      notice(error, true);
    } finally {
      busy = false;
      controls();
    }
  };
  byId("profilesButton").onclick = () => void startTask({ kind: "profiles" });
  byId("login").onclick = () => void startTask({ kind: "login", ...scope(byId("profile").value) });
  byId("identity").onclick = () => void startTask({ kind: "identity", ...scope(byId("profile").value, byId("region").value) });
  byId("reset").onclick = () => applyPreset({ profile: byId("profile").value, remotePort: 3306, localPort: 3305 });
  for (const id of ["profile", "region", "localPort"]) byId(id).addEventListener("input", renderEndpoint);

  // 自定义 Profile 下拉交互：点击、输入过滤、失焦与 Esc 关闭。
  const profileInput = byId("profile");
  const profileToggle = byId("profileToggle");
  profileInput.addEventListener("focus", () => setProfileMenuOpen(true, profileInput.value));
  profileInput.addEventListener("input", () => setProfileMenuOpen(true, profileInput.value));
  profileInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setProfileMenuOpen(false);
  });
  profileToggle.addEventListener("click", (event) => {
    event.stopPropagation();
    setProfileMenuOpen(!profileMenuOpen, "");
    if (profileMenuOpen) profileInput.focus();
  });
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (target instanceof Node && !byId("profileMenu").contains(target) && target !== profileInput && target !== profileToggle) {
      setProfileMenuOpen(false);
    }
  });
}

/** 非阻塞加载现有配置和状态；权限不可用时只禁用对应功能。 */
async function main() {
  bind();
  try {
    ctx = await initPluginSdk(120000);
    const theme = ({ mode }) => {
      document.documentElement.dataset.theme = mode;
    };
    theme(ctx.initialTheme);
    ctx.theme.onChange(theme);
  } catch (error) {
    notice(error, true);
    return;
  }
  notice("使用本机 AWS CLI；插件通过通用 cli:exec 受控沙箱运行。");
  terminalReady = ctx.grantedPermissions.includes("terminal:send");
  if (ctx.grantedPermissions.includes("cli:exec")) {
    await refreshTasks();
    pollTimer = setInterval(() => {
      if (!document.hidden) void refreshTasks();
    }, 1700);
    ctx.lifecycle.onBeforeClose(async () => {
      const activeTunnels = tasks.filter(
        (row) => row._meta?.kind === "tunnel" && ["starting", "running"].includes(row.phase)
      );
      if (activeTunnels.length === 0) return true;
      return ctx.ui.confirm({
        title: "关闭 AWS 隧道标签页",
        message: `当前仍有 ${activeTunnels.length} 条数据库转发隧道在运行。关闭标签页后隧道仍会在后台保持连接，确认关闭吗？`,
        confirmText: "确认关闭"
      });
    });
    ctx.lifecycle.onClosed(() => clearInterval(pollTimer));
  } else {
    byId("pollStatus").textContent = "未授权受控命令行执行 (cli:exec)。";
  }
  if (ctx.grantedPermissions.includes("storage")) {
    try {
      presets = normalizePresets(await ctx.storage.get(STORAGE_KEY));
      storageReady = true;
    } catch (error) {
      notice(error, true);
    }
  } else {
    notice("未授权插件存储，不能保存转发预设。");
  }
  renderPresets();
}

void main();
