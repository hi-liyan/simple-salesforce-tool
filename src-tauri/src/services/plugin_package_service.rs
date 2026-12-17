use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::error::AppError;
use crate::storage::{
    plugin_repo::{self, InstalledPluginRecord},
    Storage,
};

/// 宿主当前支持的插件 API 主版本（SemVer）。
pub const HOST_PLUGIN_API_VERSION: &str = "2.0.0";
/// 压缩包最大允许条目数（防 Zip Bomb）。
const MAX_ZIP_ENTRIES: usize = 2000;
/// 单个解压文件最大字节数（20 MiB）。
const MAX_SINGLE_FILE_BYTES: u64 = 20 * 1024 * 1024;
/// 插件包解压后总字节数上限（100 MiB）。
const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 100 * 1024 * 1024;

/// 宿主允许声明的标准插件权限白名单。
pub const ALLOWED_PLUGIN_PERMISSIONS: &[&str] = &[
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
    "ai:provider",
];

/// 允许的插件挂载目标白名单。
pub const ALLOWED_MOUNT_TARGETS: &[&str] = &["workspace-tab", "dock-right", "modal", "headless"];

/// 插件声明的类 MCP 工具定义（对应 `manifest.json` 的 `mcp.tools[]`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcpToolDecl {
    /// 工具唯一名（仅允许 `[a-zA-Z0-9_-]`，在当前插件内唯一）。
    pub name: String,
    /// 工具展示标题。
    #[serde(default)]
    pub title: String,
    /// 供 AI 模型理解的工具能力描述。
    pub description: String,
    /// 是否为只读工具（默认 true）。
    #[serde(default = "default_true")]
    pub read_only: bool,
    /// 是否需要用户二次确认后才允许 AI 执行（默认 false）。
    #[serde(default)]
    pub requires_confirmation: bool,
    /// JSON Schema 参数定义。
    #[serde(default = "default_empty_object_schema")]
    pub input_schema: serde_json::Value,
}

/// 插件声明的类 MCP 只读资源定义（对应 `manifest.json` 的 `mcp.resources[]`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcpResourceDecl {
    /// 资源 URI（如 `plugin://com.example.tool/status`）。
    pub uri: String,
    /// 资源名称。
    pub name: String,
    /// 资源描述。
    #[serde(default)]
    pub description: String,
    /// 资源 MIME 类型。
    #[serde(default = "default_json_mime")]
    pub mime_type: String,
}

/// 插件类 MCP 能力声明节点。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcpManifest {
    /// 暴露给 AI 助手的工具列表。
    #[serde(default)]
    pub tools: Vec<PluginMcpToolDecl>,
    /// 暴露给 AI 助手的只读资源列表。
    #[serde(default)]
    pub resources: Vec<PluginMcpResourceDecl>,
}

/// 外部插件包标准清单结构（对应 `.sstplugin` 内的 `manifest.json` v2.0）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginManifest {
    /// 全局唯一插件 ID（仅允许小写字母、数字、点号、中划线、下划线）。
    pub id: String,
    /// 插件显示名称。
    pub name: String,
    /// 插件版本号（SemVer）。
    pub version: String,
    /// 声明兼容的宿主插件 API 版本（如 `"^2.0.0"`）。
    #[serde(default = "default_api_version")]
    pub api_version: String,
    /// 插件简短说明。
    #[serde(default)]
    pub description: String,
    /// 插件作者（可选）。
    #[serde(default)]
    pub author: String,
    /// 插件分类（dev-tool / terminal / network / database）。
    #[serde(default = "default_category")]
    pub category: String,
    /// 挂载目标（workspace-tab / dock-right / modal / headless）。
    #[serde(default = "default_mount_targets")]
    pub mount_targets: Vec<String>,
    /// 是否允许在中央工作区同时打开多个 Tab 实例（默认 false）。
    #[serde(default)]
    pub allow_multiple_tabs: bool,
    /// 申请的权限清单。
    #[serde(default)]
    pub permissions: Vec<String>,
    /// 声明访问的外部网络域名白名单（仅在授予 `network:http` 时生效）。
    #[serde(default)]
    pub network_domains: Vec<String>,
    /// 声明允许通过 `cli:exec` 调用的本地可执行程序白名单（仅允许纯程序名）。
    #[serde(default)]
    pub cli_binaries: Vec<String>,
    /// 插件入口 HTML 相对路径（默认 `dist/index.html`）。
    #[serde(default = "default_entry")]
    pub entry: String,
    /// 插件图标相对路径（可选，如 `icon.svg`）。
    #[serde(default)]
    pub icon: Option<String>,
    /// 插件启动参数 JSON Schema（可选，供 AI 助手自动适配第三方插件传参）。
    #[serde(default)]
    pub launch_params_schema: Option<serde_json::Value>,
    /// 类 MCP 能力声明（可选）。
    #[serde(default)]
    pub mcp: Option<PluginMcpManifest>,
}

