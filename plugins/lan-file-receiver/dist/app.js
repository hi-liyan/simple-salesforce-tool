import { initPluginSdk } from "./sdk.js";

const sdk = await initPluginSdk();
const applyTheme = (theme) => {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
};
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

let isRunning = false;

async function refresh() {
  try {
    const status = await sdk.capabilities.invoke("lan-receiver:status");
    isRunning = Boolean(status?.running);
    document.getElementById("btnToggle").textContent = isRunning ? "停止接收服务" : "启动接收服务";
    document.getElementById("statusText").textContent = isRunning ? `运行中 (端口 ${status.port})` : "已停止";
    document.getElementById("addrBox").textContent =
      isRunning && Array.isArray(status.addresses) && status.addresses.length > 0
        ? `局域网访问地址：${status.addresses.map((a) => a.url).join(" / ")}`
        : "服务未启动";

    const files = await sdk.capabilities.invoke("lan-receiver:list-files");
    const listEl = document.getElementById("fileList");
    if (!Array.isArray(files) || files.length === 0) {
      listEl.textContent = "暂无接收文件";
    } else {
      listEl.innerHTML = files.map((f) => `<div>${f.fileName} (${f.sizeBytes} B)</div>`).join("");
    }
  } catch (err) {
    await sdk.ui.notify(String(err), "error");
  }
}

document.getElementById("btnToggle").addEventListener("click", async () => {
  try {
    if (isRunning) await sdk.capabilities.invoke("lan-receiver:stop");
    else await sdk.capabilities.invoke("lan-receiver:start", { preferredPort: null });
    await refresh();
  } catch (err) {
    await sdk.ui.notify(String(err), "error");
  }
});
document.getElementById("btnRefresh").addEventListener("click", refresh);
void refresh();
