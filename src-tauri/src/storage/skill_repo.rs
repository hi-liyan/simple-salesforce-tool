use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::storage::Storage;

/// V7 迁移建表 DDL：创建本地 Skill 中央库表与多端部署记录表。
pub const CREATE_SKILLS_TABLES_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    version TEXT NOT NULL DEFAULT '1.0.0',
    source_path TEXT NOT NULL,
    content_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_deployments (
    skill_id TEXT NOT NULL,
    target_agent TEXT NOT NULL,
    scope TEXT NOT NULL,
    workspace_path TEXT NOT NULL DEFAULT '',
    target_path TEXT NOT NULL,
    deployed_hash TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    synced_at TEXT NOT NULL,
    PRIMARY KEY(skill_id, target_agent, scope, workspace_path),
    FOREIGN KEY(skill_id) REFERENCES skills(id) ON DELETE CASCADE
);
"#;

/// 本地 Skill 库索引记录（对应 `skills` 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRecord {
    /// Skill 全局唯一标识（同时作为目录名，仅允许小写字母、数字、连字符）。
    pub id: String,
    /// Skill 显示名称（对应 `SKILL.md` frontmatter `name`）。
    pub name: String,
    /// Skill 触发描述（对应 `SKILL.md` frontmatter `description`）。
    pub description: String,
    /// 分类标签（如 `engineering`、`lint`、`workflow`）。
    pub category: String,
    /// 语义化版本号。
    pub version: String,
    /// 中央受托管目录绝对路径（`{appDataDir}/skills/<id>`）。
    pub source_path: String,
    /// 目录内容 SHA-256 哈希，用于判断部署漂移。
    pub content_hash: String,
    /// 创建时间（RFC3339）。
    pub created_at: String,
    /// 最后更新时间（RFC3339）。
    pub updated_at: String,
}

/// Skill 目标 Agent 部署记录（对应 `skill_deployments` 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDeploymentRecord {
    /// 关联的 Skill ID。
    pub skill_id: String,
    /// 目标 Agent 类型（`codex` 或 `gemini`）。
    pub target_agent: String,
    /// 部署作用域（`global` 或 `workspace`）。
    pub scope: String,
    /// 工作区根目录路径（`global` 时为空字符串）。
    pub workspace_path: String,
    /// 实际部署的目标目录绝对路径。
    pub target_path: String,
    /// 部署时的内容 SHA-256 哈希。
    pub deployed_hash: String,
    /// 是否启用。
    pub enabled: bool,
    /// 最近同步时间（RFC3339）。
    pub synced_at: String,
}

/// Skill SQLite 仓储封装：所有持久化操作收口于此，避免上层接触裸连接。
pub struct SkillRepo<'a> {
    /// 共享读写分离存储实例。
    storage: &'a Storage,
}

impl<'a> SkillRepo<'a> {
    /// 构建仓储实例。
    pub fn new(storage: &'a Storage) -> Self {
        Self { storage }
    }

