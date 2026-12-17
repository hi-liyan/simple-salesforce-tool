import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

// 统一 Select 选项定义。
export type SelectOption<T extends string = string> = {
  // 选项唯一值。
  value: T;
  // 下拉菜单主显示文案。
  label: string;
  // 可选：触发按钮上显示的简短文案（不传则使用 label）。
  shortLabel?: string;
  // 可选：选项下方辅助说明。
  description?: string;
  // 可选：左侧状态圆点颜色类名（如 "bg-emerald-500"）。
  dotClass?: string;
  // 可选：禁用该选项。
  disabled?: boolean;
};

export type SelectSize = "xs" | "sm" | "md";

export type SelectProps<T extends string = string> = {
  // 当前选中值。
  value: T;
  // 可选项列表。
  options: SelectOption<T>[];
  // 选中变更回调。
  onChange: (value: T) => void;
  // 未匹配到选项时的占位文案。
  placeholder?: string;
  // 尺寸规格：xs=24px，sm=28px（与工具条对齐），md=32px（表单常用）。
  size?: SelectSize;
  // 是否禁用。
  disabled?: boolean;
  // 悬停提示文案。
  title?: string;
  // 无障碍标签。
  ariaLabel?: string;
  // 触发器额外样式（如宽度 w-full）。
  className?: string;
  // 菜单最小宽度（像素，默认至少与触发器同宽）。
  minMenuWidth?: number;
};

const SIZE_CLASS_MAP: Record<SelectSize, string> = {
  xs: "h-6 px-1.5 text-[11px] rounded-md gap-1",
  sm: "h-7 px-2 text-[11.5px] rounded-md gap-1.5",
  md: "h-8 px-2.5 text-[12px] rounded-lg gap-1.5"
};

// 全局统一 Select 控件：圆角轻量胶囊按钮 + Portal 浮层菜单（支持视口自动翻转与状态圆点）。
export function Select<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = "请选择",
  size = "sm",
  disabled = false,
  title,
  ariaLabel,
  className = "",
  minMenuWidth = 140
}: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number; minWidth: number } | null>(
    null
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) || null,
    [options, value]
  );

  // 打开或关闭下拉菜单，并基于视口剩余空间自动决定向下或向上展开。
  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const resolvedMinWidth = Math.max(rect.width, minMenuWidth);
      const maxLeft = Math.max(8, window.innerWidth - resolvedMinWidth - 8);
      const left = Math.min(rect.left, maxLeft);
      const spaceBelow = window.innerHeight - rect.bottom;
      const openUpward = spaceBelow < 220 && rect.top > spaceBelow; // 行内注释：底部空间不足时自动向上翻转。
      setMenuPos(
        openUpward
          ? { left, bottom: Math.max(8, window.innerHeight - rect.top + 4), minWidth: resolvedMinWidth }
          : { left, top: rect.bottom + 4, minWidth: resolvedMinWidth }
      );
    }
    setOpen(true);
  };

  // 点击外部或按 Esc 收起菜单；窗口滚动时同步收起避免位置漂移。
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const handleScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return; // 行内注释：菜单自身内部滚动时不关闭。
      setOpen(false);
    };

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open]);

  const sizeClasses = SIZE_CLASS_MAP[size];
  const triggerDisplayText = selectedOption ? (selectedOption.shortLabel || selectedOption.label) : placeholder;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={toggleOpen}
        title={title}
        aria-label={ariaLabel || title}
        aria-expanded={open}
        className={`inline-flex shrink-0 items-center justify-between border border-base-300/80 bg-base-100 font-medium text-neutral whitespace-nowrap transition-colors hover:bg-base-200/70 focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${sizeClasses} ${className}`.trim()}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          {selectedOption?.dotClass && (
            <span className={`h-2 w-2 shrink-0 rounded-full ${selectedOption.dotClass}`} />
          )}
          <span className="truncate">{triggerDisplayText}</span>
        </span>
        <ChevronDown size={12} className="shrink-0 text-neutral/55" />
      </button>

      {open &&
        menuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              left: menuPos.left,
              top: menuPos.top,
              bottom: menuPos.bottom,
              minWidth: menuPos.minWidth
            }}
            className="fixed z-[170] max-h-72 max-w-[320px] overflow-y-auto rounded-xl border border-base-300 bg-base-100 p-1 shadow-xl"
          >
            {options.map((opt) => {
              const selected = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => {
                    if (opt.disabled) return;
                    setOpen(false);
                    if (opt.value !== value) {
                      onChange(opt.value);
                    }
                  }}
                  className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                    selected ? "bg-primary/10 text-primary" : "text-neutral hover:bg-base-200/80"
                  }`}
                >
                  {opt.dotClass && (
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${opt.dotClass}`} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2 text-[12px] font-medium">
                      <span className="truncate">{opt.label}</span>
                      {selected && <Check size={12} className="shrink-0" />}
                    </div>
                    {opt.description && (
                      <p className="mt-0.5 text-[10.5px] leading-snug text-neutral/60">{opt.description}</p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
