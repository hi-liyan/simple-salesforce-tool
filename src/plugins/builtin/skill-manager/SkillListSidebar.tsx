import { Plus, Download, Sparkles } from "lucide-react";
import type { SkillListItem } from "./types.ts";

// 左侧 Skill 列表栏属性。
type SkillListSidebarProps = {
  // 中央库 Skill 列表。
  skills: SkillListItem[];
  // 当前选中的 Skill ID。
  selectedId: string | null;
  // 操作繁忙状态。
  busy: boolean;
  // 新建空白 Skill 回调。
  onCreateNew: () => void;
  // 导入本机 Skill 回调。
  onImport: () => void;
  // 一键生成标杆 Lint 模板回调。
  onSeedTemplate: () => void;
  // 选中某个 Skill 回调。
  onSelect: (skillId: string) => void;
};

// 左侧 Skill 列表浮岛卡片组件。
export function SkillListSidebar({
  skills,
  selectedId,
  busy,
  onCreateNew,
  onImport,
  onSeedTemplate,
  onSelect
}: SkillListSidebarProps) {
  return (
    // 左栏浮岛容器。
    <div className="flex h-full flex-col gap-2 rounded-xl border border-slate-200/80 bg-white p-2.5">
      {/* 顶部标题与新建按钮。 */}
      <div className="flex items-center justify-between">
        <h2 className="text-[13px] font-semibold">本地 Skill 库</h2>
        <button
          type="button"
          onClick={onCreateNew}
          title="新建 Skill"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 快捷动作按钮：导入本机与生成模板。 */}
      <div className="flex gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={onImport}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-slate-200 bg-slate-50 py-1 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-40"
        >
          <Download className="h-3 w-3" />
          导入本机
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onSeedTemplate}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 py-1 text-[11px] text-indigo-700 hover:bg-indigo-100 disabled:opacity-40"
        >
          <Sparkles className="h-3 w-3" />
          Lint 模板
        </button>
      </div>

      {/* Skill 列表滚动区域。 */}
      <div className="flex-1 space-y-1.5 overflow-y-auto pt-1">
        {skills.length === 0 ? (
          // 空态引导文案。
          <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-[11px] text-slate-400">
            暂无 Skill，可点击上方“Lint 模板”或“导入本机”开始。
          </div>
        ) : (
          skills.map((item) => {
            const active = item.id === selectedId;
            const hasCodex = item.deployments.some((d) => d.targetAgent === "codex");
            const hasGemini = item.deployments.some((d) => d.targetAgent === "gemini");
            return (
              // 单个 Skill 列表项按钮。
              <button
                key={item.id}
                type="button"
                onClick={() => onSelect(item.id)}
                className={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition ${
                  active
                    ? "border-slate-800 bg-slate-50"
                    : "border-slate-100 bg-white hover:border-slate-200 hover:bg-slate-50/70"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate font-mono text-[12px] font-medium text-slate-800">{item.id}</span>
                  <span className="text-[10px] text-slate-400">v{item.version}</span>
                </div>
                <div className="line-clamp-2 text-[11px] text-slate-500">{item.description}</div>
                <div className="flex gap-1">
                  {hasCodex ? (
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">Codex</span>
                  ) : null}
                  {hasGemini ? (
                    <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-blue-700">Gemini</span>
                  ) : null}
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
