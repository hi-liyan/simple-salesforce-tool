import { initPluginSdk } from "./sdk.js";

function computeJsonDiff(a, b, prefix = "$", diffs = []) {
  if (Object.is(a, b)) return diffs;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    diffs.push({ path: prefix, type: "changed", before: a, after: b });
    return diffs;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const nextPath = Array.isArray(a) ? `${prefix}[${key}]` : `${prefix}.${key}`;
    if (!(key in a)) diffs.push({ path: nextPath, type: "added", value: b[key] });
    else if (!(key in b)) diffs.push({ path: nextPath, type: "removed", value: a[key] });
    else computeJsonDiff(a[key], b[key], nextPath, diffs);
  }
  return diffs;
}

const sdk = await initPluginSdk();
const applyTheme = (theme) => {
  document.documentElement.setAttribute("data-mode", theme?.mode === "dark" ? "dark" : "light");
};
applyTheme(sdk.initialTheme);
sdk.theme.onChange(applyTheme);

sdk.mcp.registerToolHandler("diff_json", async (args) => {
  const left = JSON.parse(String(args.leftJson || "{}"));
  const right = JSON.parse(String(args.rightJson || "{}"));
  const diffs = computeJsonDiff(left, right);
  return { totalDiffs: diffs.length, diffs };
});

document.getElementById("btnCompare").addEventListener("click", () => {
  try {
    const left = JSON.parse(document.getElementById("left").value || "{}");
    const right = JSON.parse(document.getElementById("right").value || "{}");
    const diffs = computeJsonDiff(left, right);
    document.getElementById("summary").textContent = `共发现 ${diffs.length} 处差异`;
    document.getElementById("result").textContent =
      diffs.length === 0 ? "结构完全一致" : JSON.stringify(diffs, null, 2);
  } catch (err) {
    document.getElementById("summary").textContent = `解析失败: ${err.message}`;
  }
});
