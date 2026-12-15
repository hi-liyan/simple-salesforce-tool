import { Check, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getFocusableMenuItems } from "./normalize";
import { computeMenuPosition, computeSubmenuPosition } from "./position";
import type {
  MenuItemTone,
  NormalizedContextMenuItem,
  NormalizedContextMenuRow,
  NormalizedContextMenuSubmenuItem
} from "./types";

// 语义色样式映射：控制常态与高亮态文字/背景/图标颜色。
const TONE_CLASS_MAP: Record<MenuItemTone, { normal: string; active: string; icon: string }> = {
  default: {
    normal: "text-neutral/90",
    active: "bg-base-200/90 text-neutral",
    icon: "text-neutral/60"
  },
  primary: {
    normal: "text-primary font-medium",
    active: "bg-primary/10 text-primary",
    icon: "text-primary"
  },
  warning: {
    normal: "text-amber-700",
    active: "bg-amber-500/12 text-amber-800",
    icon: "text-amber-600"
  },
  danger: {
    normal: "text-error",
    active: "bg-error/10 text-error",
    icon: "text-error"
  }
};

// 二级子菜单悬停展开延迟（毫秒），减少斜向滑动时的误切换。
const SUBMENU_HOVER_DELAY_MS = 100;

type ContextMenuPanelProps = {
  // 标准化后的渲染行。
  rows: NormalizedContextMenuRow[];
  // 菜单最小宽度（像素）。
  minWidth?: number;
  // 主菜单锚点坐标（仅根面板使用）。
  anchorX?: number;
  // 主菜单锚点纵坐标（仅根面板使用）。
  anchorY?: number;
  // 子菜单触发节点矩形（仅子面板使用）。
  triggerRect?: DOMRect | null;
  // 是否为根面板。
  isRoot?: boolean;
  // 关闭整棵菜单树的回调。
  onCloseAll: () => void;
  // 子面板按左键时收起当前子菜单回调。
  onCloseSelf?: () => void;
  // 层级 z-index。
  zIndex?: number;
};

