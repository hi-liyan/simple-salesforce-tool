import { initPluginSdk } from "../../shared/sst-sdk.js";
import {
  createSavedState, listVariables, normalizeOptions, normalizeState, PNG_PREFIX,
  renderPng, resolveTemplate, STORAGE_KEY
} from "./logic.js";

/** 查询当前沙箱内静态声明的控件。 */
const byId = (id) => document.getElementById(id);
/** 输入区与 PNG 预览所需的节点。 */
const input = byId("input");
const scale = byId("scale");
const preview = byId("preview");
const previewStatus = byId("previewStatus");
const save = byId("save");
const copy = byId("copy");
const download = byId("download");
const clearHistory = byId("clearHistory");
/** 变量输入值仅保留在本次插件会话中。 */
const values = new Map();
/** 标准宿主上下文，连接失败不影响离线预览。 */
let ctx;
/** 已确认写入宿主的快照，和正在编辑的模板分离。 */
let saved = normalizeState(null);
/** 持久化未就绪或正在写入时禁止保存和删除。 */
let storageReady = false;
let saving = false;
/** 读取期间用户主动编辑时，不以旧草稿覆盖输入。 */
let edited = false;
/** 仅保留最新一次生成的 PNG，旧任务完成后不得覆盖新版本。 */
let png = "";
let generation = 0;
let previewTimer;
let variableNames = [];

/** 将异常转换为可读提示，不将宿主异常当作成功。 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 读取当前纠错和模块比例；录入中的非法比例不触发保存。 */
function readOptions() {
  return normalizeOptions({
    errorCorrectionLevel: document.querySelector('input[name="ecc"]:checked').value,
    scale: scale.valueAsNumber
  });
}

/** 从草稿或历史载入模板和参数，不将历史中的变量值带入编辑器。 */
function applyDraft(draft) {
  // 历史和恢复记录只包含模板；替换编辑内容时重新填写变量值。
  input.value = draft.inputText;
  for (const radio of document.querySelectorAll('input[name="ecc"]')) {
    radio.checked = radio.value === draft.options.errorCorrectionLevel;
  }
  scale.value = draft.options.scale;
  values.clear();
  syncVariables();
  refreshPreview();
}

/** 按模板更新变量输入；列表未变时保留节点和正在输入的焦点。 */
function syncVariables() {
  const next = listVariables(input.value);
  const names = new Set(next);
  for (const name of values.keys()) {
    if (!names.has(name)) values.delete(name);
  }
  // 即使复用同一组输入节点，也要同步历史或示例切换后清空的值。
  const container = byId("variables");
  if (next.length === variableNames.length && next.every((name, index) => name === variableNames[index])) {
    for (const [index, field] of [...container.querySelectorAll("input")].entries()) {
      field.value = values.get(next[index]) ?? "";
    }
    return;
  }
  variableNames = next;
  const fields = next.map((name) => {
    // 用 DOM 文本属性构造标签，不把用户输入作为 HTML 注入沙箱。
    const label = document.createElement("label");
    label.className = "min-w-0 space-y-1";
    const title = document.createElement("span");
    title.className = "block truncate font-mono text-xs text-slate-600 dark:text-slate-300";
    title.textContent = name;
    const field = document.createElement("input");
    field.type = "text";
    field.autocomplete = "off";
    field.spellcheck = false;
    field.className = "block w-full rounded-md border border-slate-300 bg-transparent px-2 py-1 font-mono text-sm outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 dark:border-slate-700";
    field.value = values.get(name) ?? "";
    field.addEventListener("input", () => {
      values.set(name, field.value);
      refreshPreview();
    });
    label.append(title, field);
    return label;
  });
  container.replaceChildren(...fields);
  byId("variableGroup").hidden = fields.length === 0;
}

/** 根据当前 PNG 与宿主就绪状态更新导出按钮。 */
function syncExport() {
  copy.disabled = download.disabled = !ctx || !png;
}

