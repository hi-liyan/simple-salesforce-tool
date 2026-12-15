import { useState } from "react";
import { CheckCircle2, AlertTriangle, RefreshCw, Trash2, FolderGit2 } from "lucide-react";
import type {
  SkillAgentEnvStatus,
  SkillDeployScope,
  SkillDeploymentView,
  SkillTargetAgent
} from "./types.ts";

// 部署面板属性。
type SkillDeploymentPanelProps = {
  // 当前选中的 Skill ID（为空时仅展示环境状态）。
  skillId: string | null;
  // 当前 Skill 的部署记录列表。
  deployments: SkillDeploymentView[];
  // 本机 Codex / Gemini 环境探测状态。
  envStatus: SkillAgentEnvStatus | null;
  // 是否正在执行同步或删除操作。
  busy: boolean;
  // 触发同步部署回调。
  onSync: (agent: SkillTargetAgent, scope: SkillDeployScope, workspacePath: string) => void;
  // 触发移除部署回调。
  onRemove: (agent: SkillTargetAgent, scope: SkillDeployScope, workspacePath: string) => void;
};

// 漂移状态展示文案与样式映射。
const STATUS_BADGE: Record<string, { label: string; className: string }> = {
  synced: { label: "已同步", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  outdated: { label: "待更新", className: "bg-amber-50 text-amber-700 border-amber-200" },
  modified: { label: "外部已改", className: "bg-orange-50 text-orange-700 border-orange-200" },
  missing: { label: "目录缺失", className: "bg-rose-50 text-rose-700 border-rose-200" }
};

// 右侧部署面板：独立同步至 ~/.codex/skills/ 与 ~/.gemini/skills/，或指定项目目录。
export function SkillDeploymentPanel({
  skillId,
  deployments,
  envStatus,
  busy,
  onSync,
  onRemove
}: SkillDeploymentPanelProps) {
  // 选中的目标作用域（全局或项目级）。
  const [scope, setScope] = useState<SkillDeployScope>("global");
  // 项目级部署时填写的工作区根目录。
  const [workspacePath, setWorkspacePath] = useState("");

  // 按目标 Agent 与当前作用域查找全局部署记录。
  const findGlobalDeployment = (agent: SkillTargetAgent) =>
    deployments.find((item) => item.targetAgent === agent && item.scope === "global");

  return (
    // 右侧浮岛卡片容器。
    <div className="flex h-full flex-col gap-3 rounded-xl border border-slate-200/80 bg-white p-3">
      {/* 标题与本机环境概览。 */}
      <div className="flex flex-col gap-1.5 border-b border-slate-100 pb-2.5">
        <h3 className="text-[13px] font-semibold text-slate-800">分发与环境状态</h3>
        {envStatus ? (
          // 中央库路径提示。
          <div className="space-y-1 text-[11px] text-slate-500">
            <div className="truncate" title={envStatus.centralLibraryDir}>
              中央库：{envStatus.centralLibraryDir}
            </div>
            <div className="flex items-center gap-1.5">
              {envStatus.codexSkillsEnabled === false ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              )}
              <span>
                Codex：
                {envStatus.codexSkillsEnabled === true
                  ? "已开启 skills"
                  : envStatus.codexSkillsEnabled === false
                    ? "config.toml 未开启 skills"
                    : "未检测到 config.toml"}
              </span>
            </div>
          </div>
        ) : (
          // 环境探测占位文本。
          <span className="text-[11px] text-slate-400">正在探测本机环境…</span>
        )}
      </div>

      {/* 部署作用域切换。 */}
      <div className="flex flex-col gap-2">
        <div className="flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[12px]">
          <button
            type="button"
            className={`flex-1 rounded-md py-1 transition ${
              scope === "global" ? "bg-white font-medium text-slate-800 shadow-sm" : "text-slate-500"
            }`}
            onClick={() => setScope("global")}
          >
            全局目录
          </button>
          <button
            type="button"
            className={`flex-1 rounded-md py-1 transition ${
              scope === "workspace" ? "bg-white font-medium text-slate-800 shadow-sm" : "text-slate-500"
            }`}
            onClick={() => setScope("workspace")}
          >
            指定项目
          </button>
        </div>

        {/* 工作区路径输入框。 */}
        {scope === "workspace" ? (
          <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2 py-1.5">
            <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="text"
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              placeholder="输入项目根目录路径"
              className="w-full bg-transparent text-[12px] text-slate-700 outline-none placeholder:text-slate-400"
            />
          </div>
        ) : null}
      </div>

      {/* 目标 Agent 独立同步按钮组。 */}
      <div className="flex flex-col gap-2">
        {(["codex", "gemini"] as SkillTargetAgent[]).map((agent) => {
          const dep = scope === "global" ? findGlobalDeployment(agent) : undefined;
          const badge = dep ? STATUS_BADGE[dep.status] : null;
          const targetHint =
            agent === "codex"
              ? scope === "global"
                ? "~/.codex/skills/"
                : "<repo>/.agents/skills/"
              : scope === "global"
                ? "~/.gemini/skills/"
                : "<repo>/.gemini/skills/";
          return (
            // 单个 Agent 同步卡片。
            <div
              key={agent}
              className="flex flex-col gap-2 rounded-lg border border-slate-200/80 bg-slate-50/50 p-2.5"
            >
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold uppercase text-slate-700">{agent}</span>
                {badge ? (
                  <span className={`rounded border px-1.5 py-0.5 text-[10px] ${badge.className}`}>
                    {badge.label}
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-400">未部署</span>
                )}
              </div>
              <div className="truncate font-mono text-[10px] text-slate-500" title={dep?.targetPath ?? targetHint}>
                {dep?.targetPath ?? targetHint}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!skillId || busy}
                  onClick={() => onSync(agent, scope, workspacePath)}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RefreshCw className="h-3 w-3" />
                  {dep ? "重新同步" : "同步部署"}
                </button>
                {dep ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRemove(agent, "global", "")}
                    title="仅移除该目标部署，不删中央库"
                    className="inline-flex items-center justify-center rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-500 transition hover:border-rose-200 hover:text-rose-600 disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {/* 已部署记录列表（含工作区级部署）。 */}
      {deployments.length > 0 ? (
        <div className="mt-auto flex flex-col gap-1 border-t border-slate-100 pt-2">
          <div className="text-[11px] font-medium text-slate-500">全部部署记录（{deployments.length}）</div>
          <div className="max-h-[160px] space-y-1 overflow-y-auto">
            {deployments.map((dep) => {
              const badge = STATUS_BADGE[dep.status] ?? STATUS_BADGE.missing;
              return (
                // 单条部署历史摘要行。
                <div
                  key={`${dep.targetAgent}-${dep.scope}-${dep.workspacePath}`}
                  className="flex items-center justify-between gap-1 rounded border border-slate-100 bg-slate-50 px-2 py-1 text-[11px]"
                >
                  <span className="truncate font-mono text-slate-600" title={dep.targetPath}>
                    {dep.targetAgent}/{dep.scope}
                  </span>
                  <span className={`shrink-0 rounded border px-1 text-[10px] ${badge.className}`}>
                    {badge.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