    /// 按更新时间倒序查询全部本地 Skill 记录。
    pub fn list_skills(&self) -> Result<Vec<SkillRecord>, AppError> {
        self.storage.read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, description, category, version, source_path, content_hash, created_at, updated_at
                 FROM skills
                 ORDER BY updated_at DESC, id ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(SkillRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    category: row.get(3)?,
                    version: row.get(4)?,
                    source_path: row.get(5)?,
                    content_hash: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
    }

    /// 按 ID 查询单条 Skill 记录。
    pub fn get_skill(&self, id: &str) -> Result<Option<SkillRecord>, AppError> {
        self.storage.read(|conn| {
            conn.query_row(
                "SELECT id, name, description, category, version, source_path, content_hash, created_at, updated_at
                 FROM skills
                 WHERE id = ?1",
                params![id],
                |row| {
                    Ok(SkillRecord {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        description: row.get(2)?,
                        category: row.get(3)?,
                        version: row.get(4)?,
                        source_path: row.get(5)?,
                        content_hash: row.get(6)?,
                        created_at: row.get(7)?,
                        updated_at: row.get(8)?,
                    })
                },
            )
            .optional()
            .map_err(AppError::from)
        })
    }

    /// 新增或更新 Skill 索引记录。
    pub fn upsert_skill(&self, record: &SkillRecord) -> Result<(), AppError> {
        self.storage.write_tx_retry(|tx| {
            tx.execute(
                "INSERT INTO skills (
                    id, name, description, category, version, source_path, content_hash, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    description = excluded.description,
                    category = excluded.category,
                    version = excluded.version,
                    source_path = excluded.source_path,
                    content_hash = excluded.content_hash,
                    updated_at = excluded.updated_at",
                params![
                    record.id,
                    record.name,
                    record.description,
                    record.category,
                    record.version,
                    record.source_path,
                    record.content_hash,
                    record.created_at,
                    record.updated_at,
                ],
            )?;
            Ok(())
        })
    }

    /// 删除指定 Skill 索引记录（外键级联删除其部署记录）。
    pub fn delete_skill(&self, id: &str) -> Result<(), AppError> {
        self.storage.write_tx_retry(|tx| {
            tx.execute("DELETE FROM skills WHERE id = ?1", params![id])?;
            Ok(())
        })
    }

    /// 查询全部部署记录。
    pub fn list_deployments(&self) -> Result<Vec<SkillDeploymentRecord>, AppError> {
        self.storage.read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT skill_id, target_agent, scope, workspace_path, target_path, deployed_hash, enabled, synced_at
                 FROM skill_deployments
                 ORDER BY skill_id ASC, target_agent ASC, scope ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                let enabled_int: i64 = row.get(6)?;
                Ok(SkillDeploymentRecord {
                    skill_id: row.get(0)?,
                    target_agent: row.get(1)?,
                    scope: row.get(2)?,
                    workspace_path: row.get(3)?,
                    target_path: row.get(4)?,
                    deployed_hash: row.get(5)?,
                    enabled: enabled_int != 0,
                    synced_at: row.get(7)?,
                })
            })?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
    }

    /// 新增或更新部署记录。
    pub fn upsert_deployment(&self, record: &SkillDeploymentRecord) -> Result<(), AppError> {
        self.storage.write_tx_retry(|tx| {
            tx.execute(
                "INSERT INTO skill_deployments (
                    skill_id, target_agent, scope, workspace_path, target_path, deployed_hash, enabled, synced_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(skill_id, target_agent, scope, workspace_path) DO UPDATE SET
                    target_path = excluded.target_path,
                    deployed_hash = excluded.deployed_hash,
                    enabled = excluded.enabled,
                    synced_at = excluded.synced_at",
                params![
                    record.skill_id,
                    record.target_agent,
                    record.scope,
                    record.workspace_path,
                    record.target_path,
                    record.deployed_hash,
                    if record.enabled { 1i64 } else { 0i64 },
                    record.synced_at,
                ],
            )?;
            Ok(())
        })
    }

    /// 删除指定目标的部署记录。
    pub fn delete_deployment(
        &self,
        skill_id: &str,
        target_agent: &str,
        scope: &str,
        workspace_path: &str,
    ) -> Result<(), AppError> {
        self.storage.write_tx_retry(|tx| {
            tx.execute(
                "DELETE FROM skill_deployments
                 WHERE skill_id = ?1 AND target_agent = ?2 AND scope = ?3 AND workspace_path = ?4",
                params![skill_id, target_agent, scope, workspace_path],
            )?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_and_deployment_crud_works() {
        let storage = Storage::open_test().unwrap();
        let repo = SkillRepo::new(&storage);
        let now = "2026-12-15T00:00:00Z".to_string();
        let skill = SkillRecord {
            id: "engineering-lint-gates".to_string(),
            name: "engineering-lint-gates".to_string(),
            description: "通用四层 Lint 改造标准".to_string(),
            category: "engineering".to_string(),
            version: "1.0.0".to_string(),
            source_path: "/tmp/skills/engineering-lint-gates".to_string(),
            content_hash: "abc123".to_string(),
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        repo.upsert_skill(&skill).unwrap();
        assert_eq!(repo.list_skills().unwrap().len(), 1);

        let dep = SkillDeploymentRecord {
            skill_id: skill.id.clone(),
            target_agent: "codex".to_string(),
            scope: "global".to_string(),
            workspace_path: String::new(),
            target_path: "/tmp/.codex/skills/engineering-lint-gates".to_string(),
            deployed_hash: "abc123".to_string(),
            enabled: true,
            synced_at: now,
        };
        repo.upsert_deployment(&dep).unwrap();
        assert_eq!(repo.list_deployments().unwrap().len(), 1);

        // 验证删除 skill 时级联清理部署记录。
        repo.delete_skill(&skill.id).unwrap();
        assert!(repo.list_skills().unwrap().is_empty());
        assert!(repo.list_deployments().unwrap().is_empty());
    }
}