/// 已启用插件暴露给 AI 的扁平化 MCP 工具描述（供 `agent_loop` 与前端桥接使用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredPluginMcpTool {
    /// 所属插件 ID。
    pub plugin_id: String,
    /// 所属插件名称。
    pub plugin_name: String,
    /// 插件原始工具名。
    pub tool_name: String,
    /// 工具展示标题。
    pub title: String,
    /// 工具描述。
    pub description: String,
    /// 是否只读。
    pub read_only: bool,
    /// 是否需要人工确认。
    pub requires_confirmation: bool,
    /// JSON Schema 参数定义。
    pub input_schema: serde_json::Value,
}

/// 插件静态资源读取响应（含 MIME 与安全 CSP 头）。
#[derive(Debug, Clone)]
pub struct PluginAssetResponse {
    /// 文件原始字节。
    pub bytes: Vec<u8>,
    /// Content-Type MIME 字符串。
    pub mime: String,
    /// 基于插件权限动态生成的 Content-Security-Policy。
    pub csp: String,
}

fn default_true() -> bool {
    true
}

fn default_empty_object_schema() -> serde_json::Value {
    serde_json::json!({ "type": "object", "properties": {} })
}

fn default_json_mime() -> String {
    "application/json".to_string()
}

fn default_api_version() -> String {
    "^2.0.0".to_string()
}

fn default_category() -> String {
    "dev-tool".to_string()
}

fn default_mount_targets() -> Vec<String> {
    vec!["workspace-tab".to_string()]
}

fn default_entry() -> String {
    "dist/index.html".to_string()
}

/// 预览解析 `.sstplugin` 插件包返回结果：供前端弹窗确认权限后再安装。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPackageInspection {
    /// 解析后的清单。
    pub manifest: ExternalPluginManifest,
    /// 插件包 SHA-256 校验值。
    pub package_sha256: String,
    /// 文件总大小（字节）。
    pub package_size_bytes: u64,
    /// 是否覆盖已安装的旧版本。
    pub is_upgrade: bool,
    /// 若已安装，返回旧版本号。
    pub previous_version: Option<String>,
    /// 若已安装，返回旧版本已批准的权限列表（用于升级权限增量对比）。
    pub previous_granted_permissions: Option<Vec<String>>,
}

/// 外部插件包管理服务：负责 `.sstplugin` 校验、防 ZipBomb 解压、落盘安装、启停、卸载与安全资源读取。
pub struct PluginPackageService<'a> {
    /// 数据库存储入口。
    storage: &'a Storage,
    /// 插件安装根目录（通常为 `{app_data_dir}/plugins`）。
    plugins_root: PathBuf,
}

impl<'a> PluginPackageService<'a> {
    /// 创建插件包管理服务。
    pub fn new(storage: &'a Storage, plugins_root: PathBuf) -> Self {
        Self {
            storage,
            plugins_root,
        }
    }

    /// 校验并预览 `.sstplugin` 压缩包（不落盘），提取 `manifest.json` 供用户审批权限。
    pub fn inspect_package_bytes(&self, bytes: &[u8]) -> Result<PluginPackageInspection, AppError> {
        let package_sha256 = compute_sha256_hex(bytes);
        let package_size_bytes = bytes.len() as u64;
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| AppError::Biz(format!("无法读取 .sstplugin 压缩包: {e}")))?;

        let manifest_raw = read_zip_entry_text(&mut archive, "manifest.json")?;
        let manifest: ExternalPluginManifest = serde_json::from_str(&manifest_raw)
            .map_err(|e| AppError::Biz(format!("manifest.json 解析失败: {e}")))?;
        validate_manifest(&manifest, &mut archive)?;

        let existing = self
            .storage
            .read(|conn| plugin_repo::get_installed_plugin(conn, &manifest.id))?;
        let previous_version = existing.as_ref().map(|item| item.version.clone());
        let previous_granted_permissions = existing
            .as_ref()
            .and_then(|item| serde_json::from_str::<Vec<String>>(&item.granted_permissions).ok());

