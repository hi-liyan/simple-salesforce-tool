import { useCallback, useEffect, useState } from "react";
import { Save, Trash2, FileText } from "lucide-react";
import type { PluginComponentProps } from "../../core/index.ts";
import { SkillDeploymentPanel } from "./SkillDeploymentPanel.tsx";
import { SkillListSidebar } from "./SkillListSidebar.tsx";
import type {
  SkillAgentEnvStatus,
  SkillDeployScope,
  SkillDetail,
  SkillListItem,
  SkillTargetAgent
} from "./types.ts";

// 表单草稿结构。
type SkillDraft = {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  body: string;
};

// 空草稿默认值。
const EMPTY_DRAFT: SkillDraft = {
  id: "",
  name: "",
  description: "",
  category: "engineering",
  version: "1.0.0",
  body: "# 执行步骤\n\n1. 先审计目标项目现状。\n2. 按标准落地并运行验证。"
};

// 本地 Skill 管理内置插件：仅通过 PluginContext 与宿主通信，严禁导入宿主 Store。
export default function SkillManagerPlugin({ ctx }: PluginComponentProps) {
  // 中央库 Skill 列表。
  const [skills, setSkills] = useState<SkillListItem[]>([]);
  // 当前选中的 Skill ID。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 当前 Skill 详情（含附属文件列表）。
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  // 表单编辑草稿。
  const [draft, setDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  // 当前正在编辑的文件相对路径（默认 SKILL.md）。
  const [activeFile, setActiveFile] = useState<string>("SKILL.md");
  // 附属文件内容缓冲。
  const [auxContent, setAuxContent] = useState<string>("");
  // 本机 Codex / Gemini 环境状态。
  const [envStatus, setEnvStatus] = useState<SkillAgentEnvStatus | null>(null);
  // 全局操作繁忙状态。
  const [busy, setBusy] = useState(false);

  // 刷新环境状态与 Skill 列表。
  const refreshAll = useCallback(async () => {
    try {
      const [env, list] = await Promise.all([
        ctx.ipc.invoke<SkillAgentEnvStatus>("check_skill_agent_env"),
        ctx.ipc.invoke<SkillListItem[]>("list_skills")
      ]);
      setEnvStatus(env);
      setSkills(list);
    } catch (error) {
      ctx.ui.notify(`加载 Skill 列表失败: ${String(error)}`, "error");
    }
  }, [ctx]);

  // 加载指定 Skill 详情。
  const loadDetail = useCallback(
    async (skillId: string) => {
      try {
        const next = await ctx.ipc.invoke<SkillDetail>("get_skill_detail", { skillId });
        setSelectedId(skillId);
        setDetail(next);
        setActiveFile("SKILL.md");
        setDraft({
          id: next.skill.id,
          name: next.skill.name,
          description: next.skill.description,
          category: next.skill.category,
          version: next.skill.version,
          body: next.body
        });
      } catch (error) {
        ctx.ui.notify(`读取 Skill 详情失败: ${String(error)}`, "error");
      }
    },
    [ctx]
  );

  // 初始化挂载时异步拉取列表与环境状态（带取消标记，避免卸载后 setState）。
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      ctx.ipc.invoke<SkillAgentEnvStatus>("check_skill_agent_env"),
      ctx.ipc.invoke<SkillListItem[]>("list_skills")
    ])
      .then(([env, list]) => {
        if (cancelled) return;
        setEnvStatus(env);
        setSkills(list);
      })
      .catch((error) => {
        if (!cancelled) ctx.ui.notify(`加载 Skill 列表失败: ${String(error)}`, "error");
      });
    return () => {
      cancelled = true;
    };
  }, [ctx]);

  // 切换新建草稿状态。
  const handleCreateNew = () => {
    setSelectedId(null);
    setDetail(null);
    setActiveFile("SKILL.md");
    setDraft(EMPTY_DRAFT);
  };

  // 保存 SKILL.md 或当前附属文件。
  const handleSave = async () => {
    setBusy(true);
    try {
      if (activeFile === "SKILL.md") {
        const saved = await ctx.ipc.invoke<{ id: string }>("upsert_skill", { payload: draft });
        ctx.ui.notify(`已保存 Skill: ${saved.id}`, "success");
        await refreshAll();
        await loadDetail(saved.id);
      } else if (selectedId) {
        await ctx.ipc.invoke("save_skill_file", { skillId: selectedId, relPath: activeFile, content: auxContent });
        ctx.ui.notify(`已保存附属文件: ${activeFile}`, "success");
        await refreshAll();
        await loadDetail(selectedId);
      }
    } catch (error) {
      ctx.ui.notify(`保存失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // 一键创建通用四层 Lint 标杆模板。
  const handleSeedTemplate = async () => {
    setBusy(true);
    try {
      const created = await ctx.ipc.invoke<{ id: string }>("seed_lint_skill_template");
      ctx.ui.notify("已生成 engineering-lint-gates 标杆模板", "success");
      await refreshAll();
      await loadDetail(created.id);
    } catch (error) {
      ctx.ui.notify(`生成模板失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // 扫描并导入本机 Codex / Gemini 已有 Skill。
  const handleImport = async () => {
    setBusy(true);
    try {
      const count = await ctx.ipc.invoke<number>("import_skills_from_agents");
      ctx.ui.notify(count > 0 ? `已导入 ${count} 个本地 Skill` : "未发现新的可导入 Skill", "info");
      await refreshAll();
    } catch (error) {
      ctx.ui.notify(`导入失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // 删除当前选中的 Skill 中央库记录。
  const handleDelete = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await ctx.ipc.invoke("delete_skill", { skillId: selectedId, removeDeployments: false });
      ctx.ui.notify(`已删除中央库 Skill: ${selectedId}`, "success");
      handleCreateNew();
      await refreshAll();
    } catch (error) {
      ctx.ui.notify(`删除失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // 切换编辑附属文件。
  const handleSelectFile = async (relPath: string) => {
    setActiveFile(relPath);
    if (relPath === "SKILL.md" || !selectedId) return;
    try {
      setAuxContent(await ctx.ipc.invoke<string>("read_skill_file", { skillId: selectedId, relPath }));
    } catch (error) {
      ctx.ui.notify(`读取文件失败: ${String(error)}`, "error");
    }
  };

  // 同步部署至 Codex 或 Gemini。
  const handleSync = async (agent: SkillTargetAgent, scope: SkillDeployScope, workspacePath: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await ctx.ipc.invoke("sync_skill_deployment", { skillId: selectedId, targetAgent: agent, scope, workspacePath });
      ctx.ui.notify(`已同步 ${selectedId} → ${agent}（${scope}）`, "success");
      await refreshAll();
      await loadDetail(selectedId);
    } catch (error) {
      ctx.ui.notify(`同步失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // 移除目标 Agent 部署。
  const handleRemoveDeployment = async (agent: SkillTargetAgent, scope: SkillDeployScope, workspacePath: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await ctx.ipc.invoke("remove_skill_deployment", { skillId: selectedId, targetAgent: agent, scope, workspacePath });
      ctx.ui.notify(`已移除 ${agent} 部署`, "info");
      await refreshAll();
      await loadDetail(selectedId);
    } catch (error) {
      ctx.ui.notify(`移除部署失败: ${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    // 三栏浮岛布局容器。
    <div className="grid h-full grid-cols-[240px_1fr_270px] gap-2 bg-slate-100/70 p-2 text-slate-800">
      {/* 左栏：Skill 中央库列表。 */}
      <SkillListSidebar
        skills={skills}
        selectedId={selectedId}
        busy={busy}
        onCreateNew={handleCreateNew}
        onImport={() => void handleImport()}
        onSeedTemplate={() => void handleSeedTemplate()}
        onSelect={(id) => void loadDetail(id)}
      />

      {/* 中栏：SKILL.md 与附属文件编辑器。 */}
      <div className="flex h-full min-w-0 flex-col gap-2.5 rounded-xl border border-slate-200/80 bg-white p-3">
        <div className="flex items-center justify-between border-b border-slate-100 pb-2">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {(detail?.files.length ? detail.files : ["SKILL.md"]).map((file) => (
              <button
                key={file}
                type="button"
                onClick={() => void handleSelectFile(file)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                  activeFile === file
                    ? "border-slate-800 bg-slate-800 text-white"
                    : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                }`}
              >
                <FileText className="h-3 w-3" />
                {file}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {selectedId ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDelete()}
                title="删除中央库记录"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] text-slate-500 hover:border-rose-200 hover:text-rose-600"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-3 py-1 text-[11px] font-medium text-white hover:bg-slate-700 disabled:opacity-40"
            >
              <Save className="h-3 w-3" />
              保存
            </button>
          </div>
        </div>

        {/* 根据当前文件切换 SKILL.md 表单或附属文件文本编辑。 */}
        {activeFile === "SKILL.md" ? (
          <div className="flex flex-1 flex-col gap-2 overflow-y-auto">
            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col gap-1 text-[11px] text-slate-500">
                <span>ID（目录名）</span>
                <input
                  type="text"
                  disabled={Boolean(selectedId)}
                  value={draft.id}
                  onChange={(e) => setDraft((prev) => ({ ...prev, id: e.target.value, name: e.target.value }))}
                  placeholder="engineering-lint-gates"
                  className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[12px] text-slate-800 outline-none focus:border-slate-500 disabled:bg-slate-50"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-slate-500">
                <span>分类</span>
                <input
                  type="text"
                  value={draft.category}
                  onChange={(e) => setDraft((prev) => ({ ...prev, category: e.target.value }))}
                  className="rounded-md border border-slate-200 px-2 py-1 text-[12px] text-slate-800 outline-none focus:border-slate-500"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-slate-500">
                <span>版本</span>
                <input
                  type="text"
                  value={draft.version}
                  onChange={(e) => setDraft((prev) => ({ ...prev, version: e.target.value }))}
                  className="rounded-md border border-slate-200 px-2 py-1 text-[12px] text-slate-800 outline-none focus:border-slate-500"
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-[11px] text-slate-500">
              <span>Description（触发匹配描述，必填）</span>
              <input
                type="text"
                value={draft.description}
                onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="简短说明该 Skill 何时触发、解决什么问题"
                className="rounded-md border border-slate-200 px-2 py-1.5 text-[12px] text-slate-800 outline-none focus:border-slate-500"
              />
            </label>
            <label className="flex flex-1 flex-col gap-1 text-[11px] text-slate-500">
              <span>SKILL.md 正文（Markdown）</span>
              <textarea
                value={draft.body}
                onChange={(e) => setDraft((prev) => ({ ...prev, body: e.target.value }))}
                className="min-h-[260px] flex-1 resize-none rounded-lg border border-slate-200 p-2.5 font-mono text-[12px] leading-relaxed text-slate-800 outline-none focus:border-slate-500"
              />
            </label>
          </div>
        ) : (
          <textarea
            value={auxContent}
            onChange={(e) => setAuxContent(e.target.value)}
            className="flex-1 resize-none rounded-lg border border-slate-200 p-2.5 font-mono text-[12px] leading-relaxed text-slate-800 outline-none focus:border-slate-500"
          />
        )}
      </div>

      {/* 右栏：Codex / Gemini 独立分发与漂移状态。 */}
      <SkillDeploymentPanel
        skillId={selectedId}
        deployments={detail?.deployments ?? []}
        envStatus={envStatus}
        busy={busy}
        onSync={(agent, scope, ws) => void handleSync(agent, scope, ws)}
        onRemove={(agent, scope, ws) => void handleRemoveDeployment(agent, scope, ws)}
      />
    </div>
  );
}
