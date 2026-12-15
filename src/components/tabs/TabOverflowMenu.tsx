import { Check, ChevronDown, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReusableTabItem, ReusableTabStatusTone } from "./types";

// 状态点样式映射：与 Tab 栏保持一致。
const OVERFLOW_STATUS_CLASSNAME: Record<ReusableTabStatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  idle: "bg-neutral/30"
};

type TabOverflowMenuProps = {
  // 当前全部标签列表。
  tabs: ReusableTabItem[];
  // 当前激活标签 ID。
  activeTabId: string;
  // 激活标签回调。
  onActivateTab: (tabId: string) => void;
  // 关闭单个标签回调（可选）。
  onCloseTab?: (tabId: string) => void;
};

// 全部标签溢出下拉菜单：采用 Portal 挂载到 body，避免被 Tab 栏容器裁切。
export function TabOverflowMenu({ tabs, activeTabId, onActivateTab, onCloseTab }: TabOverflowMenuProps) {
  // 触发按钮引用：用于计算下拉菜单锚点位置与外部点击判断。
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // 下拉面板引用：用于外部点击关闭判断。
  const panelRef = useRef<HTMLDivElement | null>(null);
  // 搜索框引用：打开菜单后自动聚焦，便于键盘快速筛选标签。
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // 下拉菜单位置坐标；为 null 表示关闭。
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
  // 标题筛选关键字。
  const [keyword, setKeyword] = useState("");

  // 关闭下拉菜单并清空搜索词。
  function closeMenu() {
    setMenuPosition(null);
    setKeyword("");
  }

  // 切换下拉菜单开关并按按钮右下角计算浮层坐标。
  function handleToggle() {
    if (menuPosition) {
      closeMenu(); // 行内注释：再次点击按钮时收起菜单。
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const panelWidth = 260;
    const preferredLeft = rect.right - panelWidth; // 行内注释：优先与按钮右边缘对齐。
    setMenuPosition({
      left: Math.max(8, Math.min(preferredLeft, window.innerWidth - panelWidth - 8)),
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 280))
    });
  }

  // 根据关键字过滤标签列表。
  const filteredTabs = useMemo(() => {
    const normalized = keyword.trim().toLowerCase();
    if (!normalized) return tabs;
    return tabs.filter((tab) => tab.title.toLowerCase().includes(normalized)); // 行内注释：忽略大小写按标题子串匹配。
  }, [tabs, keyword]);

  // 菜单打开后自动聚焦搜索框（仅标签较多时展示搜索框）。
  useEffect(() => {
    if (!menuPosition || tabs.length < 6) return;
    const frameId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus(); // 行内注释：延后一帧等待 Portal 节点挂载完成。
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [menuPosition, tabs.length]);

  // 监听外部点击与 ESC 关闭菜单。
  useEffect(() => {
    if (!menuPosition) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuPosition]);

  return (
    <>
      {/* 全部标签下拉触发按钮。 */}
      <button
        ref={triggerRef}
        type="button"
        className={`flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-md text-neutral/70 transition-colors hover:bg-base-200/80 hover:text-neutral ${
          menuPosition ? "bg-base-200 text-neutral" : ""
        }`}
        onClick={handleToggle}
        title={`全部标签 (${tabs.length})`}
        aria-label={`全部标签 (${tabs.length})`}
        aria-expanded={Boolean(menuPosition)}
      >
        {/* 下拉箭头图标。 */}
        <ChevronDown size={14} />
      </button>

      {/* Portal 浮层菜单：列出全部标签，支持检索、切换与快捷关闭。 */}
      {menuPosition &&
        createPortal(
          <div
            ref={panelRef}
            className="fixed z-[125] flex w-[260px] flex-col rounded-lg border border-base-300 bg-base-100 p-1 shadow-xl"
            style={{ left: menuPosition.left, top: menuPosition.top }}
            onClick={(event) => event.stopPropagation()}
          >
            {/* 标签数量较多时显示顶部搜索输入框。 */}
            {tabs.length >= 6 ? (
              <div className="mb-1 flex items-center gap-1.5 rounded-md border border-base-300/80 bg-base-200/40 px-2 py-1">
                {/* 搜索图标。 */}
                <Search size={12} className="shrink-0 text-neutral/50" />
                {/* 关键字输入框。 */}
                <input
                  ref={searchInputRef}
                  type="text"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  placeholder="筛选标签..."
                  className="w-full min-w-0 bg-transparent text-[12px] text-neutral outline-none placeholder:text-neutral/45"
                />
              </div>
            ) : null}

            {/* 可滚动标签列表区域。 */}
            <div className="max-h-[280px] overflow-y-auto">
              {filteredTabs.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[12px] text-neutral/55">无匹配标签</div>
              ) : (
                filteredTabs.map((tab) => {
                  const active = tab.id === activeTabId;
                  return (
                    <div
                      key={tab.id}
                      className={`group flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] transition-colors ${
                        active ? "bg-primary/10 font-medium text-primary" : "text-neutral/85 hover:bg-base-200/80"
                      }`}
                    >
                      {/* 切换标签主按钮。 */}
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        onClick={() => {
                          onActivateTab(tab.id); // 行内注释：切换到目标标签并交由主 Tab 栏自动滚入视野。
                          closeMenu();
                        }}
                        title={tab.titleTooltip || tab.title}
                      >
                        {/* 左侧状态点或图标。 */}
                        {tab.icon ? (
                          <span className={`flex shrink-0 items-center ${active ? "text-primary" : "text-neutral/55"}`}>
                            {tab.icon}
                          </span>
                        ) : null}
                        <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                        {tab.statusTone ? (
                          <span
                            className={`inline-block h-2 w-2 shrink-0 rounded-full ${OVERFLOW_STATUS_CLASSNAME[tab.statusTone]}`}
                          />
                        ) : null}
                        {/* 当前激活勾标。 */}
                        {active ? <Check size={12} className="shrink-0 text-primary" /> : null}
                      </button>

                      {/* 悬停或激活时显示快捷关闭按钮。 */}
                      {tab.closable !== false && onCloseTab ? (
                        <button
                          type="button"
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-neutral/45 opacity-0 transition-opacity hover:bg-base-300/70 hover:text-neutral group-hover:opacity-100"
                          onClick={(event) => {
                            event.stopPropagation();
                            onCloseTab(tab.id); // 行内注释：直接从下拉菜单关闭指定标签。
                          }}
                          aria-label={`关闭 ${tab.title}`}
                        >
                          {/* 关闭图标。 */}
                          <X size={11} />
                        </button>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
