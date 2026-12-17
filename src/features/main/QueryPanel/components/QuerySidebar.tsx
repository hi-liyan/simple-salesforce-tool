import { Crosshair, FoldVertical, Plus, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ObjectDdl, ObjectDescribe, SalesforceObject, SalesforceSource } from "../../../../types";
import { useAppStore } from "../../../../store/useAppStore";
import { emitOpenSourceModal } from "../../../source-manager/sourceModalEvents.ts";
import type { QuerySourceObjectSearchResult } from "../logic/sourceObjectSearch.ts";
import { QuerySourceTree } from "./QuerySourceTree";
import { QueryTreeSpeedSearch } from "./QueryTreeSpeedSearch";

type QuerySidebarProps = {
  // 数据源列表。
  sources: SalesforceSource[];
  // 当前选中的数据源 ID。
  selectedSourceId: string;
  // 页面级加载状态。
  pageLoading: boolean;
  // 当前页面已持有的对象列表加载状态：作为聚焦数据源缓存复用。
  objectsLoading: boolean;
  // 打开认证窗口回调。
  onOpenAuthWindow: () => void;
  // 兼容层：新增数据源后仍可复用外层数据源更新逻辑。
  onChangeSource: (sourceId: string) => void;
  // 兼容层：新增数据源后刷新 source 列表。
  onRefreshSources: (sourceId?: string, options?: { skipObjectFetch?: boolean }) => void;
  // 打开查询控制台回调（支持携带初始 SQL）。
  onOpenConsole?: (source?: SalesforceSource, initialSql?: string) => void;
  // 侧边栏提示消息回调。
  onShowMessage?: (message: string) => void;
  // 当前页面已持有的对象列表：用于给树组件复用已缓存数据。
  objects: SalesforceObject[];
  // 当前激活对象名。
  activeTabObjectName: string;
  // 打开对象回调：支持显式携带发起 source。
  onOpenObject: (item: SalesforceObject, source?: SalesforceSource) => void;
  // 点击不可查询徽标回调。
  onNotQueryableObjectClick?: (item: SalesforceObject) => void;
  // 刷新指定 MySQL 对象的字段元数据与 DDL。
  onRefreshMysqlObjectMetadata: (objectName: string, sourceId?: string) => Promise<{ describe: ObjectDescribe; ddl: ObjectDdl }>;
  // 对象列表展示模式（保留兼容入参）。
  objectListMode?: "list" | "tree";
  // 当前激活工作区对应的树定位目标。
  activeWorkspaceTreeTarget?: { kind: "data" | "console"; sourceId: string; objectName?: string } | null;
};

type QuerySourceTreeActions = {
  refreshFocusedSource: () => Promise<void>;
  collapseAllSources: () => void;
  getFocusedSourceId: () => string;
  locateNodeByTarget: (target: { sourceId: string; objectName?: string }) => Promise<void>;
  searchFocusedSourceObjects: (keyword: string) => Promise<QuerySourceObjectSearchResult[]>;
  openObjectByTarget: (target: { sourceId: string; objectName: string }) => Promise<void>;
};

