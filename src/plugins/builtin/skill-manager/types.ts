// 本地 Skill 管理插件类型定义（与后端 skill_service / skill_repo camelCase DTO 对齐）。

// 目标 AI Agent 类型。
export type SkillTargetAgent = "codex" | "gemini";

// 部署作用域：全局目录或指定项目工作区目录。
export type SkillDeployScope = "global" | "workspace";

// Skill 部署漂移状态。
export type SkillDeployStatus = "synced" | "outdated" | "modified" | "missing";

// Skill 基础记录。
export type SkillRecord = {
  // 唯一标识（同时作为目录名）。
  id: string;
  // 显示名称。
  name: string;
  // 触发描述。
  description: string;
  // 分类标签。
  category: string;
  // 版本号。
  version: string;
  // 中央受托管目录路径（appDataDir/skills/<id>）。
  sourcePath: string;
  // 当前内容哈希。
  contentHash: string;
  // 创建时间。
  createdAt: string;
  // 更新时间。
  updatedAt: string;
};

// 单条部署状态视图。
export type SkillDeploymentView = {
  // 关联的 Skill ID。
  skillId: string;
  // 目标 Agent。
  targetAgent: SkillTargetAgent;
  // 部署作用域。
  scope: SkillDeployScope;
  // 工作区根目录路径。
  workspacePath: string;
  // 实际目标目录绝对路径。
  targetPath: string;
  // 部署时内容哈希。
  deployedHash: string;
  // 是否启用。
  enabled: boolean;
  // 最近同步时间。
  syncedAt: string;
  // 漂移检测状态。
  status: SkillDeployStatus;
};

// Skill 列表项视图。
export type SkillListItem = SkillRecord & {
  // 各目标端部署记录列表。
  deployments: SkillDeploymentView[];
};

// Skill 详情视图。
export type SkillDetail = {
  // 基础记录。
  skill: SkillRecord;
  // SKILL.md 正文。
  body: string;
  // Skill 目录内的相对文件路径列表。
  files: string[];
  // 部署状态列表。
  deployments: SkillDeploymentView[];
};

// 本机 Codex / Gemini 环境状态。
export type SkillAgentEnvStatus = {
  // Codex 全局 skills 目录。
  codexSkillsDir: string;
  // Codex skills 目录是否存在。
  codexDirExists: boolean;
  // Codex config.toml 是否开启 skills = true。
  codexSkillsEnabled: boolean | null;
  // Gemini 全局 skills 目录。
  geminiSkillsDir: string;
  // Gemini skills 目录是否存在。
  geminiDirExists: boolean;
  // 中央受托管目录路径。
  centralLibraryDir: string;
};
