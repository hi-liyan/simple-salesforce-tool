import {
  BookMarked,
  BookmarkPlus,
  Braces,
  Eraser,
  FastForward,
  Gauge,
  Play,
  Sparkles,
  Square,
  WrapText
} from "lucide-react";
import {
  ToolbarButton,
  ToolbarDivider,
  ToolbarGroup,
  TransactionControl
} from "../../../../components/DataGrid/components/toolbar";
import { DataSourceSelector } from "../../../../components/DataSourceSelector";
import type { SalesforceSource } from "../../../../types";

// 控制台事务模式类型（对齐 DBX：Auto / Manual / Smart）。
export type ConsoleTransactionMode = "auto" | "manual" | "smart";

type ConsoleToolbarProps = {
  // 是否正在执行查询。
  loading: boolean;
  // 当前编辑器是否有内容。
  hasContent: boolean;
  // 当前驱动是否支持多语句批量执行。
  supportsMultiStatement: boolean;
  // 当前驱动是否支持 EXPLAIN 执行计划。
  supportsExplain: boolean;
  // 当前驱动是否支持交互式会话事务。
  supportsInteractiveTransaction?: boolean;
  // 当前事务模式。
  transactionMode?: ConsoleTransactionMode;
  // 当前是否存在未提交事务。
  inTransaction?: boolean;
  // 未提交 SQL 摘要列表。
  uncommittedSqls?: string[];
  // 事务提交/回滚中。
  transactionBusy?: boolean;
  // 当前查询语言展示标签（SQL / SOQL）。
  queryLanguageLabel: string;
  // 是否开启自动换行。
  wordWrapEnabled: boolean;
  // 全部可用数据源列表。
  sources: SalesforceSource[];
  // 当前控制台绑定的数据源 ID。
  selectedSourceId: string;
  // 执行当前/选中语句。
  onExecuteCurrent: () => void;
  // 执行全部语句。
  onExecuteAll: () => void;
  // 停止当前查询。
  onStopQuery: () => void;
  // 执行 EXPLAIN。
  onExplain: () => void;
  // 格式化语句。
  onFormat: () => void;
  // 切换自动换行。
  onToggleWordWrap: () => void;
  // 清空编辑器。
  onClear: () => void;
  // 保存当前或选中 SQL。
  onSaveSql?: () => void;
  // 打开已保存 SQL 检索库。
  onOpenSavedSqlLibrary?: () => void;
  // 切换当前控制台绑定数据源。
  onChangeSource: (sourceId: string) => void;
  // 切换当前事务模式。
  onChangeTransactionMode?: (mode: ConsoleTransactionMode) => void;
  // 提交挂起事务。
  onCommitTransaction?: () => void;
  // 回滚挂起事务。
  onRollbackTransaction?: () => void;
  // 变量面板是否已展开。
  variablesPanelOpen?: boolean;
  // 当前识别到的占位符变量数量。
  variableCount?: number;
  // 切换右侧变量面板显示状态。
  onToggleVariablesPanel?: () => void;
};

