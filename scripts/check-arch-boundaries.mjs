/**
 * 前后端目录职责与分层依赖硬门槛检查脚本。
 *
 * 对应 docs/directory-architecture.md 与 AGENTS.md 目录职责规范：
 * 1. 顶层目录白名单：禁止在 src/ 与 src-tauri/src/ 下随意新建未规划的野目录。
 * 2. 后端 Rust 分层依赖方向：通过扫描 `use crate::...` 阻止下层反向依赖上层，
 *    并禁止 commands/ 直接依赖 rusqlite。
 * 3. 后端文件命名规范：commands/ 应为 *_commands.rs，storage/ 新业务文件应为 *_repo.rs。
 * 4. 冻结历史遗留目录：src-tauri/src/providers/ 与 src/queries/ 禁止继续新增文件。
 *
 * 说明：对当前已存在的存量问题输出 warning（便于渐进重构），对新增违规直接返回 error 阻断。
 */
import fs from "node:fs";
import path from "node:path";

/** 项目根目录 */
const ROOT = process.cwd();

/** 前端 src/ 允许的一级目录白名单 */
const ALLOWED_FRONTEND_DIRS = new Set([
  "api",
  "components",
  "drivers",
  "features",
  "layouts",
  "pages",
  "plugins",
  "queries",
  "store",
  "styles",
  "types",
  "utils",
]);

/** 后端 src-tauri/src/ 允许的一级目录白名单 */
const ALLOWED_BACKEND_DIRS = new Set([
  "ai",
  "aws",
  "commands",
  "drivers",
  "mcp",
  "modules",
  "providers",
  "services",
  "storage",
]);

/** 后端根目录允许的既有基础文件（禁止继续往根目录平铺业务文件） */
const ALLOWED_BACKEND_ROOT_FILES = new Set([
  "app_state.rs",
  "command_storage.rs",
  "error.rs",
  "lan_file_receiver.rs",
  "llm.rs",
  "main.rs",
  "models.rs",
  "salesforce.rs",
  "sf_cli.rs",
  "terminal.rs",
]);

/** 冻结的历史遗留目录：不允许继续新增文件 */
const FROZEN_LEGACY_FILES = new Map([
  ["src/queries", new Set(["salesforce.ts"])],
  ["src-tauri/src/providers", new Set(["mod.rs", "salesforce_provider.rs"])],
]);

/** storage/ 下允许的非 *_repo.rs 基础设施文件 */
const STORAGE_INFRA_FILES = new Set([
  "mod.rs",
  "bootstrap.rs",
  "migrations.rs",
  "pragma.rs",
  "schema.rs",
  "secret_crypto.rs",
  "tx.rs",
]);

/** commands/ 下允许的非 *_commands.rs 辅助文件 */
const COMMANDS_INFRA_FILES = new Set(["mod.rs", "common.rs"]);

/** Rust 分层禁止依赖规则：[所在目录前缀, 禁止引用的 crate 模块正则, 说明] */
const RUST_LAYER_RULES = [
  {
    layer: "src-tauri/src/storage/",
    pattern: /^\s*use\s+crate::(commands|services|drivers|ai)\b/,
    message: "storage 层禁止反向依赖 commands/services/drivers/ai。",
    severity: "error",
  },
  {
    layer: "src-tauri/src/drivers/",
    pattern: /^\s*use\s+crate::(commands|services)\b/,
    message: "drivers 层禁止反向依赖 commands/services。",
    severity: "warn",
  },
  {
    layer: "src-tauri/src/services/",
    pattern: /^\s*use\s+crate::commands\b/,
    message: "services 层禁止反向依赖 commands。",
    severity: "error",
  },
  {
    layer: "src-tauri/src/modules/",
    pattern: /^\s*use\s+crate::commands\b/,
    message: "modules 层禁止反向依赖 commands。",
    severity: "error",
  },
  {
    layer: "src-tauri/src/ai/",
    pattern: /^\s*use\s+crate::commands\b/,
    message: "ai 层禁止反向依赖 commands。",
    severity: "error",
  },
  {
    layer: "src-tauri/src/commands/",
    pattern: /^\s*use\s+rusqlite\b/,
    message: "commands 层禁止直接依赖 rusqlite，请下沉至 storage/*_repo.rs 与 services/。",
    severity: "error",
  },
];

/**
 * 递归收集指定目录下的 Rust 源文件。
 * @param {string} dirAbs 绝对目录路径
 * @param {string[]} results 输出结果列表（相对路径）
 */
function collectRustFiles(dirAbs, results) {
  if (!fs.existsSync(dirAbs)) return;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const fullPath = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      collectRustFiles(fullPath, results);
    } else if (entry.isFile() && entry.name.endsWith(".rs")) {
      results.push(path.relative(ROOT, fullPath).replace(/\\/g, "/"));
    }
  }
}