        Ok(PluginPackageInspection {
            manifest,
            package_sha256,
            package_size_bytes,
            is_upgrade: existing.is_some(),
            previous_version,
            previous_granted_permissions,
        })
    }

    /// 安装或升级 `.sstplugin` 插件包到 `{plugins_root}/{plugin_id}/` 并写入 SQLite。
    /// 若传入 `approved_permissions`，则仅授予用户在声明范围内实际批准的权限；升级时保留原有启用状态。
    pub fn install_package_bytes(
        &self,
        bytes: &[u8],
        approved_permissions: Option<Vec<String>>,
    ) -> Result<InstalledPluginRecord, AppError> {
        let inspection = self.inspect_package_bytes(bytes)?;
        let manifest = &inspection.manifest;

        fs::create_dir_all(&self.plugins_root)
            .map_err(|e| AppError::Biz(format!("创建插件根目录失败: {e}")))?;

        let target_dir = resolve_plugin_install_dir(&self.plugins_root, &manifest.id)?;
        let staging_dir =
            self.plugins_root
                .join(format!(".staging-{}-{}", manifest.id, uuid::Uuid::new_v4()));
        let backup_dir =
            self.plugins_root
                .join(format!(".backup-{}-{}", manifest.id, uuid::Uuid::new_v4()));

        fs::create_dir_all(&staging_dir)
            .map_err(|e| AppError::Biz(format!("创建插件暂存目录失败: {e}")))?;

        let extract_result = self.extract_zip_safely(bytes, &staging_dir);
        if let Err(err) = extract_result {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }

        // 行内注释：原子备份旧目录后再替换，若替换失败则回滚旧版，防止升级失败丢失插件。
        let had_existing_dir = target_dir.exists();
        if had_existing_dir {
            if let Err(err) = fs::rename(&target_dir, &backup_dir) {
                let _ = fs::remove_dir_all(&staging_dir);
                return Err(AppError::Biz(format!("备份旧版插件目录失败: {err}")));
            }
        }
        if let Err(err) = fs::rename(&staging_dir, &target_dir) {
            if had_existing_dir && backup_dir.exists() {
                let _ = fs::rename(&backup_dir, &target_dir);
            }
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(AppError::Biz(format!("落盘插件目录失败: {err}")));
        }
        if had_existing_dir && backup_dir.exists() {
            let _ = fs::remove_dir_all(&backup_dir);
        }

        let existing_record = self
            .storage
            .read(|conn| plugin_repo::get_installed_plugin(conn, &manifest.id))?;
        let preserved_enabled = existing_record
            .as_ref()
            .map(|item| item.enabled)
            .unwrap_or(true);

        // 行内注释：仅允许在 manifest.permissions 声明范围内授予用户实际批准的权限。
        let declared_set: HashSet<&str> = manifest.permissions.iter().map(String::as_str).collect();
        let final_permissions: Vec<String> = match approved_permissions {
            Some(approved) => approved
                .into_iter()
                .filter(|perm| declared_set.contains(perm.as_str()))
                .collect(),
            None => manifest.permissions.clone(),
        };

        let now = Utc::now().to_rfc3339();
        let manifest_json = serde_json::to_string(manifest)
            .map_err(|e| AppError::Biz(format!("序列化 manifest 失败: {e}")))?;
        let granted_permissions = serde_json::to_string(&final_permissions)
            .map_err(|e| AppError::Biz(format!("序列化权限失败: {e}")))?;

        let record = InstalledPluginRecord {
            plugin_id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            api_version: manifest.api_version.clone(),
            description: manifest.description.clone(),
            category: manifest.category.clone(),
            manifest_json,
            install_dir: target_dir.to_string_lossy().to_string(),
            enabled: preserved_enabled,
            granted_permissions,
            package_sha256: inspection.package_sha256,
            installed_at: now.clone(),
            updated_at: now,
        };

        self.storage
            .write_tx(|tx| plugin_repo::upsert_installed_plugin(tx, &record))?;

        Ok(record)
    }

    /// 安全解压 ZIP 内容至暂存目录，严格限制条目数、单文件体积与总解压体积（防 Zip Bomb & ZipSlip）。
    fn extract_zip_safely(&self, bytes: &[u8], staging_dir: &Path) -> Result<(), AppError> {
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| AppError::Biz(format!("读取插件包失败: {e}")))?;

        if archive.len() > MAX_ZIP_ENTRIES {
            return Err(AppError::Biz(format!(
                "插件包文件数量过多（上限 {MAX_ZIP_ENTRIES}）"
            )));
        }

        let mut total_written: u64 = 0;
        for index in 0..archive.len() {
            let file = archive
                .by_index(index)
                .map_err(|e| AppError::Biz(format!("读取压缩条目失败: {e}")))?;
            let rel_path = sanitize_zip_entry_path(file.name())?;
            let out_path = staging_dir.join(&rel_path);

            if file.is_dir() {
                fs::create_dir_all(&out_path)
                    .map_err(|e| AppError::Biz(format!("创建插件子目录失败: {e}")))?;
                continue;
            }

            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| AppError::Biz(format!("创建插件父目录失败: {e}")))?;
            }

            let mut out_file = File::create(&out_path)
                .map_err(|e| AppError::Biz(format!("写入插件文件失败: {e}")))?;
            // 行内注释：使用 take(MAX_SINGLE_FILE_BYTES + 1) 真实计量读取字节数，防止伪造 ZIP 头部大小。
            let mut limited = file.take(MAX_SINGLE_FILE_BYTES + 1);
            let copied = std::io::copy(&mut limited, &mut out_file)
                .map_err(|e| AppError::Biz(format!("解压插件内容失败: {e}")))?;

            if copied > MAX_SINGLE_FILE_BYTES {
                return Err(AppError::Biz(format!(
                    "插件单文件体积超限（最大 {} MB）: {}",
                    MAX_SINGLE_FILE_BYTES / (1024 * 1024),
                    rel_path.display()
                )));
            }
            total_written = total_written.saturating_add(copied);
            if total_written > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(AppError::Biz(format!(
                    "插件解压后总体积超限（最大 {} MB）",
                    MAX_TOTAL_UNCOMPRESSED_BYTES / (1024 * 1024)
                )));
            }
        }
        Ok(())
    }

    /// 从本地文件路径预览 `.sstplugin` 插件包。
    #[allow(dead_code)]
    pub fn inspect_package_file(
        &self,
        package_path: &str,
    ) -> Result<PluginPackageInspection, AppError> {
        let bytes = fs::read(package_path)
            .map_err(|e| AppError::Biz(format!("读取插件包文件失败: {e}")))?;
        self.inspect_package_bytes(&bytes)
    }

    /// 从本地文件路径安装 `.sstplugin` 插件包。
    pub fn install_package_file(
        &self,
        package_path: &str,
        approved_permissions: Option<Vec<String>>,
    ) -> Result<InstalledPluginRecord, AppError> {
        let bytes = fs::read(package_path)
            .map_err(|e| AppError::Biz(format!("读取插件包文件失败: {e}")))?;
        self.install_package_bytes(&bytes, approved_permissions)
    }

    /// 列出全部已安装的外部插件。
    pub fn list_installed(&self) -> Result<Vec<InstalledPluginRecord>, AppError> {
        self.storage.read(plugin_repo::list_installed_plugins)
    }

    /// 列出所有已启用且授予 `ai:provider` 权限的插件 MCP 工具。
    pub fn list_enabled_mcp_tools(&self) -> Result<Vec<RegisteredPluginMcpTool>, AppError> {
        let records = self.list_installed()?;
        let mut tools = Vec::new();
        for record in records {
            if !record.enabled {
                continue;
            }
            let granted: Vec<String> =
                serde_json::from_str(&record.granted_permissions).unwrap_or_default();
            if !granted.iter().any(|p| p == "ai:provider") {
                continue;
            }
            let Ok(manifest) =
                serde_json::from_str::<ExternalPluginManifest>(&record.manifest_json)
            else {
                continue;
            };
            let Some(mcp) = manifest.mcp else {
                continue;
            };
            for tool in mcp.tools {
                tools.push(RegisteredPluginMcpTool {
                    plugin_id: record.plugin_id.clone(),
                    plugin_name: record.name.clone(),
                    tool_name: tool.name,
                    title: tool.title,
                    description: tool.description,
                    read_only: tool.read_only,
                    requires_confirmation: tool.requires_confirmation,
                    input_schema: tool.input_schema,
                });
            }
        }
        Ok(tools)
    }

    /// 切换外部插件启用状态。
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> Result<(), AppError> {
        self.storage
            .write_tx(|tx| plugin_repo::set_installed_plugin_enabled(tx, plugin_id, enabled))
    }

    /// 卸载外部插件并清理安装目录；`keep_data` 为 `false` 时同步清理隔离 KV 数据。
    pub fn uninstall(&self, plugin_id: &str, keep_data: bool) -> Result<(), AppError> {
        validate_plugin_id(plugin_id)?;
        let existing = self
            .storage
            .read(|conn| plugin_repo::get_installed_plugin(conn, plugin_id))?;
        if let Some(record) = existing {
            if self.plugins_root.exists() {
                if let Ok(expected_dir) =
                    resolve_plugin_install_dir(&self.plugins_root, &record.plugin_id)
                {
                    if expected_dir.exists() {
                        let _ = fs::remove_dir_all(&expected_dir);
                    }
                }
            }
        }
        self.storage
            .write_tx(|tx| plugin_repo::delete_installed_plugin(tx, plugin_id, keep_data))
    }

    /// 安全解析并读取 `plugin://<plugin-id>/<asset-path>` 对应的本地文件字节、MIME 与动态 CSP。
    pub fn read_plugin_asset_with_policy(
        &self,
        plugin_id: &str,
        asset_rel_path: &str,
    ) -> Result<PluginAssetResponse, AppError> {
        validate_plugin_id(plugin_id)?;
        let record = self
            .storage
            .read(|conn| plugin_repo::get_installed_plugin(conn, plugin_id))?
            .ok_or_else(|| AppError::Biz(format!("未找到已安装插件: {plugin_id}")))?;
        if !record.enabled {
            return Err(AppError::Biz(format!("插件已禁用: {plugin_id}")));
        }

        let clean_rel = sanitize_zip_entry_path(asset_rel_path)?;
        let root_dir = PathBuf::from(&record.install_dir)
            .canonicalize()
            .map_err(|e| AppError::Biz(format!("插件目录不可访问: {e}")))?;
        let target_path = root_dir
            .join(&clean_rel)
            .canonicalize()
            .map_err(|_| AppError::Biz(format!("插件资源不存在: {asset_rel_path}")))?;

        if !target_path.starts_with(&root_dir) {
            return Err(AppError::Biz("禁止访问插件安装目录之外的资源".to_string()));
        }

        let bytes =
            fs::read(&target_path).map_err(|e| AppError::Biz(format!("读取插件资源失败: {e}")))?;
        let mime = mime_guess::from_path(&target_path)
            .first_or_octet_stream()
            .essence_str()
            .to_string();

        let granted: Vec<String> =
            serde_json::from_str(&record.granted_permissions).unwrap_or_default();
        let network_domains: Vec<String> =
            serde_json::from_str::<ExternalPluginManifest>(&record.manifest_json)
                .map(|m| m.network_domains)
                .unwrap_or_default();
        let csp = build_plugin_csp(&granted, &network_domains);

        Ok(PluginAssetResponse { bytes, mime, csp })
    }
}

