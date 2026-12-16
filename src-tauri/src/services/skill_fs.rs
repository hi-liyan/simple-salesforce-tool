use std::fs;
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::AppError;

/// 校验 Skill ID 格式（小写字母、数字、连字符，且首尾为字母或数字）。
pub fn validate_skill_id(id: &str) -> Result<(), AppError> {
    if id.is_empty() || id.len() > 64 {
        return Err(AppError::Biz("Skill ID 长度须在 1-64 字符之间".to_string()));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        || id.starts_with('-')
        || id.ends_with('-')
    {
        return Err(AppError::Biz(
            "Skill ID 仅允许小写字母、数字与连字符（-）".to_string(),
        ));
    }
    Ok(())
}

/// 校验并解析 Skill 内相对文件路径（防止路径穿越）。
pub fn resolve_safe_skill_file(
    library_root: &Path,
    skill_id: &str,
    rel_path: &str,
) -> Result<PathBuf, AppError> {
    validate_skill_id(skill_id)?;
    let rel = Path::new(rel_path);
    if rel.is_absolute()
        || rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(AppError::Biz(
            "非法文件路径，禁止越出 Skill 目录".to_string(),
        ));
    }
    Ok(library_root.join(skill_id).join(rel))
}

/// 渲染标准 `SKILL.md`（YAML frontmatter + Markdown 正文）。
pub fn render_skill_md(name: &str, description: &str, body: &str) -> String {
    let clean_desc = description.replace('\n', " ").trim().to_string();
    format!(
        "---\nname: {name}\ndescription: {clean_desc}\n---\n\n{}\n",
        body.trim_start()
    )
}

/// 拆分 YAML frontmatter 中的 description 与正文。
pub fn split_frontmatter(raw: &str) -> (String, String) {
    let normalized = raw.replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(idx) = rest.find("\n---\n") {
            let header = &rest[..idx];
            let body = rest[idx + 5..].trim_start().to_string();
            let desc = header
                .lines()
                .find_map(|line| {
                    line.strip_prefix("description:")
                        .map(|v| v.trim().to_string())
                })
                .unwrap_or_default();
            return (desc, body);
        }
    }
    (String::new(), normalized)
}

/// 递归收集目录下所有相对文件路径（统一 `/` 分隔符）。
pub fn collect_relative_files(
    root: &Path,
    current: &Path,
    out: &mut Vec<String>,
) -> Result<(), AppError> {
    for entry in fs::read_dir(current)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_relative_files(root, &path, out)?;
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    Ok(())
}

/// 递归复制目录内容。
pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), AppError> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if src_path.is_file() {
            fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

/// 计算目录全部文件的确定性 SHA-256 哈希。
pub fn compute_dir_sha256(dir: &Path) -> Result<String, AppError> {
    let mut files = Vec::new();
    collect_relative_files(dir, dir, &mut files)?;
    files.sort();
    let mut hasher = Sha256::new();
    for rel in files {
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        let bytes = fs::read(dir.join(&rel))?;
        hasher.update(&bytes);
        hasher.update([0u8]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}
