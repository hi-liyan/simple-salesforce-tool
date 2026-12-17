import { initPluginSdk } from "./sdk.js";

const sdk = await initPluginSdk();
const applyTheme = (theme) => {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
};
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

let items = [];
const listEl = document.getElementById("list");

function render() {
  listEl.innerHTML = "";
  items.forEach((item, idx) => {
    const card = document.createElement("div");
    card.className = "item";
    card.innerHTML = `<div class="item-head"><span></span><div style="display:flex;gap:6px;flex-wrap:wrap"><button data-act="insert">插入编辑器</button><button data-act="terminal">发至终端</button><button data-act="copy">复制</button><button data-act="del" style="color:#ef4444">删除</button></div></div><pre></pre>`;
    card.querySelector("span").textContent = item.title;
    card.querySelector("pre").textContent = item.cmd;
    card.querySelector('[data-act="insert"]').onclick = async () => {
      try {
        await sdk.workspace.insertTextToActiveEditor(item.cmd);
        await sdk.ui.notify("已插入命令到编辑器", "success");
      } catch (err) {
        await sdk.ui.notify(String(err), "error");
      }
    };
    card.querySelector('[data-act="terminal"]').onclick = async () => {
      try {
        await sdk.capabilities.invoke("terminal:fill-command", { command: item.cmd });
        await sdk.ui.notify("已填入底部终端", "success");
      } catch (err) {
        await sdk.ui.notify(String(err), "error");
      }
    };
    card.querySelector('[data-act="copy"]').onclick = async () => {
      try {
        await sdk.clipboard.writeText(item.cmd);
        await sdk.ui.notify("已复制到剪贴板", "success");
      } catch (err) {
        await sdk.ui.notify(String(err), "error");
      }
    };
    card.querySelector('[data-act="del"]').onclick = async () => {
      items.splice(idx, 1);
      await sdk.storage.set("commands", items);
      render();
    };
    listEl.appendChild(card);
  });
}

document.getElementById("btnAdd").onclick = async () => {
  const title = document.getElementById("title").value.trim();
  const cmd = document.getElementById("cmd").value.trim();
  if (!title || !cmd) return;
  items.unshift({ title, cmd });
  document.getElementById("title").value = "";
  document.getElementById("cmd").value = "";
  await sdk.storage.set("commands", items);
  render();
};

const saved = await sdk.storage.get("commands").catch(() => null);
if (Array.isArray(saved)) items = saved;
render();
