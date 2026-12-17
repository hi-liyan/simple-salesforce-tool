import { initPluginSdk } from "./sdk.js";

function encodeUnicode(str) {
  return Array.from(str)
    .map((ch) => {
      const code = ch.codePointAt(0);
      if (code <= 0x7f) return ch;
      if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
      const hi = Math.floor((code - 0x10000) / 0x400) + 0xd800;
      const lo = ((code - 0x10000) % 0x400) + 0xdc00;
      return `\\u${hi.toString(16)}\\u${lo.toString(16)}`;
    })
    .join("");
}

function decodeUnicode(str) {
  return str.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const sdk = await initPluginSdk();
const applyTheme = (theme) => {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
};
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

sdk.mcp.registerToolHandler("unicode_convert", async (args) => {
  const text = String(args.text || "");
  const mode = args.mode === "decode" ? "decode" : "encode";
  return { result: mode === "decode" ? decodeUnicode(text) : encodeUnicode(text) };
});

document.getElementById("btnEncode").addEventListener("click", () => {
  document.getElementById("output").value = encodeUnicode(document.getElementById("input").value);
});
document.getElementById("btnDecode").addEventListener("click", () => {
  document.getElementById("output").value = decodeUnicode(document.getElementById("input").value);
});
document.getElementById("btnCopy").addEventListener("click", async () => {
  const val = document.getElementById("output").value;
  if (!val) return;
  await sdk.clipboard.writeText(val);
  await sdk.ui.notify("已复制转换结果", "success");
});
