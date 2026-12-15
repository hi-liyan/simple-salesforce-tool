import { type CSSProperties, type HTMLAttributes, type MouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type Modifier
} from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronLeft, ChevronRight, Plus, X } from "lucide-react";
import { TabOverflowMenu } from "./TabOverflowMenu";
import { useTabBarState } from "./useTabBarState";
import { ReusableTabItem, ReusableTabsProps, ReusableTabStatusTone } from "./types";

// 每次点击左右翻页箭头时的横向滚动步长（像素）。
const TAB_SCROLL_STEP_PX = 240;

// 极细 Overlay 滚动指示条自动淡出延迟（毫秒）。
const SCROLL_INDICATOR_HIDE_DELAY_MS = 700;

// 标签栏横向滚动状态模型。
type TabScrollState = {
  // 内容是否超出可视宽度。
  isOverflowing: boolean;
  // 是否仍可向左滚动。
  canScrollLeft: boolean;
  // 是否仍可向右滚动。
  canScrollRight: boolean;
  // Overlay 滑块宽度占轨道百分比（0–100）。
  thumbWidthPercent: number;
  // Overlay 滑块左侧偏移占轨道百分比（0–100）。
  thumbLeftPercent: number;
};

// 初始滚动状态：默认未溢出。
const INITIAL_SCROLL_STATE: TabScrollState = {
  isOverflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
  thumbWidthPercent: 100,
  thumbLeftPercent: 0
};

type TabViewProps = {
  // 当前标签数据。
  tab: ReusableTabItem;
  // 是否激活。
  active: boolean;
  // 是否处于当前拖拽态。
  isActiveDrag: boolean;
  // 是否为拖拽占位节点。
  isPlaceholder?: boolean;
  // 是否为 overlay 预览节点。
  isOverlay?: boolean;
  // 根节点引用。
  setNodeRef?: (element: HTMLDivElement | null) => void;
  // 可拖拽属性。
  dragHandleProps?: HTMLAttributes<HTMLDivElement>;
  // 排序动画样式。
  style?: CSSProperties;
  // 当前是否处于重命名态。
  renaming: boolean;
  // 重命名输入草稿。
  renamingDraft: string;
  // 更新草稿。
  onRenameDraftChange: (value: string) => void;
  // 激活标签。
  onActivateTab: (tabId: string) => void;
  // 打开右键菜单。
  onOpenContextMenu: (event: MouseEvent<HTMLDivElement>, tabId: string) => void;
  // 开始重命名。
  onStartRename: (tabId: string) => void;
  // 提交重命名。
  onCommitRename: (tabId: string) => void;
  // 取消重命名。
  onCancelRename: () => void;
  // 关闭标签。
  onCloseTab?: (tabId: string) => void;
  // 额外内容。
  renderTabSuffix?: (tab: ReusableTabItem) => ReactNode;
};

// 仅允许横向拖拽，避免拖拽过程中出现纵向位移和缩放。
const restrictHorizontalNoScale: Modifier = ({ transform }) => ({
  ...transform,
  y: 0,
  scaleX: 1,
  scaleY: 1
});

// 状态点样式映射。
const TAB_STATUS_CLASSNAME: Record<ReusableTabStatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  idle: "bg-neutral/30"
};