/// 根据插件已授予权限与白名单域名动态构造严格 CSP 响应头。
pub fn build_plugin_csp(granted_permissions: &[String], network_domains: &[String]) -> String {
    let has_network = granted_permissions.iter().any(|p| p == "network:http");
    let connect_src = if !has_network {
        "'none'".to_string()
    } else if network_domains.is_empty() {
        "https: http: wss: ws:".to_string()
    } else {
        network_domains.join(" ")
    };

    format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src {connect_src}; object-src 'none'; frame-ancestors http://127.0.0.1:* http://localhost:* https://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost; base-uri 'none';"
    )
}

/// 校验插件 ID 合法性（禁止空格、斜杠、空段、`..`、隐藏前缀及目录穿越语义）。
pub fn validate_plugin_id(plugin_id: &str) -> Result<(), AppError> {
    let trimmed = plugin_id.trim();
    let valid_chars = trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_'));
    let valid_boundaries = trimmed
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && trimmed
            .chars()
            .last()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    if trimmed.is_empty()
        || !valid_chars
        || !valid_boundaries
        || trimmed.contains("..")
        || trimmed.starts_with("builtin.")
    {
        return Err(AppError::Biz(format!(
            "非法插件 ID（需以小写字母或数字起止，不可包含 '..' 或使用 builtin. 前缀）: {plugin_id}"
        )));
    }
    Ok(())
}