// 控制台顶部紧凑操作栏：复用统一 ToolbarButton / ToolbarGroup / TransactionControl，与数据查询页完全对齐。
export function ConsoleToolbar({
  loading,
  hasContent,
  supportsMultiStatement,
  supportsExplain,
  supportsInteractiveTransaction = false,
  transactionMode = "auto",
  inTransaction = false,
  uncommittedSqls = [],
  transactionBusy = false,
  queryLanguageLabel,
  wordWrapEnabled,
  sources,
  selectedSourceId,
  onExecuteCurrent,
  onExecuteAll,
  onStopQuery,
  onExplain,
  onFormat,
  onToggleWordWrap,
  onClear,
  onSaveSql,
  onOpenSavedSqlLibrary,
  onChangeSource,
  onChangeTransactionMode,
  onCommitTransaction,
  onRollbackTransaction,
  variablesPanelOpen = false,
  variableCount = 0,
  onToggleVariablesPanel
}: ConsoleToolbarProps) {
  const keepEditorFocus: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    event.preventDefault(); // 行内注释：点击编辑区工具条按钮时不抢走 CodeMirror 焦点。
  };

  return (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-base-300 bg-base-100 px-2.5">
      {/* 左侧主操作区：执行控制 | 编辑辅助 | SQL 收藏 | 交互式会话事务。 */}
      <div className="flex min-w-max items-center">
        {/* 分组 ①：执行控制 */}
        <ToolbarGroup>
          <ToolbarButton
            title="执行当前或选中语句 (Ctrl/Cmd + Enter)"
            ariaLabel="执行当前或选中语句"
            disabled={loading}
            icon={<Play size={14} fill="currentColor" />}
            className="!text-emerald-600 hover:!bg-emerald-500/12"
            onMouseDown={keepEditorFocus}
            onClick={onExecuteCurrent}
          />
          {supportsMultiStatement && (
            <ToolbarButton
              title="执行全部语句 (Ctrl/Cmd + Shift + Enter)"
              ariaLabel="执行全部语句"
              disabled={loading}
              icon={<FastForward size={14} />}
              className="!text-sky-600 hover:!bg-sky-500/12"
              onMouseDown={keepEditorFocus}
              onClick={onExecuteAll}
            />
          )}
          <ToolbarButton
            title="停止当前查询"
            ariaLabel="停止查询"
            tone={loading ? "danger" : "default"}
            disabled={!loading}
            icon={<Square size={12} fill="currentColor" />}
            onClick={onStopQuery}
          />
        </ToolbarGroup>

        <ToolbarDivider />

        {/* 分组 ②：编辑辅助 */}
        <ToolbarGroup>
          <ToolbarButton
            title={`格式化 ${queryLanguageLabel} (Ctrl/Cmd + Alt + L)`}
            ariaLabel={`格式化 ${queryLanguageLabel}`}
            disabled={loading || !hasContent}
            icon={<Sparkles size={14} />}
            onMouseDown={keepEditorFocus}
            onClick={onFormat}
          />
          {supportsExplain && (
            <ToolbarButton
              title="查看当前语句执行计划 (EXPLAIN)"
              ariaLabel="执行计划"
              disabled={loading || !hasContent}
              icon={<Gauge size={14} />}
              onMouseDown={keepEditorFocus}
              onClick={onExplain}
            />
          )}
          <ToolbarButton
            title={wordWrapEnabled ? "关闭自动换行" : "开启自动换行"}
            ariaLabel="切换自动换行"
            tone={wordWrapEnabled ? "active" : "default"}
            icon={<WrapText size={14} />}
            onMouseDown={keepEditorFocus}
            onClick={onToggleWordWrap}
          />
          <ToolbarButton
            title="清空编辑器"
            ariaLabel="清空编辑器"
            disabled={loading || !hasContent}
            icon={<Eraser size={14} />}
            onMouseDown={keepEditorFocus}
            onClick={onClear}
          />
        </ToolbarGroup>

        {/* 分组 ③：SQL 收藏与库 */}
        {(onSaveSql || onOpenSavedSqlLibrary) && (
          <>
            <ToolbarDivider />
            <ToolbarGroup>
              {onSaveSql && (
                <ToolbarButton
                  title="保存当前或选中 SQL 到常用库"
                  ariaLabel="保存常用 SQL"
                  disabled={loading || !hasContent}
                  icon={<BookmarkPlus size={14} />}
                  onMouseDown={keepEditorFocus}
                  onClick={onSaveSql}
                />
              )}
              {onOpenSavedSqlLibrary && (
                <ToolbarButton
                  title="查询已保存 SQL"
                  ariaLabel="查询已保存 SQL"
                  icon={<BookMarked size={14} />}
                  onClick={onOpenSavedSqlLibrary}
                />
              )}
            </ToolbarGroup>
          </>
        )}

        {/* 分组 ④：交互式会话事务（复用统一 TransactionControl，与数据查询页完全一致）。 */}
        {supportsInteractiveTransaction && (
          <>
            <ToolbarDivider />
            <TransactionControl
              loading={loading}
              transaction={{
                mode: transactionMode,
                inTransaction,
                uncommittedCount: uncommittedSqls.length,
                uncommittedSqls,
                busy: transactionBusy,
                onChangeMode: (nextMode) => onChangeTransactionMode?.(nextMode),
                onCommit: () => onCommitTransaction?.(),
                onRollback: () => onRollbackTransaction?.()
              }}
            />
          </>
        )}
      </div>

      {/* 右侧辅助面板开关、语言徽章与数据源选择器。 */}
      <div className="flex min-w-max shrink-0 items-center gap-1.5">
        {onToggleVariablesPanel && (
          <ToolbarButton
            title="展开/收起右侧变量与上下文面板"
            tone={variablesPanelOpen ? "active" : "default"}
            icon={<Braces size={13} />}
            label="变量"
            badge={variableCount > 0 ? variableCount : undefined}
            onClick={onToggleVariablesPanel}
          />
        )}
        <span className="rounded bg-base-200 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-neutral/70">
          {queryLanguageLabel}
        </span>
        <DataSourceSelector
          sources={sources}
          selectedSourceId={selectedSourceId}
          disabled={loading}
          compact
          allowClear={false}
          placeholder="绑定数据源"
          onChange={onChangeSource}
        />
      </div>
    </div>
  );
}
