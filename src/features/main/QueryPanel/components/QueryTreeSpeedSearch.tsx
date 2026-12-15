import { Database, Search, Table2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SalesforceSource } from "../../../../types";
import type { QuerySourceObjectSearchResult } from "../logic/sourceObjectSearch.ts";

// Speed Search 统一结果项：同时支持“数据源”与“聚焦数据源下的对象/表”。
export type SpeedSearchItem =
  | {
      kind: "source";
      key: string;
      source: SalesforceSource;
      primaryText: string;
      secondaryText: string;
    }
  | {
      kind: "object";
      key: string;
      result: QuerySourceObjectSearchResult;
    };

type QueryTreeSpeedSearchProps = {
  // 浮层是否打开。
  open: boolean;
  // 当前搜索关键字。
  keyword: string;
  // 当前是否在异步检索对象列表。
  loading: boolean;
  // 全部数据源列表（用于本地实时筛选数据源）。
  sources: SalesforceSource[];
  // 当前聚焦数据源名称（用于结果分组提示）。
  focusedSourceName: string;
  // 当前聚焦数据源下的对象/表匹配结果。
  objectResults: QuerySourceObjectSearchResult[];
  // 更新搜索关键字。
  onKeywordChange: (value: string) => void;
  // 关闭 Speed Search 浮层并清空关键字。
  onClose: () => void;
  // 选择某条数据源结果。
  onSelectSource: (source: SalesforceSource) => void;
  // 选择某条对象/表结果。
  onSelectObject: (item: QuerySourceObjectSearchResult) => void;
};

// 拆分带括号的显示名称，主标题显示连接名，副标题弱化展示账号或实例信息。
export function splitSourceDisplayLabel(rawLabel: string): { primary: string; secondary: string } {
  const trimmed = rawLabel.trim();
  const match = trimmed.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
  if (!match) {
    return { primary: trimmed, secondary: "" };
  }
  return { primary: match[1].trim(), secondary: match[2].trim() };
}