/// 严格解析插件安装目录并验证其直接位于 `plugins_root` 之下。
fn resolve_plugin_install_dir(plugins_root: &Path, plugin_id: &str) -> Result<PathBuf, AppError> {
    validate_plugin_id(plugin_id)?;
    let root_canonical = plugins_root
        .canonicalize()
        .map_err(|e| AppError::Biz(format!("插件根目录不可访问: {e}")))?;
    let target_dir = root_canonical.join(plugin_id);
    if target_dir.parent() != Some(root_canonical.as_path())
        || target_dir.file_name().and_then(|n| n.to_str()) != Some(plugin_id)
    {
        return Err(AppError::Biz(format!(
            "非法插件安装路径（超出插件根目录边界）: {plugin_id}"
        )));
    }
    Ok(target_dir)
}

/// 解析三段式 SemVer 数字元组 `(major, minor, patch)`。
fn parse_semver_tuple(raw: &str) -> Result<(u64, u64, u64), AppError> {
    let clean = raw.split('-').next().unwrap_or(raw).trim();
    let mut parts = clean.split('.');
    let major = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| AppError::Biz(format!("非法版本号格式: {raw}")))?;
    let minor = match parts.next() {
        None | Some("x") | Some("*") => 0,
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| AppError::Biz(format!("非法版本号格式: {raw}")))?,
    };
    let patch = match parts.next() {
        None | Some("x") | Some("*") => 0,
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| AppError::Biz(format!("非法版本号格式: {raw}")))?,
    };
    if parts.next().is_some() {
        return Err(AppError::Biz(format!("非法版本号格式: {raw}")));
    }
    Ok((major, minor, patch))
}