// 单个标签视图：供可排序标签与拖拽 overlay 共用。
function TabView({
  tab,
  active,
  isActiveDrag,
  isPlaceholder = false,
  isOverlay = false,
  setNodeRef,
  dragHandleProps,
  style,
  renaming,
  renamingDraft,
  onRenameDraftChange,
  onActivateTab,
  onOpenContextMenu,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onCloseTab,
  renderTabSuffix
}: TabViewProps) {
  // 重命名输入框引用：进入编辑态后自动聚焦并全选。
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!renaming) return;
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [renaming]);

  // 合并排序动画样式与标签表面样式：保证拖拽位移和来源色背景同时生效。
  const mergedStyle: CSSProperties = {
    ...(active ? tab.activeSurfaceStyle || tab.surfaceStyle : tab.surfaceStyle),
    ...style
  };

  return (
    <div
      ref={setNodeRef}
      style={mergedStyle}
      className={`group flex h-[28px] shrink-0 select-none items-center gap-1 rounded-md border px-2 transition-colors ${
        active
          ? "border-primary/40 bg-primary/10 font-medium text-primary"
          : "border-transparent bg-transparent text-neutral/75 hover:bg-base-200/80 hover:text-neutral"
      } ${isPlaceholder ? "pointer-events-none opacity-0" : ""} ${isOverlay ? "shadow-md" : "cursor-default"}`}
      {...(!isOverlay ? dragHandleProps : undefined)}
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
      }}
      onClick={() => {
        if (isOverlay || renaming) return;
        onActivateTab(tab.id);
      }}
      onContextMenu={(event) => {
        if (isOverlay) return;
        event.preventDefault();
        onOpenContextMenu(event, tab.id);
      }}
    >
      {tab.icon ? (
        <span className={`flex shrink-0 items-center ${active ? "text-primary" : "text-neutral/60 group-hover:text-neutral/85"}`}>
          {tab.icon}
        </span>
      ) : null}
      {renaming ? (
        <input
          ref={renameInputRef}
          type="text"
          className={`h-[22px] min-w-0 max-w-[240px] bg-transparent px-0.5 text-[12px] ${active ? "text-primary" : "text-neutral"} outline-none`}
          value={renamingDraft}
          onChange={(event) => onRenameDraftChange(event.target.value)}
          onBlur={() => onCommitRename(tab.id)}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              onCommitRename(tab.id);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onCancelRename();
            }
          }}
          title={tab.title}
        />
      ) : (
        <button
          type="button"
          className={`flex min-w-0 max-w-[240px] items-center gap-1.5 py-0.5 text-[12px] ${active ? "text-primary" : "text-inherit"}`}
          onClick={() => onActivateTab(tab.id)}
          onDoubleClick={() => {
            if (!tab.renameable) return;
            onStartRename(tab.id);
          }}
          title={tab.titleTooltip || (tab.renameable ? "双击可重命名" : tab.title)}
        >
          <span className="truncate">{tab.title}</span>
          {tab.statusTone ? <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${TAB_STATUS_CLASSNAME[tab.statusTone]}`} /> : null}
          {renderTabSuffix ? renderTabSuffix(tab) : null}
        </button>
      )}
      {tab.closable !== false && !isOverlay && onCloseTab ? (
        <button
          type="button"
          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-neutral/55 transition-opacity hover:bg-base-300/60 hover:text-neutral ${
            active ? "opacity-100" : "opacity-0 group-hover:opacity-100"
          } ${isActiveDrag ? "pointer-events-none" : "cursor-pointer"}`}
          onClick={(event) => {
            event.stopPropagation();
            onCloseTab(tab.id);
          }}
          aria-label={`关闭 ${tab.title}`}
        >
          <X size={12} />
        </button>
      ) : null}
    </div>
  );
}

type SortableTabProps = Omit<TabViewProps, "setNodeRef" | "dragHandleProps" | "style">;

// 可拖拽标签节点：将 dnd-kit 提供的位移和动画映射为通用标签视图。
function SortableTab(props: SortableTabProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.tab.id
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(
      transform
        ? {
            ...transform,
            y: 0,
            scaleX: 1,
            scaleY: 1
          }
        : null
    ),
    transition
  };

  return (
    <TabView
      {...props}
      isActiveDrag={isDragging || props.isActiveDrag}
      isPlaceholder={isDragging}
      setNodeRef={setNodeRef}
      dragHandleProps={{ ...attributes, ...listeners }}
      style={style}
    />
  );
}