// JetBrains Speed Search 风格浮动搜索胶囊：平时隐藏零占位，树内直接打字即呼出。
export function QueryTreeSpeedSearch({
  open,
  keyword,
  loading,
  sources,
  focusedSourceName,
  objectResults,
  onKeywordChange,
  onClose,
  onSelectSource,
  onSelectObject
}: QueryTreeSpeedSearchProps) {
  // 输入框引用：唤起后自动聚焦并将光标移至末尾（避免覆盖首个输入字符）。
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 当前键盘高亮的结果下标。
  const [activeIndex, setActiveIndex] = useState(0);

  const normalizedKeyword = keyword.trim().toLowerCase();

  // 合并数据源匹配项与对象/表匹配项，统一支持上下方向键与回车确认。
  const items = useMemo<SpeedSearchItem[]>(() => {
    const list: SpeedSearchItem[] = [];
    if (normalizedKeyword) {
      for (const source of sources) {
        const displayName = source.name || "";
        const haystack = `${displayName} ${source.instanceUrl || ""} ${source.sourceType || ""}`.toLowerCase();
        if (!haystack.includes(normalizedKeyword)) continue;
        const { primary, secondary } = splitSourceDisplayLabel(displayName);
        list.push({
          kind: "source",
          key: `source:${source.id}`,
          source,
          primaryText: primary,
          secondaryText: secondary || source.sourceType
        });
      }
    }

    for (const result of objectResults) {
      list.push({
        kind: "object",
        key: `object:${result.sourceId}:${result.objectName}`,
        result
      });
    }
    return list;
  }, [normalizedKeyword, objectResults, sources]);

  // 结果变更时重置高亮下标到首项。
  useEffect(() => {
    setActiveIndex(0);
  }, [normalizedKeyword, items.length]);

  // 打开时自动聚焦并把光标放到末尾。
  useEffect(() => {
    if (!open) return;
    const frameId = window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [open]);

  if (!open) return null;

  const hasSourceItems = items.some((item) => item.kind === "source");
  const hasObjectItems = items.some((item) => item.kind === "object");

  // 触发指定结果项。
  function handleActivateItem(item: SpeedSearchItem) {
    if (item.kind === "source") {
      onSelectSource(item.source); // 行内注释：聚焦并定位到目标数据源节点。
    } else {
      onSelectObject(item.result); // 行内注释：打开目标对象/表并同步左树定位。
    }
    onClose();
  }

  return (
    /* 浮动搜索容器：锚定在树内容顶部，避免常驻输入框挤占垂直空间。 */
    <div className="pointer-events-none absolute inset-x-2 top-2 z-30 flex flex-col gap-1.5">
      <div className="pointer-events-auto flex items-center gap-1.5 rounded-lg border border-primary/40 bg-base-100/95 px-2.5 py-1.5 shadow-lg backdrop-blur-md">
        {/* 搜索图标。 */}
        <Search size={13} className="shrink-0 text-primary/75" />
        {/* 实时过滤输入框。 */}
        <input
          ref={inputRef}
          type="text"
          value={keyword}
          placeholder="搜索数据源或表..."
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className="w-full min-w-0 bg-transparent text-[12px] text-base-content outline-none placeholder:text-neutral/45"
          onChange={(event) => onKeywordChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
              return;
            }
            if (event.key === "ArrowDown" && items.length > 0) {
              event.preventDefault();
              setActiveIndex((prev) => (prev + 1) % items.length);
              return;
            }
            if (event.key === "ArrowUp" && items.length > 0) {
              event.preventDefault();
              setActiveIndex((prev) => (prev <= 0 ? items.length - 1 : prev - 1));
              return;
            }
            if (event.key === "Enter" && items.length > 0) {
              event.preventDefault();
              const target = items[activeIndex] || items[0];
              handleActivateItem(target);
            }
          }}
        />
        {/* 清空并关闭按钮。 */}
        <button
          type="button"
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-neutral/50 transition-colors hover:bg-base-200 hover:text-neutral"
          aria-label="关闭搜索"
          title="关闭搜索 (Esc)"
          onClick={onClose}
        >
          <X size={12} />
        </button>
      </div>

      {/* 结果面板：仅在输入非空时浮现。 */}
      {normalizedKeyword ? (
        <div className="pointer-events-auto max-h-64 overflow-y-auto rounded-lg border border-base-300/90 bg-base-100/98 p-1 shadow-xl backdrop-blur-md">
          {!loading && items.length === 0 ? (
            <div className="px-2.5 py-2.5 text-center text-[12px] text-neutral/55">
              未找到匹配的数据源或对象
            </div>
          ) : null}

          {hasSourceItems ? (
            <div className="px-2 pb-0.5 pt-1 text-[10px] font-semibold tracking-wide text-neutral/45">
              数据源
            </div>
          ) : null}
          {items.map((item, idx) => {
            const isFirstObject =
              item.kind === "object" && (idx === 0 || items[idx - 1].kind !== "object");
            const active = idx === activeIndex;

            return (
              <div key={item.key}>
                {isFirstObject && hasObjectItems ? (
                  <div className="mt-1 px-2 pb-0.5 pt-1 text-[10px] font-semibold tracking-wide text-neutral/45">
                    {focusedSourceName ? `${focusedSourceName} 下的对象` : "对象"}
                  </div>
                ) : null}
                <button
                  type="button"
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors ${
                    active ? "bg-primary/10 text-primary" : "text-base-content hover:bg-base-200/70"
                  }`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => handleActivateItem(item)}
                >
                  {item.kind === "source" ? (
                    <Database size={13} className="shrink-0 text-neutral/55" />
                  ) : (
                    <Table2 size={13} className="shrink-0 text-neutral/55" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">
                      {item.kind === "source" ? item.primaryText : item.result.objectName}
                    </div>
                    {(item.kind === "source" ? item.secondaryText : item.result.secondaryText) ? (
                      <div className="truncate text-[10px] text-neutral/50">
                        {item.kind === "source" ? item.secondaryText : item.result.secondaryText}
                      </div>
                    ) : null}
                  </div>
                  {item.kind === "object" && !item.result.queryable ? (
                    <span className="shrink-0 rounded bg-base-200 px-1.5 py-0.5 text-[10px] text-neutral/60">
                      不可查询
                    </span>
                  ) : null}
                </button>
              </div>
            );
          })}

          {loading ? (
            <div className="px-2.5 py-1.5 text-[11px] text-neutral/50">正在检索对象...</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
