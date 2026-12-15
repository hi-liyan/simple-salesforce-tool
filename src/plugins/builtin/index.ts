import { Sparkles } from "lucide-react";
import { registerPlugins, type PluginManifest } from "../core/index.ts";

// 内置插件清单列表：注册本地 Skill 管理等核心内置插件。
export const BUILTIN_PLUGINS: PluginManifest[] = [
  {
    id: "builtin.skill-manager",
    name: "Skill 管理",
    version: "1.0.0",
    description: "托管本地 Skill 标准库并独立同步至 Codex / Gemini。",
    icon: Sparkles,
    category: "dev-tool",
    mountTargets: ["workspace-tab"],
    allowMultipleTabs: false,
    permissions: ["storage"],
    component: () => import("./skill-manager/SkillManagerPlugin.tsx")
  }
];

// 注册全部内置插件。
export function registerBuiltinPlugins(): void {
  if (BUILTIN_PLUGINS.length === 0) return;
  registerPlugins(BUILTIN_PLUGINS);
}
