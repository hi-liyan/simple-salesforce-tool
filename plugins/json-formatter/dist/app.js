import { initPluginSdk } from "./sdk.js";

const inputEl = document.getElementById("input");
const outputEl = document.getElementById("output");
const statusEl = document.getElementById("status");

function applyTheme(theme) {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
}

function formatJsonText(raw, compact = false) {
  const parsed = JSON.parse(raw);
  return compact ? JSON.stringify(parsed) : JSON.stringify(parsed, null, 2);
}

const sdk = await initPluginSdk();
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

// 注册 AI 助手可调用的 MCP 工具。
sdk.mcp.registerToolHandler("format_json", async (args) => {
  const raw = String(args.raw || "");
  const compact = Boolean(args.compact);
  return { formatted: formatJsonText(raw, compact) };
});

// 恢复上次草稿。
if (sdk.grantedPermissions.includes("storage")) {
  const saved = await sdk.storage.get("lastInput");
  if (typeof saved === "string" && saved) {
    inputEl.value = saved;
  }
}

function run(compact) {
  try {
    const formatted = formatJsonText(inputEl.value, compact);
    outputEl.value = formatted;
    statusEl.textContent = compact ? "压缩成功" : "格式化成功";
    if (sdk.grantedPermissions.includes("storage")) {
      void sdk.storage.set("lastInput", inputEl.value).catch(() => {});
    }
  } catch (err) {
    statusEl.textContent = `JSON 语法错误: ${err.message}`;
  }
}

document.getElementById("btnFormat").addEventListener("click", () => run(false));
document.getElementById("btnCompact").addEventListener("click", () => run(true));
document.getElementById("btnCopy").addEventListener("click", async () => {
  if (!outputEl.value) return;
  try {
    await sdk.clipboard.writeText(outputEl.value);
    await sdk.ui.notify("已复制 JSON 结果", "success");
  } catch (err) {
    await sdk.ui.notify(String(err), "error");
  }
});
document.getElementById("btnClear").addEventListener("click", () => {
  inputEl.value = "";
  outputEl.value = "";
  statusEl.textContent = "已清空";
});