/**
 * 校验一级目录白名单。
 * @param {string} baseRel 相对根目录
 * @param {Set<string>} allowed 允许的目录名集合
 * @param {string[]} errors 错误收集器
 */
function checkTopLevelDirs(baseRel, allowed, errors) {
  const baseAbs = path.join(ROOT, baseRel);
  if (!fs.existsSync(baseAbs)) return;
  for (const entry of fs.readdirSync(baseAbs, { withFileTypes: true })) {
    if (entry.isDirectory() && !allowed.has(entry.name)) {
      errors.push(
        `未授权目录: ${baseRel}/${entry.name}（请参考 docs/directory-architecture.md 归位，或先更新白名单评审）`,
      );
    }
  }
}

/** 主执行入口 */
function main() {
  const errors = [];
  const warnings = [];

  // 1. 检查前后端顶层目录白名单。
  checkTopLevelDirs("src", ALLOWED_FRONTEND_DIRS, errors);
  checkTopLevelDirs("src-tauri/src", ALLOWED_BACKEND_DIRS, errors);

  // 2. 禁止继续在后端根目录平铺新增业务文件。
  const backendRootAbs = path.join(ROOT, "src-tauri/src");
  if (fs.existsSync(backendRootAbs)) {
    for (const entry of fs.readdirSync(backendRootAbs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".rs") && !ALLOWED_BACKEND_ROOT_FILES.has(entry.name)) {
        errors.push(
          `后端根目录禁止新增平铺文件: src-tauri/src/${entry.name}（请按职责放入 commands/、services/、drivers/、storage/ 或 modules/）`,
        );
      }
    }
  }

  // 3. 冻结历史遗留目录，禁止继续新增文件。
  for (const [legacyDirRel, allowedFiles] of FROZEN_LEGACY_FILES.entries()) {
    const legacyDirAbs = path.join(ROOT, legacyDirRel);
    if (!fs.existsSync(legacyDirAbs)) continue;
    for (const entry of fs.readdirSync(legacyDirAbs, { withFileTypes: true })) {
      if (entry.isFile() && !allowedFiles.has(entry.name)) {
        errors.push(`历史遗留目录已冻结，禁止新增文件: ${legacyDirRel}/${entry.name}`);
      }
    }
  }

  // 4. 检查后端文件命名规范。
  const storageDir = path.join(ROOT, "src-tauri/src/storage");
  if (fs.existsSync(storageDir)) {
    for (const entry of fs.readdirSync(storageDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.endsWith(".rs") &&
        !STORAGE_INFRA_FILES.has(entry.name) &&
        !entry.name.endsWith("_repo.rs")
      ) {
        errors.push(`storage/ 命名规范违规: src-tauri/src/storage/${entry.name}（业务仓储必须以 *_repo.rs 结尾）`);
      }
    }
  }

  const commandsDir = path.join(ROOT, "src-tauri/src/commands");
  if (fs.existsSync(commandsDir)) {
    for (const entry of fs.readdirSync(commandsDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.endsWith(".rs") &&
        !COMMANDS_INFRA_FILES.has(entry.name) &&
        !entry.name.endsWith("_commands.rs")
      ) {
        errors.push(
          `commands/ 命名规范违规: src-tauri/src/commands/${entry.name}（命令文件必须以 *_commands.rs 结尾）`,
        );
      }
    }
  }

  // 5. 扫描 Rust 分层依赖方向。
  const rustFiles = [];
  collectRustFiles(backendRootAbs, rustFiles);
  for (const rel of rustFiles) {
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
    for (const rule of RUST_LAYER_RULES) {
      if (!rel.startsWith(rule.layer)) continue;
      lines.forEach((line, idx) => {
        if (rule.pattern.test(line)) {
          const msg = `${rel}:${idx + 1} ${rule.message} -> ${line.trim()}`;
          if (rule.severity === "error") {
            errors.push(msg);
          } else {
            warnings.push(msg);
          }
        }
      });
    }
  }

  if (warnings.length > 0) {
    console.log(`[arch-dirs] 检测到 ${warnings.length} 条存量分层警告：`);
    for (const w of warnings) {
      console.log(`  ! ${w}`);
    }
  }

  if (errors.length > 0) {
    console.error(`[arch-dirs] 检查未通过（共 ${errors.length} 处违规）：`);
    for (const e of errors) {
      console.error(`  ✗ ${e}`);
    }
    process.exit(1);
  }

  console.log(`[arch-dirs] 通过（已校验前后端顶层目录白名单、冻结目录、命名规范与 Rust 分层依赖）。`);
}

main();
