use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::services::skill_fs::{
    collect_relative_files, compute_dir_sha256, copy_dir_recursive, render_skill_md,
    resolve_safe_skill_file, split_frontmatter, validate_skill_id,
};
use crate::services::skill_templates;
use crate::storage::skill_repo::{SkillDeploymentRecord, SkillRecord, SkillRepo};
use crate::storage::Storage;

/// 目标 Agent 枚举值。
pub const TARGET_CODEX: &str = "codex";
pub const TARGET_GEMINI: &str = "gemini";

/// 部署状态视图（附带漂移检测结果）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDeploymentView {
    pub skill_id: String,
    pub target_agent: String,
    pub scope: String,
    pub workspace_path: String,
    pub target_path: String,
    pub deployed_hash: String,
    pub enabled: bool,
    pub synced_at: String,
    /// `synced` | `outdated` | `modified` | `missing`
    pub status: String,
}

/// 列表项视图：聚合 Skill 基础信息与各端部署状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillListItem {
    #[serde(flatten)]
    pub skill: SkillRecord,
    pub deployments: Vec<SkillDeploymentView>,
}

/// Skill 详情视图：含 `SKILL.md` 正文与目录内相对文件列表。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDetail {
    pub skill: SkillRecord,
    pub body: String,
    pub files: Vec<String>,
    pub deployments: Vec<SkillDeploymentView>,
}

/// 新增或编辑 Skill 请求载荷。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUpsertPayload {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub version: String,
    pub body: String,
}

/// 本机 Codex / Gemini 环境探测状态。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillAgentEnvStatus {
    pub codex_skills_dir: String,
    pub codex_dir_exists: bool,
    pub codex_skills_enabled: Option<bool>,
    pub gemini_skills_dir: String,
    pub gemini_dir_exists: bool,
    pub central_library_dir: String,
}

/// 本地 Skill 领域服务：托管 `{appDataDir}/skills/` 中央库并同步至 Codex / Gemini。
pub struct SkillService<'a> {
    repo: SkillRepo<'a>,
    library_root: PathBuf,
}

impl<'a> SkillService<'a> {
    /// 构建服务实例（`library_root` 为 `{appDataDir}/skills`）。
    pub fn new(storage: &'a Storage, library_root: PathBuf) -> Self {
        Self {
            repo: SkillRepo::new(storage),
            library_root,
        }
    }

    /// 获取当前用户主目录。
    fn home_dir() -> Result<PathBuf, AppError> {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .ok_or_else(|| AppError::Biz("无法定位当前用户主目录".to_string()))
    }

    /// 解析目标 Agent 部署目录。
    fn resolve_target_dir(
        skill_id: &str,
        target_agent: &str,
        scope: &str,
        workspace_path: &str,
    ) -> Result<PathBuf, AppError> {
        validate_skill_id(skill_id)?;
        let base = if scope == "workspace" {
            let ws = workspace_path.trim();
            if ws.is_empty() {
                return Err(AppError::Biz(
                    "工作区部署必须指定项目根目录路径".to_string(),
                ));
            }
            let ws_path = PathBuf::from(ws);
            if !ws_path.is_dir() {
                return Err(AppError::Biz(format!("项目目录不存在: {ws}")));
            }
            match target_agent {
                TARGET_CODEX => ws_path.join(".agents").join("skills"),
                TARGET_GEMINI => ws_path.join(".gemini").join("skills"),
                other => return Err(AppError::Biz(format!("不支持的目标 Agent: {other}"))),
            }
        } else {
            let home = Self::home_dir()?;
            match target_agent {
                TARGET_CODEX => home.join(".codex").join("skills"),
                TARGET_GEMINI => home.join(".gemini").join("skills"),
                other => return Err(AppError::Biz(format!("不支持的目标 Agent: {other}"))),
            }
        };
        Ok(base.join(skill_id))
    }

