/// 标杆模板：通用四层 Lint 硬门槛改造 Skill（供用户一键导入并同步到 Codex / Gemini）。
pub const LINT_GATES_SKILL_ID: &str = "engineering-lint-gates";

/// 模板 `SKILL.md` 正文内容。
pub const LINT_GATES_SKILL_BODY: &str = r#"# 通用四层工程 Lint 硬门槛改造流程

当用户要求为当前项目“建立 Lint 标准、强化工程质量、防止 AI 编码偏离约束”时，按以下步骤执行：

## 1. 审计现状（禁止基于假设）
1. 识别语言栈、包管理器、构建脚本与 CI 配置（`package.json`、`Cargo.toml`、`pyproject.toml`、`go.mod` 等）。
2. 检查现有软约束文档（如 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.cursorrules`）。
3. 统计超大文件、全局警告抑制（如 `#![allow(dead_code)]`、`eslint-disable`）和跨层依赖违规。

## 2. 按四层标准设计硬门槛
参考 `references/` 下对应语言的选型：
1. **语言级正确性与零警告**：启用编译器/快速 Linter（如 Oxlint、Clippy、Ruff、golangci-lint），对安全红线使用 `forbid`/`error`。
2. **模块依赖与架构边界**：明确分层方向，使用依赖图工具阻止下层反向依赖上层或插件越权引用宿主状态。
3. **跨语言 AST 自定义规则**：使用 `ast-grep` 把文档中的软约束翻译成精确 AST 规则，在报错 `message` 中写明正确替代方案。
4. **体积棘轮（Baseline/Ratchet）**：新文件不得超过上限（默认 400 行）；存量超长文件写入基线，仅允许减少、禁止继续增长。

## 3. 落地与自动化集成
1. 新增统一检查命令（如 `lint`、`lint:arch`、`lint:ast`、`lint:size`、`check`）。
2. 配置本地预提交钩子（推荐 `lefthook` 对暂存文件做增量检查）。
3. 新增/更新 CI workflow，在 PR 与主分支 push 时执行全量检查与测试。
4. 在 `AGENTS.md` / `GEMINI.md` 中声明：每次改动完成后必须执行统一检查命令直至 0 error。

## 4. 验证与债务清单
1. 实际运行全部新规则、构建与单元测试，确保新规则本身可正常执行。
2. 禁止为通过检查而删除业务代码或加全局忽略注释；存量违规按严重程度输出清晰的遗留债务清单。
"#;

/// 前端 TS/React 技术栈参考文档。
pub const LINT_GATES_REF_TS: &str = r#"# TypeScript / React Lint 映射

- **快速 Linter**：`oxlint`（适配 `react-jsx` 时关闭 `react/react-in-jsx-scope`）
- **类型检查**：`tsc --noEmit`（`strict: true`）
- **架构边界**：`dependency-cruiser`（`.dependency-cruiser.cjs`），锁定 `types -> utils -> api -> drivers -> components -> layouts -> features -> pages` 单向依赖
- **AST 红线**：`ast-grep`（`sgconfig.yml` + `rules/*.yml`）
- **行数棘轮**：`scripts/check-file-size.mjs` + `scripts/file-size-baseline.json`
"#;

/// Rust 技术栈参考文档。
pub const LINT_GATES_REF_RUST: &str = r#"# Rust Lint 映射

- **集中式规则**：在 `Cargo.toml` 声明 `[lints.rust]`（`unsafe_code = "forbid"`、`dead_code = "warn"`、`unused_imports = "warn"`）与 `[lints.clippy]`
- **禁止全局抑制**：用 `ast-grep` 规则拦截文件顶部 `#![allow(dead_code, unused_imports)]`
- **自动修复**：先运行 `cargo fix` 清理历史无用导入，再按模块逐步收紧 `clippy --all-targets -- -D warnings`
- **格式门禁**：`cargo fmt --check`
"#;