/// 校验插件 API 版本兼容性（基于宿主版本 `2.0.0` 执行完整 SemVer 范围校验）。
fn validate_api_version(raw_api_version: &str) -> Result<(), AppError> {
    let trimmed = raw_api_version.trim();
    if trimmed.is_empty() {
        return Err(AppError::Biz("manifest.apiVersion 不能为空".to_string()));
    }
    let host = parse_semver_tuple(HOST_PLUGIN_API_VERSION)?;

    let compatible = if let Some(rest) = trimmed.strip_prefix(">=") {
        let req = parse_semver_tuple(rest)?;
        host >= req
    } else if let Some(rest) = trimmed.strip_prefix('^') {
        let req = parse_semver_tuple(rest)?;
        req.0 == host.0 && host >= req
    } else if let Some(rest) = trimmed.strip_prefix('~') {
        let req = parse_semver_tuple(rest)?;
        req.0 == host.0 && req.1 == host.1 && host >= req
    } else if trimmed.ends_with(".x") || trimmed.ends_with(".*") {
        let req = parse_semver_tuple(trimmed)?;
        req.0 == host.0
    } else {
        let req = parse_semver_tuple(trimmed)?;
        req.0 == host.0 && host >= req
    };

    if !compatible {
        return Err(AppError::Biz(format!(
            "插件 apiVersion ({raw_api_version}) 与当前宿主版本 ({HOST_PLUGIN_API_VERSION}) 不兼容"
        )));
    }
    Ok(())
}

/// 校验网络域名白名单项，防止 CSP 注入字符（分号、换行、空格、通配符 `*`）。
fn validate_network_domains(domains: &[String]) -> Result<(), AppError> {
    for domain in domains {
        let trimmed = domain.trim();
        if trimmed.is_empty()
            || trimmed == "*"
            || trimmed.contains(';')
            || trimmed.contains(char::is_whitespace)
            || !(trimmed.starts_with("https://")
                || trimmed.starts_with("http://")
                || trimmed.starts_with("wss://")
                || trimmed.starts_with("ws://"))
        {
            return Err(AppError::Biz(format!(
                "非法 networkDomains 条目（需为明确协议前缀的完整源地址）: {domain}"
            )));
        }
    }
    Ok(())
}

/// 禁止通过 `cli:exec` 直接声明的 Shell 与通用脚本宿主程序名（全小写匹配）。
const FORBIDDEN_CLI_BINARIES: &[&str] = &[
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
    "su",
];

/// 校验单个受控 CLI 可执行程序名：仅允许纯程序名，禁止路径穿越、空格与 Shell 解释器。
pub(crate) fn validate_cli_binary_name(raw: &str) -> Result<(), AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(AppError::Biz(format!("非法 cliBinaries 条目长度: {raw}")));
    }
    if trimmed.starts_with('-')
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(AppError::Biz(format!(
            "非法 cliBinaries 条目（仅允许纯程序名，禁止路径与特殊字符）: {raw}"
        )));
    }
    let lower = trimmed.to_ascii_lowercase();
    if FORBIDDEN_CLI_BINARIES.contains(&lower.as_str()) {
        return Err(AppError::Biz(format!(
            "禁止在 cliBinaries 中声明 Shell 或高危脚本解释器: {raw}"
        )));
    }
    Ok(())
}

/// 校验 `cli:exec` 权限与 `cliBinaries` 白名单的一致性。
fn validate_cli_binaries(permissions: &[String], cli_binaries: &[String]) -> Result<(), AppError> {
    let has_cli_exec = permissions.iter().any(|p| p == "cli:exec");
    if has_cli_exec && cli_binaries.is_empty() {
        return Err(AppError::Biz(
            "声明了 cli:exec 权限的插件必须在 manifest.cliBinaries 中明确声明允许调用的程序名"
                .to_string(),
        ));
    }
    for binary in cli_binaries {
        validate_cli_binary_name(binary)?;
    }
    Ok(())
}

