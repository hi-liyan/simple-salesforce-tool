import React from "react";

type ToolbarGroupProps = {
  // 分组内按钮或控件。
  children: React.ReactNode;
  // 是否以高亮胶囊容器强调该分组（如存在待提交变更）。
  highlighted?: boolean;
  // 额外 className。
  className?: string;
};

// 工具条竖向分隔线：统一视觉分组边界。
export function ToolbarDivider() {
  return <div className="mx-1 h-4 w-px shrink-0 bg-base-300/90" aria-hidden="true" />;
}

// 工具条逻辑分组容器：保证同组控件间距紧凑、语义明确。
export function ToolbarGroup({ children, highlighted = false, className = "" }: ToolbarGroupProps) {
  return (
    <div
      className={`inline-flex shrink-0 items-center gap-0.5 ${
        highlighted
          ? "rounded-lg border border-primary/25 bg-primary/6 px-1 py-0.5"
          : ""
      } ${className}`.trim()}
    >
      {children}
    </div>
  );
}
