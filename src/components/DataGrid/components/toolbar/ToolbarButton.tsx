import React from "react";

// 统一工具条按钮语义变体。
export type ToolbarButtonTone = "default" | "active" | "primary" | "danger" | "warning";

export type ToolbarButtonProps = {
  // 悬停提示文案（禁用态也通过外层 span 正常显示）。
  title: string;
  // 无障碍标签，默认与 title 保持一致。
  ariaLabel?: string;
  // 视觉语义色调。
  tone?: ToolbarButtonTone;
  // 是否禁用按钮。
  disabled?: boolean;
  // 点击回调。
  onClick?: () => void;
  // 鼠标按下回调（如用于阻止编辑器工具条抢占焦点）。
  onMouseDown?: React.MouseEventHandler<HTMLButtonElement>;
  // 图标节点（推荐 14–15px lucide-react）。
  icon: React.ReactNode;
  // 可选简短文字标签（如 “保存 (3)”）。
  label?: string;
  // 可选轻量计数角标（如选中行数）。
  badge?: number | string;
  // 额外 className。
  className?: string;
};

// 根据语义色调返回按钮样式类名。
function resolveToneClasses(tone: ToolbarButtonTone): string {
  switch (tone) {
    case "active":
      return "bg-primary/12 text-primary hover:bg-primary/18";
    case "primary":
      return "bg-primary text-primary-content hover:bg-primary/90 shadow-sm";
    case "danger":
      return "text-error hover:bg-error/10";
    case "warning":
      return "text-amber-700 hover:bg-amber-500/12";
    default:
      return "text-neutral/80 hover:bg-base-200/85 hover:text-neutral";
  }
}

// 统一 DataGrid 工具条按钮：固定高度与圆角，禁用态仍可展示 title 原因。
export function ToolbarButton({
  title,
  ariaLabel,
  tone = "default",
  disabled = false,
  onClick,
  onMouseDown,
  icon,
  label,
  badge,
  className = ""
}: ToolbarButtonProps) {
  const hasText = Boolean(label) || (badge !== undefined && badge !== "" && badge !== 0);
  const sizeClass = hasText ? "h-7 px-2 gap-1.5" : "h-7 w-7 px-0"; // 行内注释：纯图标按钮保持正方形，带文案时自动适配横向留白。
  const toneClass = resolveToneClasses(tone);

  return (
    <span className="inline-flex shrink-0" title={title}>
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel || title}
        onClick={onClick}
        onMouseDown={onMouseDown}
        className={`inline-flex shrink-0 items-center justify-center rounded-md text-[11.5px] font-medium whitespace-nowrap transition-colors focus:outline-none disabled:pointer-events-none disabled:opacity-35 ${sizeClass} ${toneClass} ${className}`.trim()}
      >
        <span className="inline-flex shrink-0 items-center justify-center">{icon}</span>
        {label && <span>{label}</span>}
        {badge !== undefined && badge !== "" && badge !== 0 && (
          <span
            className={`inline-flex min-w-[16px] items-center justify-center rounded px-1 text-[10px] leading-[15px] font-semibold ${
              tone === "primary"
                ? "bg-white/25 text-primary-content"
                : tone === "danger"
                  ? "bg-error/15 text-error"
                  : "bg-base-300/70 text-neutral/80"
            }`}
          >
            {badge}
          </span>
        )}
      </button>
    </span>
  );
}
