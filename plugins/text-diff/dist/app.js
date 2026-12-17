import { initPluginSdk } from "./sdk.js";

const sdk = await initPluginSdk();
const applyTheme = (theme) => {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
};
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

document.getElementById("btnDiff").addEventListener("click", () => {
  const leftLines = document.getElementById("left").value.split("\n");
  const rightLines = document.getElementById("right").value.split("\n");
  const out = document.getElementById("out");
  out.innerHTML = "";
  const maxLen = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const l = leftLines[i];
    const r = rightLines[i];
    if (l === r) {
      const div = document.createElement("div");
      div.textContent = `  ${l ?? ""}`;
      out.appendChild(div);
    } else {
      if (l !== undefined) {
        const d1 = document.createElement("div");
        d1.className = "del";
        d1.textContent = `- ${l}`;
        out.appendChild(d1);
      }
      if (r !== undefined) {
        const d2 = document.createElement("div");
        d2.className = "add";
        d2.textContent = `+ ${r}`;
        out.appendChild(d2);
      }
    }
  }
});