    /// 探测本机 Codex / Gemini Skill 目录与开关状态。
    pub fn check_agent_env(&self) -> Result<SkillAgentEnvStatus, AppError> {
        let home = Self::home_dir()?;
        let codex_dir = home.join(".codex").join("skills");
        let gemini_dir = home.join(".gemini").join("skills");
        let codex_skills_enabled = fs::read_to_string(home.join(".codex").join("config.toml"))
            .ok()
            .map(|raw| {
                raw.lines()
                    .map(str::trim)
                    .any(|l| l.replace(' ', "") == "skills=true")
            });
        Ok(SkillAgentEnvStatus {
            codex_skills_dir: codex_dir.to_string_lossy().to_string(),
            codex_dir_exists: codex_dir.is_dir(),
            codex_skills_enabled,
            gemini_skills_dir: gemini_dir.to_string_lossy().to_string(),
            gemini_dir_exists: gemini_dir.is_dir(),
            central_library_dir: self.library_root.to_string_lossy().to_string(),
        })
    }

    /// 列出全部本地 Skill 及部署状态（自动校准被外部 AI 直接修改的中央库文件哈希）。
    pub fn list_skills(&self) -> Result<Vec<SkillListItem>, AppError> {
        let mut skills = self.repo.list_skills()?;
        for skill in &mut skills {
            let dir = PathBuf::from(&skill.source_path);
            if !dir.is_dir() {
                continue;
            }
            if let Ok(live_hash) = compute_dir_sha256(&dir) {
                if live_hash != skill.content_hash {
                    // 外部 AI 更新了中央库文件：刷新内容哈希、frontmatter 描述与更新时间。
                    let (desc, _) = split_frontmatter(
                        &fs::read_to_string(dir.join("SKILL.md")).unwrap_or_default(),
                    );
                    skill.content_hash = live_hash;
                    if !desc.is_empty() {
                        skill.description = desc;
                    }
                    skill.updated_at = Utc::now().to_rfc3339();
                    let _ = self.repo.upsert_skill(skill);
                }
            }
        }
        let hash_map: BTreeMap<String, String> = skills
            .iter()
            .map(|s| (s.id.clone(), s.content_hash.clone()))
            .collect();
        let mut dep_map: BTreeMap<String, Vec<SkillDeploymentView>> = BTreeMap::new();
        for dep in self.repo.list_deployments()? {
            let expected = hash_map
                .get(&dep.skill_id)
                .map(String::as_str)
                .unwrap_or("");
            let view = build_deployment_view(dep, expected);
            dep_map.entry(view.skill_id.clone()).or_default().push(view);
        }
        Ok(skills
            .into_iter()
            .map(|skill| {
                let deployments = dep_map.remove(&skill.id).unwrap_or_default();
                SkillListItem { skill, deployments }
            })
            .collect())
    }

    /// 读取单个 Skill 的详情、正文与文件清单。
    pub fn get_skill_detail(&self, skill_id: &str) -> Result<SkillDetail, AppError> {
        validate_skill_id(skill_id)?;
        let skill = self
            .repo
            .get_skill(skill_id)?
            .ok_or_else(|| AppError::Biz(format!("Skill 不存在: {skill_id}")))?;
        let dir = PathBuf::from(&skill.source_path);
        let (_, body) =
            split_frontmatter(&fs::read_to_string(dir.join("SKILL.md")).unwrap_or_default());
        let mut files = Vec::new();
        if dir.is_dir() {
            collect_relative_files(&dir, &dir, &mut files)?;
        }
        files.sort();
        let deployments = self
            .repo
            .list_deployments()?
            .into_iter()
            .filter(|d| d.skill_id == skill_id)
            .map(|d| build_deployment_view(d, &skill.content_hash))
            .collect();
        Ok(SkillDetail {
            skill,
            body,
            files,
            deployments,
        })
    }

    /// 新增或更新中央库中的 Skill，并重新计算内容哈希。
    pub fn upsert_skill(&self, payload: SkillUpsertPayload) -> Result<SkillRecord, AppError> {
        let id = payload.id.trim().to_lowercase();
        validate_skill_id(&id)?;
        let description = payload.description.trim();
        if description.is_empty() {
            return Err(AppError::Biz(
                "Skill description 不能为空（用于触发匹配）".to_string(),
            ));
        }
        let dir = self.library_root.join(&id);
        fs::create_dir_all(&dir)?;
        let name = if payload.name.trim().is_empty() {
            id.clone()
        } else {
            payload.name.trim().to_string()
        };
        fs::write(
            dir.join("SKILL.md"),
            render_skill_md(&name, description, &payload.body).as_bytes(),
        )?;
        let content_hash = compute_dir_sha256(&dir)?;
        let now = Utc::now().to_rfc3339();
        let created_at = self
            .repo
            .get_skill(&id)?
            .map(|item| item.created_at)
            .unwrap_or_else(|| now.clone());
        let record = SkillRecord {
            id,
            name,
            description: description.to_string(),
            category: if payload.category.trim().is_empty() {
                "general".to_string()
            } else {
                payload.category.trim().to_string()
            },
            version: if payload.version.trim().is_empty() {
                "1.0.0".to_string()
            } else {
                payload.version.trim().to_string()
            },
            source_path: dir.to_string_lossy().to_string(),
            content_hash,
            created_at,
            updated_at: now,
        };
        self.repo.upsert_skill(&record)?;
        Ok(record)
    }

