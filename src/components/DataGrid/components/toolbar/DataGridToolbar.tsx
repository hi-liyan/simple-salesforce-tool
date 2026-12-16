import React from "react";
import {
  Code2,
  Columns3,
  Download,
  FileCode2,
  Filter,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Trash2,
  Undo2
} from "lucide-react";
import { DataGridPagination, type DataGridPaginationProps } from "./DataGridPagination.tsx";
import { ToolbarButton } from "./ToolbarButton.tsx";
import { ToolbarDivider, ToolbarGroup } from "./ToolbarGroup.tsx";
import { TransactionControl, type DataGridTransactionConfig } from "./TransactionControl.tsx";

export type { DataGridTransactionConfig } from "./TransactionControl.tsx";

export type DataGridToolbarProps = {
  // 加载中状态（控制刷新图标旋转与操作禁用）。
  loading?: boolean;
  // 工具栏背景色（支持数据源主题色透传）。
  backgroundColor?: string;
  // 刷新当前数据回调（传入时显示刷新按钮）。
  onRefresh?: () => void;
  // 刷新按钮提示文案。
  refreshTitle?: string;
  // 分页配置（传入时显示完整分页器，否则仅显示 rowCountLabel）。
  pagination?: DataGridPaginationProps;
  // 非分页模式下的行数统计文案（如 “共 12 行”）。
  rowCountLabel?: string;
  // 只读状态与提示原因（有值时在工具条展示紧凑只读徽章并禁用写入按钮）。
  readOnly?: boolean;
  readOnlyReason?: string;
  // 新建行回调。
  onCreateRow?: () => void;
  createDisabledReason?: string;
  // 删除选中行回调与选中数量。
  onDeleteSelected?: () => void;
  selectedCount?: number;
  deleteDisabledReason?: string;
  // 未提交变更数量（大于 0 时激活高亮变更胶囊组）。
  dirtyCount?: number;
  // 预览待提交变更 SQL 回调。
  onPreviewChanges?: () => void;
  // 放弃本地未提交变更回调。
  onDiscardChanges?: () => void;
  // 保存/提交变更回调。
  onSaveChanges?: () => void;
  saveDisabledReason?: string;
  // 筛选栏/查询栏切换。
  filterVisible?: boolean;
  onToggleFilter?: () => void;
  // 导出数据回调。
  onExport?: () => void;
  exportDisabled?: boolean;
  exportTitle?: string;
  // 右侧结构/DDL 抽屉按钮。
  showDdlButton?: boolean;
  ddlActive?: boolean;
  ddlTitle?: string;
  onToggleDdl?: () => void;
  // 右侧字段列表/SOQL 抽屉按钮。
  showFieldsButton?: boolean;
  fieldsActive?: boolean;
  fieldsTitle?: string;
  onToggleFields?: () => void;
  // 执行日志面板按钮。
  showLogsButton?: boolean;
  logsActive?: boolean;
  onToggleLogs?: () => void;
  // 交互式事务控制配置（可选，仅支持交互式事务的数据源传入）。
  transaction?: DataGridTransactionConfig;
  // 额外右侧自定义插槽。
  rightExtra?: React.ReactNode;
  // 额外容器 className。
  className?: string;
};