// 通用右键菜单面板：支持根面板与递归子菜单面板，内置视口碰撞翻转与键盘导航。
export function ContextMenuPanel({
  rows,
  minWidth = 204,
  anchorX = 0,
  anchorY = 0,
  triggerRect = null,
  isRoot = true,
  onCloseAll,
  onCloseSelf,
  zIndex = 140
}: ContextMenuPanelProps) {
  // 面板 DOM 引用：用于首帧测量真实宽高。
  const panelRef = useRef<HTMLDivElement | null>(null);
  // 子菜单触发按钮引用映射表。
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  // 子菜单悬停定时器引用。
  const hoverTimerRef = useRef<number | null>(null);
  // 计算完成后的最终定位坐标；为 null 表示尚未完成首帧测量。
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  // 当前键盘或鼠标高亮的菜单项 ID。
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  // 当前展开的二级子菜单状态。
  const [openSubmenu, setOpenSubmenu] = useState<{
    item: NormalizedContextMenuSubmenuItem;
    rect: DOMRect;
  } | null>(null);

  // 可聚焦项列表（跳过分隔线、标题与禁用项）。
  const focusableItems = useMemo(() => getFocusableMenuItems(rows), [rows]);

  // 首帧同步测量并计算避免溢出的精确坐标。
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const size = { width: rect.width, height: rect.height };
    const next = isRoot || !triggerRect
      ? computeMenuPosition(anchorX, anchorY, size)
      : computeSubmenuPosition(triggerRect, size);
    setCoords(next);
  }, [anchorX, anchorY, isRoot, rows, triggerRect]);

  // 卸载时清理悬停定时器。
  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
    };
  }, []);

  // 立即展开指定子菜单。
  const showSubmenuImmediately = useCallback((item: NormalizedContextMenuSubmenuItem) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    const triggerEl = itemRefs.current[item.id];
    if (!triggerEl) return;
    setOpenSubmenu({
      item,
      rect: triggerEl.getBoundingClientRect()
    });
  }, []);

  // 鼠标移入菜单项：更新高亮并按需延迟展开子菜单。
  const handleItemPointerEnter = useCallback(
    (item: NormalizedContextMenuItem) => {
      if (item.disabled) return;
      setActiveItemId(item.id);
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (item.type === "submenu") {
        hoverTimerRef.current = window.setTimeout(() => {
          showSubmenuImmediately(item); // 行内注释：短暂延迟避免用户斜向滑动时误触其他子菜单。
        }, SUBMENU_HOVER_DELAY_MS);
      } else {
        setOpenSubmenu(null);
      }
    },
    [showSubmenuImmediately]
  );

  // 执行普通菜单项动作：先关闭菜单树再触发业务回调，避免弹窗或焦点冲突。
  const handleSelectItem = useCallback(
    (item: NormalizedContextMenuItem) => {
      if (item.disabled) return;
      if (item.type === "submenu") {
        showSubmenuImmediately(item);
        return;
      }
      onCloseAll();
      item.onSelect();
    },
    [onCloseAll, showSubmenuImmediately]
  );

  // 仅当当前面板处于最顶层（未展开子菜单）时响应键盘导航。
  useEffect(() => {
    if (openSubmenu) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseAll();
        return;
      }

      if (event.key === "ArrowLeft" && !isRoot && onCloseSelf) {
        event.preventDefault();
        event.stopPropagation();
        onCloseSelf(); // 行内注释：子菜单按左方向键退回父级菜单。
        return;
      }

      if (focusableItems.length === 0) return;

      const currentIndex = activeItemId
        ? focusableItems.findIndex((item) => item.id === activeItemId)
        : -1;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex = (currentIndex + 1) % focusableItems.length;
        setActiveItemId(focusableItems[nextIndex].id);
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex = currentIndex <= 0 ? focusableItems.length - 1 : currentIndex - 1;
        setActiveItemId(focusableItems[nextIndex].id);
        return;
      }

      if (event.key === "ArrowRight") {
        const current = currentIndex >= 0 ? focusableItems[currentIndex] : null;
        if (current?.type === "submenu") {
          event.preventDefault();
          event.stopPropagation();
          showSubmenuImmediately(current);
        }
        return;
      }

      if (event.key === "Enter" || event.key === " ") {
        const current = currentIndex >= 0 ? focusableItems[currentIndex] : null;
        if (!current) return;
        event.preventDefault();
        event.stopPropagation();
        handleSelectItem(current);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [
    activeItemId,
    focusableItems,
    handleSelectItem,
    isRoot,
    onCloseAll,
    onCloseSelf,
    openSubmenu,
    showSubmenuImmediately
  ]);

  return (
    <>
      {/* 菜单面板浮岛容器：首帧测量完成前保持透明防止位置闪跳。 */}
      <div
        ref={panelRef}
        role="menu"
        data-context-menu-panel="true"
        className="fixed max-h-[calc(100vh-16px)] overflow-y-auto rounded-xl border border-base-300/80 bg-base-100/95 p-1.5 shadow-xl backdrop-blur-md transition-opacity duration-75"
        style={{
          left: coords?.left ?? anchorX,
          top: coords?.top ?? anchorY,
          minWidth,
          zIndex,
          opacity: coords ? 1 : 0
        }}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.preventDefault()}
      >
        {rows.map((row) => {
          if (row.type === "separator") {
            return (
              /* 分组分隔线。 */
              <div
                key={row.id}
                role="separator"
                className="my-1 border-t border-base-300/60"
              />
            );
          }

          if (row.type === "header") {
            return (
              /* 轻量分组标题：强化不同功能区域的视觉层次。 */
              <div
                key={row.id}
                className="select-none px-2.5 pb-1 pt-1.5 text-[10px] font-semibold tracking-wide text-neutral/45"
              >
                {row.label}
              </div>
            );
          }

          const isSubmenu = row.type === "submenu";
          const tone: MenuItemTone = isSubmenu ? "default" : row.tone ?? "default";
          const toneStyle = TONE_CLASS_MAP[tone];
          const isActive = activeItemId === row.id || openSubmenu?.item.id === row.id;

          return (
            /* 四列对齐菜单项按钮：图标槽 / 主文案 / 快捷键或徽章 / 子菜单箭头或勾选标。 */
            <button
              key={row.id}
              ref={(el) => {
                itemRefs.current[row.id] = el;
              }}
              type="button"
              role="menuitem"
              disabled={row.disabled}
              aria-haspopup={isSubmenu ? "menu" : undefined}
              aria-expanded={isSubmenu ? openSubmenu?.item.id === row.id : undefined}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] leading-4 transition-colors ${
                row.disabled
                  ? "cursor-not-allowed text-neutral/35"
                  : isActive
                    ? toneStyle.active
                    : toneStyle.normal
              }`}
              onPointerEnter={() => handleItemPointerEnter(row)}
              onClick={() => handleSelectItem(row)}
            >
              {/* 第 1 列：固定 16px 图标槽位，保证有/无图标文案严格左对齐。 */}
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center ${
                  row.disabled ? "text-neutral/30" : toneStyle.icon
                }`}
              >
                {row.icon ?? (!isSubmenu && row.checked ? <Check size={13} /> : null)}
              </span>

              {/* 第 2 列：主操作文案。 */}
              <span className="min-w-0 flex-1 whitespace-nowrap">{row.label}</span>

              {/* 第 3 列：可选徽章或快捷键提示。 */}
              {!isSubmenu && row.badge ? (
                <span className="shrink-0 rounded bg-base-200 px-1.5 py-0.5 text-[10px] font-medium text-neutral/60">
                  {row.badge}
                </span>
              ) : null}
              {!isSubmenu && row.shortcut ? (
                <span className="shrink-0 pl-3 font-mono text-[10px] text-neutral/45">
                  {row.shortcut}
                </span>
              ) : null}

              {/* 第 4 列：子菜单展开箭头或勾选标记。 */}
              {isSubmenu ? (
                <ChevronRight size={13} className="shrink-0 text-neutral/45" />
              ) : row.checked && row.icon ? (
                <Check size={13} className="shrink-0 text-primary" />
              ) : null}
            </button>
          );
        })}
      </div>

      {/* 递归渲染二级子菜单面板。 */}
      {openSubmenu ? (
        <ContextMenuPanel
          rows={openSubmenu.item.items}
          minWidth={184}
          triggerRect={openSubmenu.rect}
          isRoot={false}
          zIndex={zIndex + 1}
          onCloseAll={onCloseAll}
          onCloseSelf={() => setOpenSubmenu(null)}
        />
      ) : null}
    </>
  );
}
