import { create } from "zustand";

// 自增实例序号：确保支持多开的插件每次打开拥有唯一 Tab 实例 ID。
let pluginTabInstanceSeq = 0;
// 自增启动参数序号：确保同毫秒内重复带参唤醒也能触发热更新。
let pluginLaunchNonceSeq = 0;

// 插件 Tab 状态指示点语义（与 ReusableTabStatusTone 对齐）。
export type PluginTabStatusTone = "idle" | "success" | "warning" | "error";

// 工作区插件 Tab 条目：与 data/console Tab 平级展示在统一工作区 Tab 栏。
export type WorkspacePluginTab = {
  // 插件实例 Tab 唯一 ID。
  tabId: string;
  // 插件清单 ID。
  pluginId: string;
  // Tab 展示标题。
  title: string;
  // Tab 标题右侧状态圆点（可选）。
  statusTone?: PluginTabStatusTone;
  // Tab 悬停状态提示（可选）。
  statusTooltip?: string;
  // 传递给插件的启动参数（用于 AI 助手或宿主调度预填）。
  launchParams?: Record<string, unknown>;
  // 每次带参唤醒时递增的瞬态 nonce，供已打开插件热更新参数。
  launchNonce?: number;
};

type PluginTabsState = {
  // 已打开的插件 Tab 列表。
  pluginTabs: WorkspacePluginTab[];
  // 最近一次请求激活的插件实例 Tab ID（供 useWorkspaceTabs 同步激活焦点）。
  pendingActivatePluginTabId: string;
  // 打开并激活插件 Tab；当 allowMultipleTabs 为 false 时聚焦已有实例并更新启动参数。
  openPluginTab: (
    pluginId: string,
    title: string,
    allowMultipleTabs?: boolean,
    launchParams?: Record<string, unknown>
  ) => void;
  // 关闭指定插件实例 Tab（兼容传入 tabId 或 pluginId）。
  closePluginTab: (tabIdOrPluginId: string) => void;
  // 批量关闭插件实例 Tab。
  closePluginTabsByIds: (tabIds: string[]) => void;
  // 更新指定插件 Tab 的右侧状态圆点与悬停提示（传 "none" 或 null 清除）。
  setPluginTabStatus: (
    tabIdOrPluginId: string,
    tone: PluginTabStatusTone | "none" | null,
    tooltip?: string
  ) => void;
  // 消费待激活标记。
  clearPendingActivatePluginTabId: () => void;
};

export const usePluginTabsStore = create<PluginTabsState>((set) => ({
  pluginTabs: [],
  pendingActivatePluginTabId: "",

  openPluginTab: (pluginId, title, allowMultipleTabs = false, launchParams) =>
    set((state) => {
      const nextNonce = launchParams ? ++pluginLaunchNonceSeq : undefined;
      if (!allowMultipleTabs) {
        const existing = state.pluginTabs.find((t) => t.pluginId === pluginId);
        if (existing) {
          return {
            pluginTabs: launchParams
              ? state.pluginTabs.map((t) =>
                  t.tabId === existing.tabId
                    ? { ...t, launchParams, launchNonce: nextNonce }
                    : t
                )
              : state.pluginTabs,
            pendingActivatePluginTabId: existing.tabId
          };
        }
      }
      pluginTabInstanceSeq += 1;
      const tabId = `${pluginId}::${pluginTabInstanceSeq}`;
      return {
        pluginTabs: [
          ...state.pluginTabs,
          { tabId, pluginId, title, launchParams, launchNonce: nextNonce }
        ],
        pendingActivatePluginTabId: tabId
      };
    }),

  closePluginTab: (tabIdOrPluginId) =>
    set((state) => {
      const matchedByTabId = state.pluginTabs.some((t) => t.tabId === tabIdOrPluginId);
      const nextTabs = matchedByTabId
        ? state.pluginTabs.filter((t) => t.tabId !== tabIdOrPluginId)
        : state.pluginTabs.filter((t) => t.pluginId !== tabIdOrPluginId);
      return {
        pluginTabs: nextTabs,
        pendingActivatePluginTabId:
          state.pendingActivatePluginTabId === tabIdOrPluginId ? "" : state.pendingActivatePluginTabId
      };
    }),

  closePluginTabsByIds: (tabIds) =>
    set((state) => {
      const idSet = new Set(tabIds);
      return {
        pluginTabs: state.pluginTabs.filter((t) => !idSet.has(t.tabId) && !idSet.has(t.pluginId)),
        pendingActivatePluginTabId: idSet.has(state.pendingActivatePluginTabId)
          ? ""
          : state.pendingActivatePluginTabId
      };
    }),

  setPluginTabStatus: (tabIdOrPluginId, tone, tooltip) =>
    set((state) => {
      const nextTone = tone === "none" || tone === null ? undefined : tone;
      const nextTooltip = nextTone && tooltip ? tooltip : undefined;
      const matchedByTabId = state.pluginTabs.some((t) => t.tabId === tabIdOrPluginId);
      return {
        pluginTabs: state.pluginTabs.map((t) => {
          const hit = matchedByTabId ? t.tabId === tabIdOrPluginId : t.pluginId === tabIdOrPluginId;
          if (!hit) return t;
          if (t.statusTone === nextTone && t.statusTooltip === nextTooltip) return t;
          return { ...t, statusTone: nextTone, statusTooltip: nextTooltip };
        })
      };
    }),

  clearPendingActivatePluginTabId: () => set({ pendingActivatePluginTabId: "" })
}));