    /// 读取 Skill 目录内的指定相对路径文本文件。
    pub fn read_skill_file(&self, skill_id: &str, rel_path: &str) -> Result<String, AppError> {
        Ok(fs::read_to_string(resolve_safe_skill_file(
            &self.library_root,
            skill_id,
            rel_path,
        )?)?)
    }

    /// 保存 Skill 目录内的指定相对路径文本文件并刷新哈希。
    pub fn save_skill_file(
        &self,
        skill_id: &str,
        rel_path: &str,
        content: &str,
    ) -> Result<String, AppError> {
        let target = resolve_safe_skill_file(&self.library_root, skill_id, rel_path)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&target, content.as_bytes())?;
        let mut skill = self
            .repo
            .get_skill(skill_id)?
            .ok_or_else(|| AppError::Biz(format!("Skill 不存在: {skill_id}")))?;
        let hash = compute_dir_sha256(Path::new(&skill.source_path))?;
        skill.content_hash = hash.clone();
        skill.updated_at = Utc::now().to_rfc3339();
        self.repo.upsert_skill(&skill)?;
        Ok(hash)
    }

    /// 删除中央库 Skill（可选是否同时清理各端部署目录）。
    pub fn delete_skill(&self, skill_id: &str, remove_deployments: bool) -> Result<(), AppError> {
        validate_skill_id(skill_id)?;
        if remove_deployments {
            for dep in self.repo.list_deployments()? {
                if dep.skill_id == skill_id && Path::new(&dep.target_path).is_dir() {
                    let _ = fs::remove_dir_all(&dep.target_path);
                }
            }
        }
        let dir = self.library_root.join(skill_id);
        if dir.is_dir() {
            fs::remove_dir_all(&dir)?;
        }
        self.repo.delete_skill(skill_id)
    }

    /// 将指定 Skill 同步复制到 Codex 或 Gemini 目标目录。
    pub fn sync_deployment(
        &self,
        skill_id: &str,
        target_agent: &str,
        scope: &str,
        workspace_path: &str,
    ) -> Result<SkillDeploymentView, AppError> {
        let skill = self
            .repo
            .get_skill(skill_id)?
            .ok_or_else(|| AppError::Biz(format!("Skill 不存在: {skill_id}")))?;
        let source_dir = PathBuf::from(&skill.source_path);
        if !source_dir.is_dir() {
            return Err(AppError::Biz(format!(
                "中央库目录不存在: {}",
                skill.source_path
            )));
        }
        let target_dir = Self::resolve_target_dir(skill_id, target_agent, scope, workspace_path)?;
        if target_dir.is_dir() {
            fs::remove_dir_all(&target_dir)?;
        }
        copy_dir_recursive(&source_dir, &target_dir)?;
        let record = SkillDeploymentRecord {
            skill_id: skill_id.to_string(),
            target_agent: target_agent.to_string(),
            scope: scope.to_string(),
            workspace_path: workspace_path.trim().to_string(),
            target_path: target_dir.to_string_lossy().to_string(),
            deployed_hash: compute_dir_sha256(&target_dir)?,
            enabled: true,
            synced_at: Utc::now().to_rfc3339(),
        };
        self.repo.upsert_deployment(&record)?;
        Ok(build_deployment_view(record, &skill.content_hash))
    }

    /// 仅移除目标 Agent 的部署目录及记录，不删中央库。
    pub fn remove_deployment(
        &self,
        skill_id: &str,
        target_agent: &str,
        scope: &str,
        workspace_path: &str,
    ) -> Result<(), AppError> {
        let target_dir = Self::resolve_target_dir(skill_id, target_agent, scope, workspace_path)?;
        if target_dir.is_dir() {
            fs::remove_dir_all(&target_dir)?;
        }
        self.repo
            .delete_deployment(skill_id, target_agent, scope, workspace_path.trim())
    }

    /// 一键生成标杆模板 `engineering-lint-gates`。
    pub fn seed_lint_template(&self) -> Result<SkillRecord, AppError> {
        let record = self.upsert_skill(SkillUpsertPayload {
            id: skill_templates::LINT_GATES_SKILL_ID.to_string(),
            name: skill_templates::LINT_GATES_SKILL_ID.to_string(),
            description: "在任意语言/架构项目中按四层硬门槛标准（语言Lint、依赖边界、AST红线、行数棘轮）审计并落地工程 Lint 门禁。".to_string(),
            category: "engineering".to_string(),
            version: "1.0.0".to_string(),
            body: skill_templates::LINT_GATES_SKILL_BODY.to_string(),
        })?;
        self.save_skill_file(
            &record.id,
            "references/frontend-ts-react.md",
            skill_templates::LINT_GATES_REF_TS,
        )?;
        self.save_skill_file(
            &record.id,
            "references/rust.md",
            skill_templates::LINT_GATES_REF_RUST,
        )?;
        self.repo
            .get_skill(&record.id)?
            .ok_or_else(|| AppError::Biz("模板创建后读取失败".to_string()))
    }

    /// 扫描本机 `~/.codex/skills` 与 `~/.gemini/skills`，导入尚未收录的 Skill。
    pub fn import_from_agents(&self) -> Result<usize, AppError> {
        let home = Self::home_dir()?;
        let mut imported = 0usize;
        for (agent, root) in [
            (TARGET_CODEX, home.join(".codex").join("skills")),
            (TARGET_GEMINI, home.join(".gemini").join("skills")),
        ] {
            if !root.is_dir() {
                continue;
            }
            for entry in fs::read_dir(&root)?.flatten() {
                let path = entry.path();
                if !path.is_dir() || !path.join("SKILL.md").is_file() {
                    continue;
                }
                let id = entry.file_name().to_string_lossy().to_lowercase();
                if validate_skill_id(&id).is_err() || self.repo.get_skill(&id)?.is_some() {
                    continue;
                }
                let dst = self.library_root.join(&id);
                copy_dir_recursive(&path, &dst)?;
                let (desc, _) = split_frontmatter(
                    &fs::read_to_string(dst.join("SKILL.md")).unwrap_or_default(),
                );
                let hash = compute_dir_sha256(&dst)?;
                let now = Utc::now().to_rfc3339();
                self.repo.upsert_skill(&SkillRecord {
                    id: id.clone(),
                    name: id.clone(),
                    description: if desc.is_empty() {
                        format!("从 {agent} 导入")
                    } else {
                        desc
                    },
                    category: "imported".to_string(),
                    version: "1.0.0".to_string(),
                    source_path: dst.to_string_lossy().to_string(),
                    content_hash: hash.clone(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                })?;
                self.repo.upsert_deployment(&SkillDeploymentRecord {
                    skill_id: id,
                    target_agent: agent.to_string(),
                    scope: "global".to_string(),
                    workspace_path: String::new(),
                    target_path: path.to_string_lossy().to_string(),
                    deployed_hash: hash,
                    enabled: true,
                    synced_at: now,
                })?;
                imported += 1;
            }
        }
        Ok(imported)
    }
}

/// 计算部署漂移状态。
fn build_deployment_view(dep: SkillDeploymentRecord, source_hash: &str) -> SkillDeploymentView {
    let target = Path::new(&dep.target_path);
    let status = if !target.is_dir() {
        "missing"
    } else if let Ok(current_hash) = compute_dir_sha256(target) {
        if current_hash != dep.deployed_hash {
            "modified"
        } else if dep.deployed_hash != source_hash {
            "outdated"
        } else {
            "synced"
        }
    } else {
        "missing"
    };
    SkillDeploymentView {
        skill_id: dep.skill_id,
        target_agent: dep.target_agent,
        scope: dep.scope,
        workspace_path: dep.workspace_path,
        target_path: dep.target_path,
        deployed_hash: dep.deployed_hash,
        enabled: dep.enabled,
        synced_at: dep.synced_at,
        status: status.to_string(),
    }
}
