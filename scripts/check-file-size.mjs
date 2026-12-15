/**
 * 超大文件行数棘轮检查脚本（Baseline / Ratchet）。
 *
 * 规则（对应 AGENTS.md 第 7 条“单文件建议控制在 400 行以内”）：
 * - 新建源码文件不得超过 MAX_LINES（400 行）。
 * - 已记录在基线文件中的存量超长文件，允许维持或减少行数，严禁继续增长。
 * - 支持传入 `--update` 参数重新生成基线（仅在重构瘦身后收紧基线使用）。
 */
import fs from "node:fs";
import path from "node:path";

/** 单文件默认行数上限 */
const MAX_LINES = 400;
/** 项目根目录 */
const ROOT = process.cwd();
/** 基线文件路径 */
const BASELINE_PATH = path.join(ROOT, "scripts", "file-size-baseline.json");
/** 需要扫描的源码目录 */
const SCAN_DIRS = ["src", "src-tauri/src"];
/** 需要统计的源码扩展名 */
const EXTENSIONS = new Set([".ts", ".tsx", ".rs"]);

/**
 * 递归收集指定目录下的目标源码文件。
 * @param {string} dirAbs 绝对目录路径
 * @param {string[]} results 输出结果集合（相对路径，统一使用 POSIX 分隔符）
 */
function collectFiles(dirAbs, results) {
  if (!fs.existsSync(dirAbs)) return;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      // 跳过构建产物和依赖目录。
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === "dist") {
        continue;
      }
      collectFiles(fullPath, results);
      continue;
    }
    const ext = path.extname(entry.name);
    if (EXTENSIONS.has(ext)) {
      const rel = path.relative(ROOT, fullPath).replace(/\\/g, "/");
      results.push(rel);
    }
  }
}

/**
 * 统计文本文件行数。
 * @param {string} relPath 相对路径
 * @returns {number} 行数
 */
function countLines(relPath) {
  const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

/** 主执行入口 */
function main() {
  const isUpdate = process.argv.includes("--update");
  const files = [];
  for (const dir of SCAN_DIRS) {
    collectFiles(path.join(ROOT, dir), files);
  }
  files.sort();

  const currentOverLimit = {};
  for (const rel of files) {
    const lines = countLines(rel);
    if (lines > MAX_LINES) {
      currentOverLimit[rel] = lines;
    }
  }

  if (isUpdate) {
    const payload = {
      maxLines: MAX_LINES,
      note: "存量超长文件行数基线：仅允许减少，不允许增长；新增文件不得超过 maxLines。",
      files: currentOverLimit,
    };
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`[file-size] 已更新基线：${Object.keys(currentOverLimit).length} 个超 ${MAX_LINES} 行文件。`);
    return;
  }

  if (!fs.existsSync(BASELINE_PATH)) {
    console.error("[file-size] 未找到基线文件 scripts/file-size-baseline.json，请先运行 --update 生成。");
    process.exit(1);
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  const baselineFiles = baseline.files ?? {};
  const violations = [];
  const improvements = [];

  for (const [rel, lines] of Object.entries(currentOverLimit)) {
    if (!(rel in baselineFiles)) {
      violations.push(`新增超长文件: ${rel} (${lines} 行 > 上限 ${MAX_LINES} 行)`);
    } else if (lines > baselineFiles[rel]) {
      violations.push(`存量文件继续膨胀: ${rel} (${baselineFiles[rel]} → ${lines} 行)`);
    }
  }

  for (const [rel, prevLines] of Object.entries(baselineFiles)) {
    const nextLines = currentOverLimit[rel] ?? 0;
    if (nextLines < prevLines) {
      improvements.push(`${rel} (${prevLines} → ${nextLines === 0 ? `≤${MAX_LINES}` : nextLines} 行)`);
    }
  }

  if (improvements.length > 0) {
    console.log(`[file-size] 检测到 ${improvements.length} 个文件已瘦身，可运行 "pnpm lint:size:update" 收紧基线：`);
    for (const item of improvements.slice(0, 10)) {
      console.log(`  - ${item}`);
    }
  }

  if (violations.length > 0) {
    console.error(`[file-size] 检查未通过（共 ${violations.length} 处违规）：`);
    for (const v of violations) {
      console.error(`  ✗ ${v}`);
    }
    process.exit(1);
  }

  console.log(`[file-size] 通过（上限 ${MAX_LINES} 行，基线跟踪 ${Object.keys(baselineFiles).length} 个存量超长文件）。`);
}

main();