// 左侧栏：紧凑工具栏 + 统一多数据源树 + JetBrains Speed Search 浮动搜索。
export function QuerySidebar({
  sources,
  selectedSourceId,
  objectsLoading,
  onOpenAuthWindow,
  onRefreshSources,
  onOpenConsole,
  onShowMessage,
  objects,
  activeTabObjectName,
  onOpenObject,
  onNotQueryableObjectClick,
  onRefreshMysqlObjectMetadata,
  activeWorkspaceTreeTarget
}: QuerySidebarProps) {
  // 左侧树动作句柄：由树组件回传刷新、折叠、定位与对象检索能力。
  const treeActionsRef = useRef<QuerySourceTreeActions | null>(null);
  // 浮动 Speed Search 是否展开（平时隐藏不占垂直空间）。
  const [speedSearchOpen, setSpeedSearchOpen] = useState(false);
  // 浮动搜索关键字（同时筛选数据源与当前聚焦数据源下的对象/表）。
  const [searchKeyword, setSearchKeyword] = useState("");
  // 聚焦数据源下的对象/表检索结果。
  const [searchResults, setSearchResults] = useState<QuerySourceObjectSearchResult[]>([]);
  // 异步对象检索加载态。
  const [searchLoading, setSearchLoading] = useState(false);
  // 左树当前聚焦数据源：由树组件实时回传。
  const [treeFocusedSourceId, setTreeFocusedSourceId] = useState("");
  // 搜索请求序号：仅允许最后一轮结果回写。
  const searchRequestSeqRef = useRef(0);
  // 当前聚焦数据源 ID。
  const focusedSourceId = treeFocusedSourceId || selectedSourceId;
  // 当前聚焦数据源信息。
  const focusedSource = useMemo(
    () => sources.find((source) => source.id === focusedSourceId) || null,
    [focusedSourceId, sources]
  );

  // 接收左树动作句柄。
  const handleTreeReady = useCallback((actions: QuerySourceTreeActions) => {
    treeActionsRef.current = actions;
  }, []);

  // 打开浮动 Speed Search（支持从树内直接打字传入首字符）。
  const handleTypeToSearch = useCallback((initialChar: string) => {
    setSpeedSearchOpen(true);
    setSearchKeyword((prev) => `${prev}${initialChar}`);
  }, []);

  // 关闭浮动 Speed Search 并清空状态。
  const handleCloseSpeedSearch = useCallback(() => {
    searchRequestSeqRef.current += 1;
    setSpeedSearchOpen(false);
    setSearchKeyword("");
    setSearchResults([]);
    setSearchLoading(false);
  }, []);

  // 延迟检索当前聚焦数据源下的对象/表（同时本地数据源列表过滤在 Speed Search 内实时执行）。
  useEffect(() => {
    const normalizedKeyword = searchKeyword.trim();
    const normalizedFocusedSourceId = String(focusedSourceId || "").trim();
    const currentTreeActions = treeActionsRef.current;

    if (!speedSearchOpen || !normalizedKeyword || !normalizedFocusedSourceId || !currentTreeActions) {
      searchRequestSeqRef.current += 1;
      const clearTimer = window.setTimeout(() => {
        setSearchResults([]);
        setSearchLoading(false);
      }, 0);
      return () => window.clearTimeout(clearTimer);
    }

    const currentSeq = searchRequestSeqRef.current + 1;
    searchRequestSeqRef.current = currentSeq;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || searchRequestSeqRef.current !== currentSeq) return;
      setSearchLoading(true);
      void (async () => {
        try {
          const results = await currentTreeActions.searchFocusedSourceObjects(normalizedKeyword);
          if (!cancelled && searchRequestSeqRef.current === currentSeq) {
            setSearchResults(results);
          }
        } catch {
          if (!cancelled && searchRequestSeqRef.current === currentSeq) {
            setSearchResults([]);
          }
        } finally {
          if (!cancelled && searchRequestSeqRef.current === currentSeq) {
            setSearchLoading(false);
          }
        }
      })();
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [focusedSourceId, searchKeyword, speedSearchOpen]);

  // 选中 Speed Search 中的某个数据源：定位并聚焦到该数据源节点。
  const handleSelectSearchSource = useCallback((source: SalesforceSource) => {
    if (!treeActionsRef.current) return;
    void treeActionsRef.current.locateNodeByTarget({ sourceId: source.id });
  }, []);

  // 选中 Speed Search 中的某个对象/表：定位左树并打开工作区 Tab。
  const handleSelectSearchObject = useCallback(
    (item: QuerySourceObjectSearchResult) => {
      void (async () => {
        if (treeActionsRef.current) {
          await treeActionsRef.current.openObjectByTarget({
            sourceId: item.sourceId,
            objectName: item.objectName
          });
          return;
        }
        const fallbackSource = sources.find((source) => source.id === item.sourceId) || focusedSource;
        if (!fallbackSource) return;
        onOpenObject(
          {
            name: item.objectName,
            label: item.label,
            comment: item.secondaryText,
            queryable: item.queryable,
            createable: false,
            updateable: false,
            deletable: false
          },
          fallbackSource
        );
      })();
    },
    [focusedSource, onOpenObject, sources]
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 紧凑树顶栏工具栏：移除常驻大搜索框，提供主流数据库客户端高频快捷动作。 */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-base-300/70 px-2.5">
        {/* 左侧标题与连接总数。 */}
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-[11px] font-semibold tracking-wide text-base-content/75">数据源</span>
          <span className="rounded-full bg-base-200 px-1.5 py-[1px] text-[10px] font-medium text-base-content/55">
            {sources.length}
          </span>
        </div>

        {/* 右侧图标工具栏：新建 / 定位当前 / 刷新 / 全部折叠 / 搜索。 */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-md text-neutral/65 transition-colors hover:bg-base-200 hover:text-primary"
            title="新建连接"
            aria-label="新建连接"
            onClick={() => emitOpenSourceModal("create")}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            disabled={!activeWorkspaceTreeTarget?.sourceId}
            className="flex h-6 w-6 items-center justify-center rounded-md text-neutral/65 transition-colors hover:bg-base-200 hover:text-neutral disabled:opacity-35 disabled:hover:bg-transparent"
            title="定位当前打开的对象"
            aria-label="定位当前打开的对象"
            onClick={() => {
              if (!activeWorkspaceTreeTarget?.sourceId) return;
              void treeActionsRef.current?.locateNodeByTarget({
                sourceId: activeWorkspaceTreeTarget.sourceId,
                objectName: activeWorkspaceTreeTarget.objectName
              });
            }}
          >
            <Crosshair size={13} />
          </button>
          <button
            type="button"
            disabled={!focusedSourceId}
            className="flex h-6 w-6 items-center justify-center rounded-md text-neutral/65 transition-colors hover:bg-base-200 hover:text-neutral disabled:opacity-35 disabled:hover:bg-transparent"
            title="刷新当前数据源 (F5)"
            aria-label="刷新当前数据源"
            onClick={() => void treeActionsRef.current?.refreshFocusedSource()}
          >
            <RefreshCw size={12.5} />
          </button>
          <button
            type="button"
            disabled={sources.length === 0}
            className="flex h-6 w-6 items-center justify-center rounded-md text-neutral/65 transition-colors hover:bg-base-200 hover:text-neutral disabled:opacity-35 disabled:hover:bg-transparent"
            title="全部折叠"
            aria-label="全部折叠"
            onClick={() => treeActionsRef.current?.collapseAllSources()}
          >
            <FoldVertical size={13} />
          </button>
          <button
            type="button"
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              speedSearchOpen
                ? "bg-primary/10 text-primary"
                : "text-neutral/65 hover:bg-base-200 hover:text-neutral"
            }`}
            title="快速搜索（也可直接在树上打字）"
            aria-label="快速搜索"
            onClick={() => {
              if (speedSearchOpen) {
                handleCloseSpeedSearch();
              } else {
                setSpeedSearchOpen(true);
              }
            }}
          >
            <Search size={13} />
          </button>
        </div>
      </div>

      {/* 统一树区域 + 无焦点呼出的浮动 Speed Search。 */}
      <div className="relative min-h-0 flex-1 pb-2 pt-1">
        <QueryTreeSpeedSearch
          open={speedSearchOpen}
          keyword={searchKeyword}
          loading={searchLoading}
          sources={sources}
          focusedSourceName={focusedSource?.name || ""}
          objectResults={searchResults}
          onKeywordChange={setSearchKeyword}
          onClose={handleCloseSpeedSearch}
          onSelectSource={handleSelectSearchSource}
          onSelectObject={handleSelectSearchObject}
        />

        <QuerySourceTree
          sources={sources}
          selectedSourceId={selectedSourceId}
          objectsLoading={objectsLoading}
          objects={objects}
          activeTabObjectName={activeTabObjectName}
          onOpenObject={onOpenObject}
          onOpenConsole={onOpenConsole}
          onOpenAuthWindow={onOpenAuthWindow}
          onNotify={(message) => onShowMessage?.(message)}
          onRefreshMysqlObjectMetadata={onRefreshMysqlObjectMetadata}
          onRefreshSourceWorkspace={async (sourceId) => {
            await onRefreshSources(sourceId, { skipObjectFetch: true }); // 行内注释：工作区同步阶段只复用已刷新的对象缓存，不重复拉取列表。
          }}
          onNotQueryableObjectClick={onNotQueryableObjectClick}
          onFocusedSourceChange={(nextSourceId) => {
            setTreeFocusedSourceId(nextSourceId);
            useAppStore.getState().setFocusedSourceId(nextSourceId); // 行内注释：同步左侧树聚焦数据源到全局瞬态，供 AI 助手与底部状态栏对齐。
          }}
          onTypeToSearch={handleTypeToSearch}
          onReady={handleTreeReady}
        />
      </div>
    </div>
  );
}
