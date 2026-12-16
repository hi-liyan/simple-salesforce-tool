import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, RotateCcw } from "lucide-react";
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
  // 事务请求处理中。
  busy?: boolean;
  // 切换事务模式。
  onChangeMode: (mode: TransactionModeValue) => void;
  // 提交挂起事务。
  onCommit: () => void;
  // 回滚挂起事务。
  onRollback: () => void;
};

type TransactionModeOption = {
  // 模式值。
  value: TransactionModeValue;
  // 紧凑按钮展示文案。
  shortLabel: string;
  // 菜单标题。
  label: string;
  // 菜单说明。
  description: string;
  // 状态指示点样式。
  dotClass: string;
};

const TRANSACTION_MODE_OPTIONS: TransactionModeOption[] = [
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

// 统一 DataGrid 交互式事务控件：自定义下拉菜单 + 提交/回滚按钮，避免原生 select 箭头错位。
export function TransactionControl({ transaction, loading = false }: TransactionControlProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const currentOption =
    TRANSACTION_MODE_OPTIONS.find((item) => item.value === transaction.mode) || TRANSACTION_MODE_OPTIONS[0];
  const modeSwitchDisabled = loading || Boolean(transaction.busy) || transaction.inTransaction;

  // 打开模式下拉菜单并基于按钮计算浮层坐标（Portal 渲染避免被横向滚动容器裁剪）。
  const toggleMenu = () => {
    if (modeSwitchDisabled) return;
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      setMenuPos({
        left: Math.min(rect.left, Math.max(8, window.innerWidth - 248)),
        top: rect.bottom + 4
      });
    }
    setMenuOpen(true);
  };

  // 点击外部或按 Esc 关闭菜单。
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <ToolbarGroup highlighted={transaction.inTransaction}>
      <button
        ref={triggerRef}
        type="button"
        disabled={modeSwitchDisabled}
        onClick={toggleMenu}
        aria-label="事务模式"
        aria-expanded={menuOpen}
        title={
          transaction.inTransaction
            ? `当前处于 ${currentOption.label} 未提交事务，请先提交或回滚`
            : `事务模式：${currentOption.label}（点击切换）`
        }
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-base-300/80 bg-base-100 px-2 text-[11.5px] font-medium text-neutral whitespace-nowrap transition-colors hover:bg-base-200/70 focus:outline-none disabled:cursor-not-allowed disabled:opacity-65"
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${currentOption.dotClass}`} />
        <span>{currentOption.shortLabel}</span>
        <ChevronDown size={12} className="shrink-0 text-neutral/55" />
      </button>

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
        </>
      )}

      {menuOpen &&
        menuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            style={{ left: menuPos.left, top: menuPos.top }}
            className="fixed z-[160] w-[240px] rounded-xl border border-base-300 bg-base-100 p-1 shadow-xl"
          >
            {TRANSACTION_MODE_OPTIONS.map((opt) => {
              const selected = opt.value === transaction.mode;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    if (!selected) {
                      transaction.onChangeMode(opt.value);
                    }
                  }}
                  className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                    selected ? "bg-primary/10 text-primary" : "text-neutral hover:bg-base-200/80"
                  }`}
                >
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${opt.dotClass}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1 text-[12px] font-medium">
                      <span>{opt.label}</span>
                      {selected && <Check size={12} className="shrink-0" />}
                    </div>
                    <p className="mt-0.5 text-[10.5px] leading-snug text-neutral/60">{opt.description}</p>
                  </div>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </ToolbarGroup>
  );
}
