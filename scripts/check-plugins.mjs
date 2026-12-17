/**
 * 插件规范静态检查脚本（对应 docs/plugin-development-guide.md 与 AGENTS.md 约束）：
 * 1. 校验 plugins/<name>/manifest.json 字段、权限白名单、networkDomains、cliBinaries、mcp 联动规则。
 * 2. 校验插件源码（src/）与产物（dist/）不直连 Tauri IPC、不导入宿主内部模块、不使用 CDN/内联脚本/eval。
 * 3. 校验代码实际调用的敏感 SDK 能力与 manifest.permissions 声明一致。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const PLUGINS_DIR = path.join(ROOT, "plugins");

const ALLOWED_PERMISSIONS = new Set([
  "storage",
  "clipboard:read",
  "clipboard:write",
  "dialog:open",
  "dialog:save",
  "workspace:read",
  "workspace:write",
  "network:http",
  "network:lan-receiver",
  "terminal:send",
  "cli:exec",
  "ai:provider"
]);

const ALLOWED_CATEGORIES = new Set(["dev-tool", "terminal", "network", "database"]);
const ALLOWED_MOUNT_TARGETS = new Set(["workspace-tab", "dock-right", "modal", "headless"]);
const FORBIDDEN_CLI_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
  "rundll32",
  "rundll32.exe",
  "regsvr32",
  "regsvr32.exe",
  "env",
  "sudo",
  "su"
]);

const errors = [];

function report(pluginName, message) {
  errors.push(`[plugin-lint] ${pluginName}: ${message}`);
}

function collectFiles(dir, exts) {
  const result = [];
  if (!fs.existsSync(dir)) return result;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      result.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => item.name.endsWith(ext))) {
      result.push(full);
    }
  }
  return result;
}

function validateManifest(pluginDir, pluginName, manifest) {
  // 1. 基础字段校验
  if (
    typeof manifest.id !== "string" ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(manifest.id) ||
    manifest.id.includes("..") ||
    manifest.id.startsWith("builtin.")
  ) {
    report(pluginName, `manifest.id 非法: ${String(manifest.id)}`);
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    report(pluginName, "manifest.name 不能为空");
  }
  if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    report(pluginName, `manifest.version 必须符合 SemVer 格式 (x.y.z): ${String(manifest.version)}`);
  }
  if (typeof manifest.apiVersion !== "string" || !manifest.apiVersion.includes("2.")) {
    report(pluginName, `manifest.apiVersion 必须兼容 v2（推荐 "^2.0.0"）: ${String(manifest.apiVersion)}`);
  }
  if (manifest.category && !ALLOWED_CATEGORIES.has(manifest.category)) {
    report(pluginName, `manifest.category 不在允许列表内: ${manifest.category}`);
  }
  if (Array.isArray(manifest.mountTargets)) {
    for (const target of manifest.mountTargets) {
      if (!ALLOWED_MOUNT_TARGETS.has(target)) {
        report(pluginName, `manifest.mountTargets 包含非法目标: ${target}`);
      }
    }
  }

  // 2. 入口文件校验
  const entry = manifest.entry || "dist/index.html";
  if (entry.startsWith("/") || entry.includes("..") || /^https?:\/\//i.test(entry)) {
    report(pluginName, `manifest.entry 必须为安全的包内相对路径: ${entry}`);
  } else if (!fs.existsSync(path.join(pluginDir, entry))) {
    report(pluginName, `manifest.entry 指向的文件不存在: ${entry}`);
  }

  // 3. 权限与白名单联动校验
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  for (const perm of permissions) {
    if (!ALLOWED_PERMISSIONS.has(perm)) {
      report(pluginName, `声明了未定义的权限: ${perm}`);
    }
  }
  const permSet = new Set(permissions);

  const networkDomains = Array.isArray(manifest.networkDomains) ? manifest.networkDomains : [];
  if (networkDomains.length > 0 && !permSet.has("network:http")) {
    report(pluginName, "声明了 networkDomains 但未在 permissions 中申请 network:http");
  }
  for (const domain of networkDomains) {
    if (
      typeof domain !== "string" ||
      domain.trim() === "*" ||
      domain.includes(";") ||
      /\s/.test(domain) ||
      !/^(https?|wss?):\/\//.test(domain)
    ) {
      report(pluginName, `非法 networkDomains 条目: ${String(domain)}`);
    }
  }

  const cliBinaries = Array.isArray(manifest.cliBinaries) ? manifest.cliBinaries : [];
  if (permSet.has("cli:exec") && cliBinaries.length === 0) {
    report(pluginName, "申请了 cli:exec 权限，必须在 manifest.cliBinaries 中声明允许调用的程序名");
  }
  if (!permSet.has("cli:exec") && cliBinaries.length > 0) {
    report(pluginName, "声明了 cliBinaries 但未在 permissions 中申请 cli:exec");
  }
  for (const bin of cliBinaries) {
    if (
      typeof bin !== "string" ||
      !bin.trim() ||
      bin.length > 64 ||
      bin.startsWith("-") ||
      bin.startsWith(".") ||
      bin.includes("/") ||
      bin.includes("\\") ||
      !/^[A-Za-z0-9._-]+$/.test(bin)
    ) {
      report(pluginName, `非法 cliBinaries 条目（仅允许纯程序名）: ${String(bin)}`);
    } else if (FORBIDDEN_CLI_BINARIES.has(bin.toLowerCase())) {
      report(pluginName, `禁止在 cliBinaries 中声明 Shell 或高危脚本解释器: ${bin}`);
    }
  }

  // 4. MCP 声明联动校验
  if (manifest.mcp) {
    const tools = Array.isArray(manifest.mcp.tools) ? manifest.mcp.tools : [];
    const resources = Array.isArray(manifest.mcp.resources) ? manifest.mcp.resources : [];
    if ((tools.length > 0 || resources.length > 0) && !permSet.has("ai:provider")) {
      report(pluginName, "声明了 mcp.tools/resources，必须在 permissions 中申请 ai:provider");
    }
    const seen = new Set();
    for (const tool of tools) {
      if (!tool?.name || !/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
        report(pluginName, `非法 MCP 工具名: ${String(tool?.name)}`);
      } else if (seen.has(tool.name)) {
        report(pluginName, `重复的 MCP 工具名: ${tool.name}`);
      } else {
        seen.add(tool.name);
      }
      if (typeof tool?.description !== "string" || !tool.description.trim()) {
        report(pluginName, `MCP 工具 ${String(tool?.name)} 缺少 description`);
      }
    }
  }

  return permSet;
}

function validatePluginFiles(pluginDir, pluginName, permSet) {
  // 禁止残留敏感/无关文件
  for (const forbidden of [".env", ".env.local", "node_modules"]) {
    if (fs.existsSync(path.join(pluginDir, forbidden))) {
      report(pluginName, `插件目录禁止包含 ${forbidden}`);
    }
  }

  // 1. HTML 离线与 CSP 合规检查
  const htmlFiles = collectFiles(pluginDir, [".html"]);
  for (const file of htmlFiles) {
    const rel = path.relative(pluginDir, file);
    const html = fs.readFileSync(file, "utf8");
    if (/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i.test(html)) {
      report(pluginName, `${rel} 禁止引用外部 HTTP/HTTPS CDN 脚本或样式`);
    }
    if (/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html)) {
      report(pluginName, `${rel} 禁止包含内联 <script> 代码块`);
    }
    if (/\son[a-z]+\s*=/i.test(html)) {
      report(pluginName, `${rel} 禁止使用内联事件处理器（如 onclick=）`);
    }
  }

  // 2. JS/TS 沙箱隔离与权限声明一致性检查
  const codeFiles = [
    ...collectFiles(path.join(pluginDir, "src"), [".js", ".ts", ".mjs"]),
    ...collectFiles(path.join(pluginDir, "dist"), [".js", ".mjs"])
  ];
  for (const file of codeFiles) {
    const rel = path.relative(pluginDir, file);
    const code = fs.readFileSync(file, "utf8");
    // 排除打包产物中 sst-sdk.js 自身或注释的干扰，仅检查明显的越权调用模式
    if (/from\s+["']@tauri-apps\/|__TAURI_INTERNALS__|window\.__TAURI__/.test(code)) {
      report(pluginName, `${rel} 禁止直连 Tauri IPC`);
    }
    if (/from\s+["'][^"']*(?:src\/store|src\/features|src\/api)\//.test(code)) {
      report(pluginName, `${rel} 禁止导入宿主内部模块`);
    }
    if (/\beval\s*\(|new\s+Function\s*\(/.test(code)) {
      report(pluginName, `${rel} 禁止使用 eval / new Function`);
    }

    // 权限一致性检查（仅检查源码目录，避免打包产物混入 SDK 内部字符串）
    if (rel.startsWith(`src${path.sep}`) || !fs.existsSync(path.join(pluginDir, "src"))) {
      if (/\bctx\.storage\./.test(code) && !permSet.has("storage")) {
        report(pluginName, `${rel} 调用了 ctx.storage 但 manifest.permissions 未声明 storage`);
      }
      if (/capabilities\.invoke\(\s*["']cli:/.test(code) && !permSet.has("cli:exec")) {
        report(pluginName, `${rel} 调用了 cli:* 能力但 manifest.permissions 未声明 cli:exec`);
      }
      if (/capabilities\.invoke\(\s*["']terminal:/.test(code) && !permSet.has("terminal:send")) {
        report(pluginName, `${rel} 调用了 terminal:* 能力但 manifest.permissions 未声明 terminal:send`);
      }
      if (/ctx\.mcp\.registerToolHandler/.test(code) && !permSet.has("ai:provider")) {
        report(pluginName, `${rel} 注册了 MCP 工具但 manifest.permissions 未声明 ai:provider`);
      }
    }
  }
}

if (fs.existsSync(PLUGINS_DIR)) {
  const dirs = fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "shared");

  for (const dir of dirs) {
    const pluginDir = path.join(PLUGINS_DIR, dir.name);
    const manifestPath = path.join(pluginDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      report(dir.name, "缺少 manifest.json");
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
      report(dir.name, `manifest.json 解析失败: ${err.message}`);
      continue;
    }
    const permSet = validateManifest(pluginDir, dir.name, manifest);
    validatePluginFiles(pluginDir, dir.name, permSet);
  }
}

if (errors.length > 0) {
  console.error(`发现 ${errors.length} 个插件规范违规：\n`);
  for (const err of errors) {
    console.error(`  ✗ ${err}`);
  }
  process.exit(1);
}

console.log("[plugin-lint] 通过（已校验所有外部插件 Manifest、权限一致性与沙箱安全红线）。");