/** 合并连续输入，立即撤回旧二维码及导出能力，避免导出过期图片。 */
function refreshPreview() {
  const revision = ++generation;
  clearTimeout(previewTimer);
  png = "";
  preview.removeAttribute("src");
  preview.hidden = true;
  previewStatus.hidden = false;
  byId("imageSize").textContent = "PNG";
  byId("exportStatus").textContent = "";
  syncExport();

  // 保留原始空格和换行；只将完全没有内容视为空输入。
  const { text, missing } = resolveTemplate(input.value, values);
  if (text === "" || missing.length || !scale.validity.valid || !Number.isInteger(scale.valueAsNumber)) {
    previewStatus.textContent = missing.length
      ? `请填写变量：${missing.join("、")}`
      : text === "" ? "输入内容后，这里会显示二维码。" : "每模块像素须为 4 至 12 的整数。";
    return;
  }
  previewStatus.textContent = "正在生成二维码…";
  const options = readOptions();
  previewTimer = setTimeout(async () => {
    try {
      const result = await renderPng(window.QRCode, text, options);
      if (revision !== generation) return;
      png = result;
      preview.src = result;
      preview.hidden = false;
      previewStatus.hidden = true;
      syncExport();
    } catch (error) {
      if (revision !== generation) return;
      previewStatus.textContent = /too big|cannot contain/i.test(errorText(error))
        ? "内容超出二维码容量，请缩短文本或降低纠错等级。"
        : `无法生成二维码：${errorText(error)}`;
    }
  }, 120);
}