// 统一 DataGrid 顶部工具条：严格按「分页/刷新 | 行操作 | 变更提交 | 筛选/导出 | 结构/面板」五大区域分组。
export function DataGridToolbar({
  loading = false,
  backgroundColor,
  onRefresh,
  refreshTitle = "刷新当前结果",
  pagination,
  rowCountLabel,
  readOnly = false,
  readOnlyReason = "",
  onCreateRow,
  createDisabledReason,
  onDeleteSelected,
  selectedCount = 0,
  deleteDisabledReason,
  dirtyCount = 0,
  onPreviewChanges,
  onDiscardChanges,
  onSaveChanges,
  saveDisabledReason,
  filterVisible,
  onToggleFilter,
  onExport,
  exportDisabled = false,
  exportTitle = "导出数据",
  showDdlButton = false,
  ddlActive = false,
  ddlTitle,
  onToggleDdl,
  showFieldsButton = false,
  fieldsActive = false,
  fieldsTitle,
  onToggleFields,
  showLogsButton = false,
  logsActive = false,
  onToggleLogs,
  transaction,
  rightExtra,
  className = ""
}: DataGridToolbarProps) {
  const hasDirtyChanges = dirtyCount > 0;
  const hasRowActions = Boolean(onCreateRow || onDeleteSelected);
  const hasMutationActions = Boolean(onPreviewChanges || onDiscardChanges || onSaveChanges);
  const hasViewTools = Boolean(onToggleFilter || onExport);
  const hasRightPanels = Boolean(showDdlButton || showFieldsButton || showLogsButton || rightExtra);

  return (
    <div
      className={`flex h-9 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-base-300 px-2.5 ${className}`.trim()}
      style={backgroundColor ? { backgroundColor } : undefined}
    >
      {/* 左侧主操作区：分页/刷新、行编辑、变更提交、筛选与导出。 */}
      <div className="flex min-w-max items-center">
        {/* 分组 ①：刷新与分页/统计 */}
        {(onRefresh || pagination || rowCountLabel) && (
          <ToolbarGroup>
            {onRefresh && (
              <ToolbarButton
                title={refreshTitle}
                disabled={loading}
                icon={<RefreshCw size={14} className={loading ? "animate-spin" : ""} />}
                onClick={onRefresh}
              />
            )}
            {pagination && <DataGridPagination {...pagination} />}
            {!pagination && rowCountLabel && (
              <span className="px-1.5 text-[11.5px] font-medium text-neutral/65 whitespace-nowrap tabular-nums">
                {rowCountLabel}
              </span>
            )}
          </ToolbarGroup>
        )}

        {/* 分组 ②：行数据增删 */}
        {hasRowActions && (
          <>
            <ToolbarDivider />
            <ToolbarGroup>
              {onCreateRow && (
                <ToolbarButton
                  title={readOnly ? (readOnlyReason || "当前结果集只读") : (createDisabledReason || "新建行")}
                  disabled={loading || readOnly || Boolean(createDisabledReason)}
                  icon={<Plus size={15} />}
                  onClick={onCreateRow}
                />
              )}
              {onDeleteSelected && (
                <ToolbarButton
                  title={
                    readOnly
                      ? (readOnlyReason || "当前结果集只读")
                      : (deleteDisabledReason || `删除选中行（${selectedCount}）`)
                  }
                  tone={selectedCount > 0 && !readOnly ? "danger" : "default"}
                  disabled={loading || readOnly || selectedCount === 0 || Boolean(deleteDisabledReason)}
                  icon={<Trash2 size={14} />}
                  badge={selectedCount > 0 ? selectedCount : undefined}
                  onClick={onDeleteSelected}
                />
              )}
            </ToolbarGroup>
          </>
        )}

        {/* 分组 ③：变更提交（预览 / 放弃 / 保存），有未提交变更时高亮成胶囊组。 */}
        {hasMutationActions && (
          <>
            <ToolbarDivider />
            <ToolbarGroup highlighted={hasDirtyChanges}>
              {onPreviewChanges && (
                <ToolbarButton
                  title={hasDirtyChanges ? "预览变更 SQL" : "暂无待提交变更"}
                  disabled={loading || !hasDirtyChanges}
                  icon={<FileCode2 size={14} />}
                  onClick={onPreviewChanges}
                />
              )}
              {onDiscardChanges && (
                <ToolbarButton
                  title={hasDirtyChanges ? "放弃全部未提交变更" : "暂无待放弃变更"}
                  tone={hasDirtyChanges ? "warning" : "default"}
                  disabled={loading || !hasDirtyChanges}
                  icon={<Undo2 size={14} />}
                  onClick={onDiscardChanges}
                />
              )}
              {onSaveChanges && (
                <ToolbarButton
                  title={
                    saveDisabledReason ||
                    (hasDirtyChanges ? `保存并提交 ${dirtyCount} 项变更` : "暂无待保存变更")
                  }
                  tone={hasDirtyChanges && !saveDisabledReason ? "primary" : "default"}
                  disabled={loading || !hasDirtyChanges || Boolean(saveDisabledReason)}
                  icon={<Save size={14} />}
                  label={hasDirtyChanges ? `保存 (${dirtyCount})` : undefined}
                  onClick={onSaveChanges}
                />
              )}
            </ToolbarGroup>
          </>
        )}

        {/* 分组 ④：交互式会话事务（紧邻本地变更提交区，保证编辑 -> 保存 -> 提交/回滚在同一视觉动线）。 */}
        {transaction && (
          <>
            <ToolbarDivider />
            <TransactionControl transaction={transaction} loading={loading} />
          </>
        )}

        {/* 分组 ⑤：筛选与导出 */}
        {hasViewTools && (
          <>
            <ToolbarDivider />
            <ToolbarGroup>
              {onToggleFilter && (
                <ToolbarButton
                  title={filterVisible ? "隐藏筛选栏" : "显示筛选栏"}
                  tone={filterVisible ? "active" : "default"}
                  disabled={loading}
                  icon={<Filter size={14} />}
                  onClick={onToggleFilter}
                />
              )}
              {onExport && (
                <ToolbarButton
                  title={exportTitle}
                  disabled={loading || exportDisabled}
                  icon={<Download size={14} />}
                  onClick={onExport}
                />
              )}
            </ToolbarGroup>
          </>
        )}

        {/* 只读状态徽章 */}
        {readOnly && (
          <>
            <ToolbarDivider />
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-base-200/80 px-1.5 py-0.5 text-[11px] text-neutral/65 whitespace-nowrap"
              title={readOnlyReason || "当前结果集只读，无法直接编辑"}
            >
              <Lock size={11} />
              只读
            </span>
          </>
        )}
      </div>

      {/* 右侧辅助面板区：结构 DDL / 字段与 SOQL / 执行日志。 */}
      {hasRightPanels && (
        <div className="flex min-w-max shrink-0 items-center">
          <ToolbarGroup>
            {showDdlButton && onToggleDdl && (
              <ToolbarButton
                title={ddlTitle || (ddlActive ? "隐藏表结构 DDL" : "查看表结构 DDL")}
                tone={ddlActive ? "active" : "default"}
                disabled={loading}
                icon={<Code2 size={14} />}
                onClick={onToggleDdl}
              />
            )}
            {showFieldsButton && onToggleFields && (
              <ToolbarButton
                title={fieldsTitle || (fieldsActive ? "隐藏字段列表" : "显示字段列表")}
                tone={fieldsActive ? "active" : "default"}
                disabled={loading}
                icon={<Columns3 size={14} />}
                onClick={onToggleFields}
              />
            )}
            {showLogsButton && onToggleLogs && (
              <ToolbarButton
                title={logsActive ? "隐藏执行日志" : "显示执行日志"}
                tone={logsActive ? "active" : "default"}
                disabled={loading}
                icon={<ScrollText size={14} />}
                onClick={onToggleLogs}
              />
            )}
            {rightExtra}
          </ToolbarGroup>
        </div>
      )}
    </div>
  );
}
