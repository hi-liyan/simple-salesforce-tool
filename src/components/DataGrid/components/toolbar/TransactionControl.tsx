import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ListChecks, RotateCcw } from "lucide-react";
import { Select, type SelectOption } from "../../../Select.tsx";
import { ToolbarButton } from "./ToolbarButton.tsx";
import { ToolbarGroup } from "./ToolbarGroup.tsx";

export type TransactionModeValue = "auto" | "manual" | "smart";

// 交互式会话事务控制配置（由支持事务的数据源驱动注入）。
export type DataGridTransactionConfig = {
  // 当前事务模式。
  mode: TransactionModeValue;
  // 是否存在未提交数据库事务。
  inTransaction: boolean;
  // 已写入事务但未提交的语句数。
  uncommittedCount: number;
  // 可选：未提交 SQL 摘要列表（传入时支持点击查看语句清单弹层）。
  uncommittedSqls?: string[];
  // 事务请求处理中。
  busy?: boolean;
  // 切换事务模式。
  onChangeMode: (mode: TransactionModeValue) => void;
  // 提交挂起事务。
  onCommit: () => void;
  // 回滚挂起事务。
  onRollback: () => void;
};

const TRANSACTION_MODE_OPTIONS: SelectOption<TransactionModeValue>[] = [
  {
    value: "auto",
    shortLabel: "Auto",
    label: "自动 (Auto)",
    description: "保存变更后立即提交事务",
    dotClass: "bg-emerald-500"
  },
  {
    value: "manual",
    shortLabel: "Manual",
    label: "手动 (Manual)",
    description: "保存写入挂起事务，需手动提交或回滚",
    dotClass: "bg-amber-500"
  },
  {
    value: "smart",
    shortLabel: "Smart",
    label: "智能 (Smart)",
    description: "查询不锁表，写操作自动开启挂起事务",
    dotClass: "bg-sky-500"
  }
];

type TransactionControlProps = {
  // 事务控制配置。
  transaction: DataGridTransactionConfig;
  // 宿主表格是否处于加载中。
  loading?: boolean;
};

// 统一 DataGrid 交互式事务控件：复用全局 Select + 提交/回滚/未提交语句弹层按钮。
export function TransactionControl({ transaction, loading = false }: TransactionControlProps) {
  const [logOpen, setLogOpen] = useState(false);
  const [logPos, setLogPos] = useState<{ left: number; top: number } | null>(null);
  const logTriggerRef = useRef<HTMLDivElement | null>(null);
  const logPanelRef = useRef<HTMLDivElement | null>(null);

  const currentOption =
    TRANSACTION_MODE_OPTIONS.find((item) => item.value === transaction.mode) || TRANSACTION_MODE_OPTIONS[0];
  const modeSwitchDisabled = loading || Boolean(transaction.busy) || transaction.inTransaction;

  // 点击外部或按 Esc 关闭未提交语句弹层。
  useEffect(() => {
    if (!logOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (logTriggerRef.current?.contains(target) || logPanelRef.current?.contains(target)) {
        return;
      }
      setLogOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLogOpen(false);
    };
    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [logOpen]);

  // 打开或收起未提交语句清单弹层。
  const toggleLog = () => {
    if (logOpen) {
      setLogOpen(false);
      return;
    }
    const rect = logTriggerRef.current?.getBoundingClientRect();
    if (rect) {
      setLogPos({
        left: Math.min(rect.left, Math.max(8, window.innerWidth - 328)),
        top: rect.bottom + 4
      });
    }
    setLogOpen(true);
  };

  return (
    <ToolbarGroup highlighted={transaction.inTransaction}>
      <Select
        size="sm"
        value={transaction.mode}
        options={TRANSACTION_MODE_OPTIONS}
        disabled={modeSwitchDisabled}
        ariaLabel="事务模式"
        minMenuWidth={240}
        title={
          transaction.inTransaction
            ? `当前处于 ${currentOption.label} 未提交事务，请先提交或回滚`
            : `事务模式：${currentOption.label}（点击切换）`
        }
        onChange={transaction.onChangeMode}
      />

      {transaction.inTransaction && (
        <>
          <ToolbarButton
            title={`提交当前挂起事务 (COMMIT，已执行 ${transaction.uncommittedCount} 条)`}
            tone="primary"
            disabled={loading || Boolean(transaction.busy)}
            icon={<Check size={13} />}
            label={`提交 (${transaction.uncommittedCount})`}
            onClick={transaction.onCommit}
          />
          <ToolbarButton
            title="回滚当前挂起事务 (ROLLBACK)"
            tone="danger"
            disabled={loading || Boolean(transaction.busy)}
            icon={<RotateCcw size={13} />}
            label="回滚"
            onClick={transaction.onRollback}
          />
          {transaction.uncommittedSqls && (
            <div ref={logTriggerRef} className="inline-flex">
              <ToolbarButton
                title="查看未提交事务语句清单"
                tone={logOpen ? "active" : "default"}
                icon={<ListChecks size={13} />}
                onClick={toggleLog}
              />
            </div>
          )}
        </>
      )}

      {logOpen &&
        logPos &&
        transaction.uncommittedSqls &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={logPanelRef}
            style={{ left: logPos.left, top: logPos.top }}
            className="fixed z-[160] w-[320px] rounded-xl border border-base-300 bg-base-100 p-2.5 shadow-xl"
          >
            <div className="mb-1.5 flex items-center justify-between border-b border-base-200 pb-1">
              <span className="text-[11.5px] font-semibold text-neutral">
                未提交事务语句 ({transaction.uncommittedSqls.length})
              </span>
              <button
                type="button"
                className="text-[11px] text-neutral/60 hover:text-neutral"
                onClick={() => setLogOpen(false)}
              >
                关闭
              </button>
            </div>
            {transaction.uncommittedSqls.length === 0 ? (
              <div className="py-2 text-[11px] text-neutral/60">当前会话已开启事务，暂无写操作记录。</div>
            ) : (
              <div className="max-h-44 space-y-1 overflow-y-auto font-mono text-[11px] text-neutral/80">
                {transaction.uncommittedSqls.map((sql, idx) => (
                  <div
                    key={`${idx}-${sql.slice(0, 16)}`}
                    className="truncate rounded bg-base-200/60 px-2 py-1"
                    title={sql}
                  >
                    {idx + 1}. {sql}
                  </div>
                ))}
              </div>
            )}
          </div>,
          document.body
        )}
    </ToolbarGroup>
  );
}