/** 根据已保存的快照渲染历史及编辑入口。 */
function renderHistory() {
  byId("historyCount").textContent = saved.history.length ? String(saved.history.length) : "";
  byId("historyEmpty").hidden = saved.history.length > 0;
  const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
  const rows = saved.history.map((entry) => {
    // 每个历史条目用独立原生按钮，支持键盘恢复或删除。
    const item = document.createElement("li");
    item.className = "flex items-center gap-2 py-1";
    const load = document.createElement("button");
    load.type = "button";
    load.className = "min-w-0 flex-1 truncate rounded px-1 py-1 text-left font-mono text-xs hover:bg-slate-100 hover:text-sky-700 dark:hover:bg-slate-800 dark:hover:text-sky-300";
    load.textContent = entry.inputText;
    load.title = entry.inputText;
    load.onclick = () => {
      edited = true;
      applyDraft(entry);
      input.focus();
    };
    const date = document.createElement("time");
    date.className = "hidden shrink-0 text-xs tabular-nums text-slate-600 dark:text-slate-300 sm:inline";
    const timestamp = Date.parse(entry.createdAt);
    if (Number.isFinite(timestamp)) {
      date.dateTime = entry.createdAt;
      date.textContent = dateFormat.format(timestamp);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "shrink-0 px-1 text-xs text-slate-600 hover:text-rose-700 disabled:opacity-50 dark:text-slate-300 dark:hover:text-rose-300";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", `删除历史：${entry.inputText}`);
    remove.dataset.removeHistory = "";
    remove.onclick = () => void persist({ ...saved, history: saved.history.filter((row) => row.id !== entry.id) }, "已删除历史。");
    item.append(load, date, remove);
    return item;
  });
  byId("history").replaceChildren(...rows);
  syncStorageButtons();
}

/** 存储未就绪或有写请求进行中时，统一锁住写入口。 */
function syncStorageButtons() {
  save.disabled = !storageReady || saving;
  clearHistory.disabled = save.disabled || !saved.history.length;
  for (const button of document.querySelectorAll("[data-remove-history]")) button.disabled = save.disabled;
}

/** 通过插件 SDK 串行写入；失败保留原有历史和正在编辑的内容。 */
async function persist(snapshot, message) {
  if (!storageReady || saving) return;
  saving = true;
  syncStorageButtons();
  const status = byId("storageStatus");
  status.textContent = "正在保存…";
  try {
    await ctx.storage.set(STORAGE_KEY, snapshot);
    saved = snapshot;
    renderHistory();
    status.textContent = message;
  } catch (error) {
    status.textContent = `保存失败：${errorText(error)}`;
  } finally {
    saving = false;
    syncStorageButtons();
  }
}

/** 生成本地历史标识，避免与同一毫秒的其他条目重复。 */
function makeHistoryId(timestamp) {
  return `${timestamp.getTime()}-${crypto.getRandomValues(new Uint32Array(1))[0]}`;
}

/** 只在用户点击导出时调用标准宿主接口。 */
async function exportPng(action) {
  if (!ctx || !png) return;
  const revision = generation;
  const status = byId("exportStatus");
  try {
    if (action === "copy") {
      await ctx.clipboard.writeImage(png);
    } else {
      const started = await ctx.fs.saveFile({
        defaultName: `qr-code-${Date.now()}.png`, contentBase64: png.slice(PNG_PREFIX.length)
      });
      if (!started) throw new Error("宿主未启动下载。");
    }
    if (revision === generation) status.textContent = action === "copy" ? "已复制 PNG 图片。" : "已发起 PNG 下载。";
  } catch (error) {
    if (revision === generation) status.textContent = `导出失败：${errorText(error)}`;
  }
}

/** 在等待宿主读取时先启用编辑和本地预览。 */
function bindEditor() {
  input.addEventListener("input", () => {
    edited = true;
    syncVariables();
    refreshPreview();
  });
  for (const control of [scale, ...document.querySelectorAll('input[name="ecc"]')]) {
    control.addEventListener("input", () => {
      edited = true;
      refreshPreview();
    });
  }
  byId("sample").onclick = () => {
    input.value = "https://example.com/orders/#{orderId}?region=#{region}";
    input.dispatchEvent(new Event("input"));
    input.focus();
  };
  byId("clear").onclick = () => {
    input.value = "";
    input.dispatchEvent(new Event("input"));
    input.focus();
  };
  save.onclick = () => {
    // 变量可以稍后填写，保存模板不依赖是否已生成 PNG。
    if (!scale.reportValidity() || !Number.isInteger(scale.valueAsNumber)) {
      byId("storageStatus").textContent = "请先填写有效的模块像素数。";
      return;
    }
    const timestamp = new Date();
    const snapshot = createSavedState(saved, input.value, readOptions(), makeHistoryId(timestamp), timestamp.toISOString());
    void persist(snapshot, "内容已保存。");
  };
  clearHistory.onclick = () => void persist({ ...saved, history: [] }, "历史已清空，最后保存的内容仍保留。");
  copy.onclick = () => void exportPng("copy");
  download.onclick = () => void exportPng("download");
  preview.addEventListener("load", () => {
    // 从实际生成的 PNG 读取尺寸，预览缩放不会改变导出分辨率。
    if (png && preview.getAttribute("src") === png) {
      byId("imageSize").textContent = `PNG · ${preview.naturalWidth} × ${preview.naturalHeight}`;
    }
  });
}

/** 初始化标准 SDK 和局部持久化状态，不隐藏工具界面。 */
async function main() {
  bindEditor();
  try {
    ctx = await initPluginSdk();
    const applyTheme = ({ mode }) => document.documentElement.classList.toggle("dark", mode === "dark");
    applyTheme(ctx.initialTheme);
    ctx.theme.onChange(applyTheme);
    syncExport();

    // 统一响应冷启动 launchParams 与已打开 Tab 的热更新参数。
    let launchedWithParams = false;
    ctx.lifecycle.onLaunch((launch) => {
      if (!launch || typeof launch !== "object") return;
      const text =
        typeof launch.text === "string"
          ? launch.text
          : typeof launch.url === "string"
            ? launch.url
            : typeof launch.input === "string"
              ? launch.input
              : "";
      if (!text) return;
      launchedWithParams = true;
      edited = true;
      applyDraft({
        ...saved,
        inputText: text,
        options: normalizeOptions({ ...saved.options, ...launch })
      });
      input.focus();
    });
    ctx.lifecycle.onBeforeClose(() => clearTimeout(previewTimer));

    saved = normalizeState(await ctx.storage.get(STORAGE_KEY));
    if (!edited && !launchedWithParams) applyDraft(saved);
    storageReady = true;
    renderHistory();
    byId("storageStatus").textContent = "仅保存到本机";
  } catch (error) {
    // 读失败时保持写入锁定，避免把未读取的历史覆盖为空。
    byId("storageStatus").textContent = `存储不可用：${errorText(error)}`;
  }
}

void main();