/// 校验 `manifest.json` 必填字段、权限枚举、MCP 工具声明与入口文件存在性。
fn validate_manifest(
    manifest: &ExternalPluginManifest,
    archive: &mut ZipArchive<Cursor<&[u8]>>,
) -> Result<(), AppError> {
    validate_plugin_id(&manifest.id)?;
    if manifest.name.trim().is_empty() {
        return Err(AppError::Biz("manifest.name 不能为空".to_string()));
    }
    if manifest.version.trim().is_empty() {
        return Err(AppError::Biz("manifest.version 不能为空".to_string()));
    }
    validate_api_version(&manifest.api_version)?;

    for target in &manifest.mount_targets {
        if !ALLOWED_MOUNT_TARGETS.contains(&target.as_str()) {
            return Err(AppError::Biz(format!("不支持的挂载目标: {target}")));
        }
    }
    for perm in &manifest.permissions {
        if !ALLOWED_PLUGIN_PERMISSIONS.contains(&perm.as_str()) {
            return Err(AppError::Biz(format!("声明了未定义的插件权限: {perm}")));
        }
    }
    validate_network_domains(&manifest.network_domains)?;
    validate_cli_binaries(&manifest.permissions, &manifest.cli_binaries)?;

    if let Some(schema) = &manifest.launch_params_schema {
        if !schema.is_object() {
            return Err(AppError::Biz(
                "manifest.launchParamsSchema 必须为合法的 JSON Schema 对象".to_string(),
            ));
        }
    }

    if let Some(mcp) = &manifest.mcp {
        if (!mcp.tools.is_empty() || !mcp.resources.is_empty())
            && !manifest.permissions.iter().any(|p| p == "ai:provider")
        {
            return Err(AppError::Biz(
                "声明了 mcp.tools/resources 的插件必须同时在 permissions 中申请 ai:provider 权限"
                    .to_string(),
            ));
        }
        let mut seen_tools = HashSet::new();
        for tool in &mcp.tools {
            if tool.name.trim().is_empty()
                || !tool
                    .name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                return Err(AppError::Biz(format!(
                    "非法 MCP 工具名（仅允许字母、数字、下划线与中划线）: {}",
                    tool.name
                )));
            }
            if !seen_tools.insert(tool.name.as_str()) {
                return Err(AppError::Biz(format!("重复的 MCP 工具名: {}", tool.name)));
            }
            if tool.description.trim().is_empty() {
                return Err(AppError::Biz(format!(
                    "MCP 工具 {} 缺少 description 描述",
                    tool.name
                )));
            }
        }
    }

    let clean_entry = sanitize_zip_entry_path(&manifest.entry)?;
    let entry_key = clean_entry.to_string_lossy().replace('\\', "/");
    if archive.by_name(&entry_key).is_err() {
        return Err(AppError::Biz(format!("插件包缺少入口文件: {entry_key}")));
    }
    Ok(())
}