// 通用多标签栏：统一提供拖拽、右键菜单、双击重命名与新增入口。
export function ReusableTabs({
  tabs,
  activeTabId,
  emptyText,
  createButtonTitle,
  onActivateTab,
  onCreateTab,
  onReorderTabs,
  onRenameTab,
  onCloseTab,
  onCloseTabs,
  renderTabSuffix,
  trailingContent,
  embedded = false
}: ReusableTabsProps) {
  const {
    contextMenu,
    contextMenuTab,
    activeDragTab,
    activeDragTabId,
    renamingTabId,
    renamingDraft,
    hasLeftTabs,
    hasRightTabs,
    hasOtherTabs,
    openContextMenu,
    closeContextMenu,
    setRenamingDraft,
    startRename,
    commitRename,
    cancelRename,
    closeTabs,
    closeTabsByMode,
    handleDragStart,
    handleDragEnd,
    handleDragCancel
  } = useTabBarState({
    tabs,
    onActivateTab,
    onReorderTabs,
    onCloseTab,
    onCloseTabs,
    onRenameTab
  });

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 }
    })
  );

  const enableSort = Boolean(onReorderTabs);
  // 可滚动 Tab 列表容器引用。
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  // 自动隐藏指示条的定时器引用。
  const hideIndicatorTimerRef = useRef<number | null>(null);
  // 当前横向滚动与溢出指示状态。
  const [scrollState, setScrollState] = useState<TabScrollState>(INITIAL_SCROLL_STATE);
  // 是否正处于滚动过程中（用于显示极细 Overlay 指示条）。
  const [isScrolling, setIsScrolling] = useState(false);

  // 重新计算滚动容器溢出状态与底部极细滑块百分比。
  const updateScrollState = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const isOverflowing = maxScroll > 1; // 行内注释：容忍 1px 亚像素舍入误差，避免误触发溢出按钮。
    const rawThumbWidth = isOverflowing && scrollWidth > 0 ? (clientWidth / scrollWidth) * 100 : 100;
    const thumbWidthPercent = isOverflowing ? Math.max(12, Math.min(100, rawThumbWidth)) : 100;
    const maxThumbLeft = 100 - thumbWidthPercent;
    const thumbLeftPercent = isOverflowing && maxScroll > 0 ? (scrollLeft / maxScroll) * maxThumbLeft : 0;

    setScrollState({
      isOverflowing,
      canScrollLeft: scrollLeft > 1,
      canScrollRight: scrollLeft < maxScroll - 1,
      thumbWidthPercent,
      thumbLeftPercent
    });
  }, []);

  // 触发滚动中指示条显示，并在静止后自动淡出。
  const markScrollingActivity = useCallback(() => {
    setIsScrolling(true);
    if (hideIndicatorTimerRef.current !== null) {
      window.clearTimeout(hideIndicatorTimerRef.current);
    }
    hideIndicatorTimerRef.current = window.setTimeout(() => {
      setIsScrolling(false);
      hideIndicatorTimerRef.current = null;
    }, SCROLL_INDICATOR_HIDE_DELAY_MS);
  }, []);

  // 点击左右翻页箭头时平滑滚动一个步长。
  const handleScrollBy = useCallback((direction: -1 | 1) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * TAB_SCROLL_STEP_PX, behavior: "smooth" }); // 行内注释：按固定步长平滑翻页。
    markScrollingActivity();
  }, [markScrollingActivity]);

  // 卸载时清理自动隐藏定时器。
  useEffect(() => {
    return () => {
      if (hideIndicatorTimerRef.current !== null) {
        window.clearTimeout(hideIndicatorTimerRef.current);
      }
    };
  }, []);

  // 监听容器尺寸与标签数量变化，保持溢出按钮、渐变与指示条精确同步。
  useEffect(() => {
    updateScrollState();
    const el = scrollContainerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      updateScrollState();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabs.length, updateScrollState]);

  // 鼠标纵向滚轮转换为横向滚动（仅在存在横向溢出时接管）。
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return; // 行内注释：未溢出时不拦截滚轮。
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return; // 行内注释：触控板横向手势交给浏览器原生处理。
      event.preventDefault();
      el.scrollLeft += event.deltaY;
      markScrollingActivity();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [markScrollingActivity]);

  // 激活标签变化时自动将该标签滚入可视区域。
  useEffect(() => {
    if (!activeTabId) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const escapedTabId = typeof window.CSS?.escape === "function" ? window.CSS.escape(activeTabId) : activeTabId.replace(/"/g, '\\"');
    const targetNode = el.querySelector<HTMLElement>(`[data-tab-item-id="${escapedTabId}"]`);
    if (!targetNode) return;
    targetNode.scrollIntoView({ block: "nearest", inline: "nearest" }); // 行内注释：仅在离开可视区时做最小位移滚动。
    updateScrollState();
  }, [activeTabId, tabs.length, updateScrollState]);

  // 动态构建边缘透明渐隐遮罩：兼容白色浮岛与嵌入式底色，无硬编码色差。
  const fadeMaskImage =
    scrollState.canScrollLeft && scrollState.canScrollRight
      ? "linear-gradient(to right, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)"
      : scrollState.canScrollLeft
        ? "linear-gradient(to right, transparent 0, black 20px, black 100%)"
        : scrollState.canScrollRight
          ? "linear-gradient(to right, black 0, black calc(100% - 20px), transparent 100%)"
          : undefined;

  const scrollMaskStyle: CSSProperties | undefined = fadeMaskImage
    ? {
        WebkitMaskImage: fadeMaskImage,
        maskImage: fadeMaskImage
      }
    : undefined;

  const content = (
    <div
      className={`group/tabbar relative flex items-center gap-0.5 ${
        embedded ? "bg-transparent px-0.5 py-0.5" : "border-b border-base-300/70 bg-base-100 px-1.5 py-1"
      }`}
    >
      {/* 左侧可滚动标签区：未溢出时贴合内容让 + 紧跟末尾，溢出时自动收缩并固定右侧操作区。 */}
      <div className="relative min-w-0">
        <div
          ref={scrollContainerRef}
          onScroll={() => {
            updateScrollState();
            markScrollingActivity();
          }}
          style={scrollMaskStyle}
          className="scrollbar-none flex items-center gap-1 overflow-x-auto overflow-y-hidden"
        >
          {tabs.length === 0 && emptyText ? <span className="shrink-0 px-2 py-1 text-[12px] text-neutral/70">{emptyText}</span> : null}
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            const renaming = renamingTabId === tab.id;
            const commonProps: SortableTabProps = {
              tab,
              active,
              isActiveDrag: activeDragTabId === tab.id,
              renaming,
              renamingDraft: renaming ? renamingDraft : tab.title,
              onRenameDraftChange: setRenamingDraft,
              onActivateTab,
              onOpenContextMenu: openContextMenu,
              onStartRename: startRename,
              onCommitRename: commitRename,
              onCancelRename: cancelRename,
              onCloseTab: onCloseTab ? (tabId) => closeTabs([tabId]) : undefined,
              renderTabSuffix
            };

            return (
              <div key={tab.id} data-tab-item-id={tab.id} className="shrink-0">
                {enableSort ? <SortableTab {...commonProps} /> : <TabView {...commonProps} />}
                {contextMenu?.tabId === tab.id && contextMenuTab ? (
                  <div
                    className="fixed z-[90] min-w-[148px] rounded border border-base-300 bg-base-100 p-1 shadow-xl"
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <button
                      className="btn btn-ghost btn-xs w-full justify-start"
                      disabled={!contextMenuTab.renameable || !onRenameTab}
                      onClick={() => startRename(tab.id)}
                    >
                      重命名
                    </button>
                    <button className="btn btn-ghost btn-xs w-full justify-start" disabled={!onCloseTab && !onCloseTabs} onClick={() => closeTabs([tab.id])}>
                      关闭当前
                    </button>
                    <button className="btn btn-ghost btn-xs w-full justify-start" disabled={!hasLeftTabs || !onCloseTabs} onClick={() => closeTabsByMode("left")}>
                      关闭左侧
                    </button>
                    <button className="btn btn-ghost btn-xs w-full justify-start" disabled={!hasRightTabs || !onCloseTabs} onClick={() => closeTabsByMode("right")}>
                      关闭右侧
                    </button>
                    <button className="btn btn-ghost btn-xs w-full justify-start" disabled={!hasOtherTabs || !onCloseTabs} onClick={() => closeTabsByMode("others")}>
                      关闭其他
                    </button>
                    <button className="btn btn-ghost btn-xs w-full justify-start" disabled={tabs.length === 0 || !onCloseTabs} onClick={() => closeTabsByMode("all")}>
                      全部关闭
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* VS Code 风格极细 Overlay 滚动指示条：零布局高度占用，仅在 hover 或滚动时显现。 */}
        {scrollState.isOverflowing ? (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-0 bottom-[-2px] h-[3px] overflow-hidden rounded-full transition-opacity duration-200 ${
              isScrolling ? "opacity-100" : "opacity-0 group-hover/tabbar:opacity-100"
            }`}
          >
            {/* 指示条滑块。 */}
            <div
              className="h-full rounded-full bg-neutral/25"
              style={{
                width: `${scrollState.thumbWidthPercent}%`,
                marginLeft: `${scrollState.thumbLeftPercent}%`
              }}
            />
          </div>
        ) : null}
      </div>

      {/* 右侧固定操作区：翻页箭头、新建按钮、全部标签下拉菜单不会随 Tab 滚出视野。 */}
      <div className="flex shrink-0 items-center gap-0.5 pl-0.5">
        {scrollState.isOverflowing ? (
          <>
            {/* 向左翻页按钮。 */}
            <button
              type="button"
              disabled={!scrollState.canScrollLeft}
              className="flex h-[24px] w-[22px] shrink-0 items-center justify-center rounded-md text-neutral/70 transition-colors hover:bg-base-200/80 hover:text-neutral disabled:opacity-30 disabled:hover:bg-transparent"
              onClick={() => handleScrollBy(-1)}
              title="向左滚动标签"
              aria-label="向左滚动标签"
            >
              <ChevronLeft size={14} />
            </button>
            {/* 向右翻页按钮。 */}
            <button
              type="button"
              disabled={!scrollState.canScrollRight}
              className="flex h-[24px] w-[22px] shrink-0 items-center justify-center rounded-md text-neutral/70 transition-colors hover:bg-base-200/80 hover:text-neutral disabled:opacity-30 disabled:hover:bg-transparent"
              onClick={() => handleScrollBy(1)}
              title="向右滚动标签"
              aria-label="向右滚动标签"
            >
              <ChevronRight size={14} />
            </button>
          </>
        ) : null}

        {onCreateTab ? (
          <button
            type="button"
            className="mx-0.5 flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-neutral/70 transition-colors hover:bg-base-200/80 hover:text-neutral"
            onClick={onCreateTab}
            title={createButtonTitle || "新建标签"}
          >
            <Plus size={14} />
          </button>
        ) : null}

        {trailingContent}

        {scrollState.isOverflowing ? (
          <TabOverflowMenu
            tabs={tabs}
            activeTabId={activeTabId}
            onActivateTab={onActivateTab}
            onCloseTab={onCloseTab ? (tabId) => closeTabs([tabId]) : undefined}
          />
        ) : null}
      </div>
    </div>
  );

  if (!enableSort) {
    return content;
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictHorizontalNoScale]}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        handleDragCancel();
        closeContextMenu();
      }}
    >
      <SortableContext items={tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
        {content}
      </SortableContext>
      <DragOverlay>
        {activeDragTab ? (
          <TabView
            tab={activeDragTab}
            active={activeDragTab.id === activeTabId}
            isActiveDrag
            isOverlay
            renaming={false}
            renamingDraft={activeDragTab.title}
            onRenameDraftChange={() => undefined}
            onActivateTab={() => undefined}
            onOpenContextMenu={() => undefined}
            onStartRename={() => undefined}
            onCommitRename={() => undefined}
            onCancelRename={() => undefined}
            renderTabSuffix={renderTabSuffix}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
