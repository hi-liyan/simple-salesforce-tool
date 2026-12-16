import React, { useState } from "react";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";
import {
  buildQueryPaginationState,
  normalizeQueryPageSize,
  PAGE_SIZE_PRESET_VALUES,
  resolveQueryPageSizeOption
} from "../../logic/queryPagination.ts";
import { ToolbarButton } from "./ToolbarButton.tsx";

export type DataGridPaginationProps = {
  // 查询总数：用于生成分页范围与总量文案。
  totalSize: number;
  // 当前页已加载行数：用于生成当前页尾范围。
  loadedRowCount: number;
  // 当前每页条数：用于分页器下拉与范围计算。
  pageSize: number;
  // 当前结果偏移量：用于生成当前页起始范围与按钮状态。
  currentOffset: number;
  // 修改每页条数：用于回写 QueryPanel 当前 limit。
  onPageSizeChange?: (pageSize: number) => void;
  // 分页导航：用于首页/上一页/下一页/末页触发重查。
  onPageNavigate?: (action: "first" | "previous" | "next" | "last") => void;
  // 额外样式。
  className?: string;
};

// 统一 DataGrid 分页控件：承载首页/上一页/每页条数（含行内自定义输入）/范围文案/下一页/末页。
export function DataGridPagination({
  totalSize,
  loadedRowCount,
  pageSize,
  currentOffset,
  onPageSizeChange,
  onPageNavigate,
  className = ""
}: DataGridPaginationProps) {
  // 自定义条数选项标识。
  const CUSTOM_PAGE_SIZE_OPTION = "__custom__";
  // 是否处于行内自定义条数输入模式。
  const [editingCustom, setEditingCustom] = useState(false);
  // 行内自定义条数输入值。
  const [customDraft, setCustomDraft] = useState(String(pageSize));

  // 计算当前分页状态。
  const paginationState = React.useMemo(
    () =>
      buildQueryPaginationState({
        totalSize,
        loadedRowCount,
        pageSize,
        currentOffset
      }),
    [currentOffset, loadedRowCount, pageSize, totalSize]
  );

  // 识别当前条数是预设值还是自定义值。
  const pageSizeOption = React.useMemo(() => resolveQueryPageSizeOption(pageSize), [pageSize]);

  // 提交行内自定义 Page Size。
  const commitCustomPageSize = () => {
    setEditingCustom(false);
    if (!onPageSizeChange) return;
    const parsed = Number(customDraft.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return; // 行内注释：无效输入直接忽略并回退原值。
    onPageSizeChange(normalizeQueryPageSize(parsed, pageSizeOption.value));
  };

  return (
    <div className={`inline-flex shrink-0 items-center gap-0.5 text-[11.5px] text-neutral/65 ${className}`.trim()}>
      <ToolbarButton
        title="首页"
        disabled={!paginationState.canGoFirst || !onPageNavigate}
        icon={<ChevronsLeft size={13} />}
        onClick={() => onPageNavigate?.("first")}
      />
      <ToolbarButton
        title="上一页"
        disabled={!paginationState.canGoPrevious || !onPageNavigate}
        icon={<ChevronLeft size={13} />}
        onClick={() => onPageNavigate?.("previous")}
      />
      {editingCustom ? (
        <input
          type="number"
          min={1}
          max={2000}
          autoFocus
          value={customDraft}
          onChange={(event) => setCustomDraft(event.target.value)}
          onBlur={commitCustomPageSize}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              commitCustomPageSize();
            } else if (event.key === "Escape") {
              setEditingCustom(false);
            }
          }}
          className="input input-bordered input-xs h-6 w-[70px] rounded-md border-primary bg-base-100 px-1.5 text-[11.5px] font-medium text-neutral focus:outline-none"
          title="输入自定义条数（1-2000），回车确认"
          aria-label="自定义每页条数"
        />
      ) : (
        <select
          className="select select-bordered select-xs h-6 min-h-[24px] w-[70px] rounded-md border-base-300 bg-base-100 px-1.5 text-[11.5px] font-medium text-neutral focus:border-primary focus:outline-none"
          value={pageSizeOption.kind === "custom" ? CUSTOM_PAGE_SIZE_OPTION : String(pageSizeOption.value)}
          onChange={(event) => {
            const nextValue = event.target.value;
            if (!onPageSizeChange) return;
            if (nextValue === CUSTOM_PAGE_SIZE_OPTION) {
              setCustomDraft(String(pageSizeOption.value));
              setEditingCustom(true);
              return;
            }
            onPageSizeChange(normalizeQueryPageSize(Number(nextValue), pageSizeOption.value)); // 行内注释：预设值直接归一化回写。
          }}
          title="每页显示条数"
          aria-label="每页显示条数"
        >
          {PAGE_SIZE_PRESET_VALUES.map((value) => (
            <option key={`page-size-${value}`} value={value}>
              {value}
            </option>
          ))}
          {pageSizeOption.kind === "custom" && <option value={CUSTOM_PAGE_SIZE_OPTION}>{pageSizeOption.value}</option>}
          <option value={CUSTOM_PAGE_SIZE_OPTION}>自定义...</option>
        </select>
      )}
      <div className="mx-1 inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
        <span className="font-semibold text-neutral">{paginationState.rangeLabel}</span>
        <span>{paginationState.totalLabel}</span>
      </div>
      <ToolbarButton
        title="下一页"
        disabled={!paginationState.canGoNext || !onPageNavigate}
        icon={<ChevronRight size={13} />}
        onClick={() => onPageNavigate?.("next")}
      />
      <ToolbarButton
        title="末页"
        disabled={!paginationState.canGoLast || !onPageNavigate}
        icon={<ChevronsRight size={13} />}
        onClick={() => onPageNavigate?.("last")}
      />
    </div>
  );
}