/// 清洗并校验压缩包内部路径，严防 ZipSlip。
fn sanitize_zip_entry_path(raw: &str) -> Result<PathBuf, AppError> {
    let normalized = raw.trim().trim_start_matches('/');
    if normalized.is_empty() {
        return Err(AppError::Biz("插件资源路径不能为空".to_string()));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(normalized).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => {
                return Err(AppError::Biz(format!("检测到非法插件资源路径: {raw}")));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(AppError::Biz(format!("非法插件资源路径: {raw}")));
    }
    Ok(out)
}

/// 读取压缩包内指定 UTF-8 文本文件（限 2MB 防异常大 manifest）。
fn read_zip_entry_text(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    name: &str,
) -> Result<String, AppError> {
    let entry = archive
        .by_name(name)
        .map_err(|_| AppError::Biz(format!("插件包缺少必需文件: {name}")))?;
    let mut buf = String::new();
    entry
        .take(2 * 1024 * 1024)
        .read_to_string(&mut buf)
        .map_err(|e| AppError::Biz(format!("读取 {name} 失败: {e}")))?;
    Ok(buf)
}

/// 计算字节流的 SHA-256 十六进制摘要。
fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::{build_plugin_csp, validate_api_version, validate_plugin_id, PluginPackageService};
    use crate::storage::Storage;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn build_sample_sstplugin_bytes(id: &str, version: &str) -> Vec<u8> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = SimpleFileOptions::default();
            zip.start_file("manifest.json", options).unwrap();
            let manifest = serde_json::json!({
                "id": id,
                "name": "示例外部插件",
                "version": version,
                "apiVersion": "^2.0.0",
                "description": "测试专用格式插件包安装",
                "category": "dev-tool",
                "mountTargets": ["workspace-tab"],
                "allowMultipleTabs": true,
                "permissions": ["storage", "workspace:read", "ai:provider"],
                "entry": "dist/index.html",
                "mcp": {
                    "tools": [{
                        "name": "echo_test",
                        "title": "回显测试",
                        "description": "用于测试 MCP 工具注册",
                        "readOnly": true,
                        "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } } }
                    }]
                }
            });
            zip.write_all(manifest.to_string().as_bytes()).unwrap();

            zip.start_file("dist/index.html", options).unwrap();
            zip.write_all(b"<html><body>Hello Plugin</body></html>")
                .unwrap();
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn builds_offline_and_domain_restricted_csp() {
        let offline = build_plugin_csp(&["storage".to_string()], &[]);
        assert!(offline.contains("connect-src 'none'"));
        assert!(offline.contains("script-src 'self' 'wasm-unsafe-eval'"));
        assert!(offline.contains("worker-src 'self' blob:"));
        assert!(!offline.contains("frame-ancestors 'none'"));
        assert!(offline.contains("http://tauri.localhost"));

        let scoped = build_plugin_csp(
            &["network:http".to_string()],
            &["https://api.example.com".to_string()],
        );
        assert!(scoped.contains("connect-src https://api.example.com"));
    }

    #[test]
    fn inspects_installs_filters_permissions_lists_mcp_and_uninstalls() {
        let storage = Storage::open_test().unwrap();
        let root = std::env::temp_dir().join(format!("sstplugin-test-{}", uuid::Uuid::new_v4()));
        let service = PluginPackageService::new(&storage, root.clone());

        let pkg_v1 = build_sample_sstplugin_bytes("com.example.demo", "1.0.0");
        let inspection = service.inspect_package_bytes(&pkg_v1).unwrap();
        assert_eq!(inspection.manifest.id, "com.example.demo");
        assert!(!inspection.is_upgrade);

        // 仅批准 storage 与 ai:provider，拒绝 workspace:read，并传入未声明的非法权限
        let installed = service
            .install_package_bytes(
                &pkg_v1,
                Some(vec![
                    "storage".to_string(),
                    "ai:provider".to_string(),
                    "network:http".to_string(),
                ]),
            )
            .unwrap();
        assert_eq!(installed.version, "1.0.0");
        assert!(installed.granted_permissions.contains("storage"));
        assert!(!installed.granted_permissions.contains("network:http"));
        assert!(!installed.granted_permissions.contains("workspace:read"));

        let mcp_tools = service.list_enabled_mcp_tools().unwrap();
        assert_eq!(mcp_tools.len(), 1);
        assert_eq!(mcp_tools[0].tool_name, "echo_test");

        let asset = service
            .read_plugin_asset_with_policy("com.example.demo", "dist/index.html")
            .unwrap();
        assert!(String::from_utf8_lossy(&asset.bytes).contains("Hello Plugin"));
        assert_eq!(asset.mime, "text/html");
        assert!(asset.csp.contains("connect-src 'none'"));

        service.set_enabled("com.example.demo", false).unwrap();
        assert!(service
            .read_plugin_asset_with_policy("com.example.demo", "dist/index.html")
            .is_err());
        assert!(service.list_enabled_mcp_tools().unwrap().is_empty());

        service.uninstall("com.example.demo", false).unwrap();
        assert!(service.list_installed().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_directory_traversal_plugin_ids_and_incompatible_api_versions() {
        assert!(validate_plugin_id("..").is_err());
        assert!(validate_plugin_id(".").is_err());
        assert!(validate_plugin_id(".hidden").is_err());
        assert!(validate_plugin_id("a..b").is_err());
        assert!(validate_plugin_id("builtin.demo").is_err());
        assert!(validate_plugin_id("com.datastudio.qr-code").is_ok());

        assert!(validate_api_version("^2.0.0").is_ok());
        assert!(validate_api_version(">=2.0.0").is_ok());
        assert!(validate_api_version("2.x").is_ok());
        assert!(validate_api_version("^2.1.0").is_err());
        assert!(validate_api_version(">=2.0.1").is_err());
        assert!(validate_api_version("^3.0.0").is_err());
        assert!(validate_api_version("^1.0.0").is_err());
    }
}
