import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { api } from "../../../../api";
import { openContextMenu } from "../../../../components/context-menu";
import { getDataSourceDriver } from "../../../../drivers/registry";
import type { BackupScope, SalesforceObject, SalesforceSource, VirtualView } from "../../../../types";
import { useSourceTreeState, type QueryTreeRenderNode } from "../hooks/useSourceTreeState.ts";
import { getSourceColor } from "../logic/sourceColor.ts";
import type { QuerySourceObjectSearchResult } from "../logic/sourceObjectSearch.ts";
import { buildSourceTreeContextMenuEntries } from "../logic/sourceTreeContextMenu.ts";
import { emitDeleteSourceRequest, emitOpenSourceModal } from "../../../source-manager/sourceModalEvents.ts";
import { TableDesignerModal } from "../../../table-designer/TableDesignerModal.tsx";
import { DataExportModal } from "../../../data-export/DataExportModal.tsx";
import { DatabaseBackupModal } from "../../../data-export/DatabaseBackupModal.tsx";
import { QuerySourceTreeNode } from "./QuerySourceTreeNode";
import { SchemaDdlModal } from "./SchemaDdlModal.tsx";
import { VirtualViewModal } from "./VirtualViewModal.tsx";

type QuerySourceTreeProps = {
  // 全部数据源。
  sources: SalesforceSource[];
  // 兼容层：当前页面已持有的 sourceId。
  selectedSourceId: string;
  // 兼容层：当前页面已持有的对象列表。
  objects: SalesforceObject[];
  // 兼容层：当前页面对象列表加载态。
  objectsLoading: boolean;
  // 当前激活对象身份。
  activeTabObjectName: string;
  // 打开对象回调。
  onOpenObject: (item: SalesforceObject, source?: SalesforceSource) => void;
  // 打开查询控制台回调（支持携带初始 SQL）。
  onOpenConsole?: (source?: SalesforceSource, initialSql?: string) => void;
  // 打开 OAuth 授权窗口回调。
  onOpenAuthWindow?: () => void;
  // 提示消息回调。
  onNotify?: (message: string, tone?: "success" | "error") => void;
  // 刷新指定 MySQL 表的字段元数据与 DDL。
  onRefreshMysqlObjectMetadata: (objectName: string, sourceId?: string) => Promise<unknown>;
  // 强刷指定数据源后同步工作区缓存与已打开 Tab。
  onRefreshSourceWorkspace?: (sourceId: string) => Promise<void>;
  // 不可查询对象提示。
  onNotQueryableObjectClick?: (item: SalesforceObject) => void;
  // 当前聚焦数据源变化：供上层侧边栏实时同步搜索范围与动作上下文。
  onFocusedSourceChange?: (sourceId: string) => void;
  // 树容器内直接打字时回调：用于无焦点唤起浮动 Speed Search。
  onTypeToSearch?: (initialChar: string) => void;
  // 对外暴露树操作能力。
  onReady?: (actions: {
    refreshFocusedSource: () => Promise<void>;
    collapseAllSources: () => void;
    getFocusedSourceId: () => string;
    locateNodeByTarget: (target: { sourceId: string; objectName?: string }) => Promise<void>;
    searchFocusedSourceObjects: (keyword: string) => Promise<QuerySourceObjectSearchResult[]>;
    openObjectByTarget: (target: { sourceId: string; objectName: string }) => Promise<void>;
  }) => void;
};

type QuerySourceTreeBranchProps = {
  nodes: QueryTreeRenderNode[];
  level: number;
  expandedNodeIdSet: ReadonlySet<string>;
  sourceAccentColorById: Record<string, string>;
  treeState: ReturnType<typeof useSourceTreeState>["treeState"];
  activeTabObjectName: string;
  onNodeClick: ReturnType<typeof useSourceTreeState>["onNodeClick"];
  onNodeDoubleClick: (node: QueryTreeRenderNode) => void | Promise<void>;
  onToggleNode: (node: QueryTreeRenderNode) => void | Promise<void>;
  onNodeContextMenu?: (event: ReactMouseEvent<HTMLDivElement>, node: QueryTreeRenderNode) => void;
  onQuickOpenConsole?: (sourceId: string) => void;
  onQuickRefreshSource?: (sourceId: string) => void;
  getObjectTooltip?: (node: QueryTreeRenderNode) => string;
  registerNodeElement: (nodeId: string, element: HTMLDivElement | null) => void;
};

// 扁平化当前所有可见节点，供键盘方向键导航使用。
function flattenVisibleTreeNodes(
  nodes: QueryTreeRenderNode[],
  expandedNodeIdSet: ReadonlySet<string>,
  parentId: string | null = null,
  acc: Array<{ node: QueryTreeRenderNode; parentId: string | null }> = []
): Array<{ node: QueryTreeRenderNode; parentId: string | null }> {
  for (const node of nodes) {
    acc.push({ node, parentId });
    if (expandedNodeIdSet.has(node.id) && node.children && node.children.length > 0) {
      flattenVisibleTreeNodes(node.children, expandedNodeIdSet, node.id, acc);
    }
  }
  return acc;
}

// 递归树分支。
function QuerySourceTreeBranch({
  nodes,
  level,
  expandedNodeIdSet,
  sourceAccentColorById,
  treeState,
  activeTabObjectName,
  onNodeClick,
  onNodeDoubleClick,
  onToggleNode,
  onNodeContextMenu,
  onQuickOpenConsole,
  onQuickRefreshSource,
  getObjectTooltip,
  registerNodeElement
}: QuerySourceTreeBranchProps) {
  return (
    <>
      {nodes.map((node) => {
        const sourceAccentColor = sourceAccentColorById[node.sourceId] || "";
        const isOpen = expandedNodeIdSet.has(node.id);
        const childNodes = node.children || [];

        return (
          <div key={node.id}>
            <QuerySourceTreeNode
              node={node}
              level={level}
              isOpen={isOpen}
              sourceAccentColor={sourceAccentColor}
              treeState={treeState}
              activeTabObjectName={activeTabObjectName}
              onNodeClick={onNodeClick}
              onNodeDoubleClick={onNodeDoubleClick}
              onToggleNode={onToggleNode}
              onNodeContextMenu={onNodeContextMenu}
              onQuickOpenConsole={onQuickOpenConsole}
              onQuickRefreshSource={onQuickRefreshSource}
              getObjectTooltip={getObjectTooltip}
              registerNodeElement={registerNodeElement}
            />

            {isOpen && childNodes.length > 0 && (
              <QuerySourceTreeBranch
                nodes={childNodes}
                level={level + 1}
                expandedNodeIdSet={expandedNodeIdSet}
                sourceAccentColorById={sourceAccentColorById}
                treeState={treeState}
                activeTabObjectName={activeTabObjectName}
                onNodeClick={onNodeClick}
                onNodeDoubleClick={onNodeDoubleClick}
                onToggleNode={onToggleNode}
                onNodeContextMenu={onNodeContextMenu}
                onQuickOpenConsole={onQuickOpenConsole}
                onQuickRefreshSource={onQuickRefreshSource}
                getObjectTooltip={getObjectTooltip}
                registerNodeElement={registerNodeElement}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

// 左侧多数据源树：统一展示所有 source、按需懒加载子节点、四级 DBX 风格右键菜单。
export function QuerySourceTree({
  sources,
  selectedSourceId,
  objects,
  objectsLoading,
  activeTabObjectName,
  onOpenObject,
  onOpenConsole,
  onOpenAuthWindow,
  onNotify,
  onRefreshMysqlObjectMetadata,
  onRefreshSourceWorkspace,
  onNotQueryableObjectClick,
  onFocusedSourceChange,
  onTypeToSearch,
  onReady
}: QuerySourceTreeProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodeElementMapRef = useRef<Record<string, HTMLDivElement | null>>({});
  const [pendingScrollNodeId, setPendingScrollNodeId] = useState("");

  // 提取数据源自定义强调色（用于左侧 3px 细色条，避免整行铺底干扰错误态）。
  const sourceAccentColorById = useMemo(
    () =>
      sources.reduce<Record<string, string>>((acc, source) => {
        const sourceColor = getSourceColor(source);
        acc[source.id] = sourceColor || "";
        return acc;
      }, {}),
    [sources]
  );

  // 表结构设计器弹窗状态（新建表 / 编辑表结构）。
  const [tableDesignerModal, setTableDesignerModal] = useState<{
    open: boolean;
    sourceId: string;
    tableName: string | null;
  }>({ open: false, sourceId: "", tableName: null });

  // 多格式全表导出弹窗状态。
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    sourceId: string;
    objectName: string;
  }>({ open: false, sourceId: "", objectName: "" });

  // 数据库逻辑 SQL 备份弹窗状态。
  const [backupModal, setBackupModal] = useState<{
    open: boolean;
    sourceId: string;
    sourceName: string;
    scope: BackupScope;
    tableName?: string;
  }>({ open: false, sourceId: "", sourceName: "", scope: "database" });

  // 本地自定义虚拟视图新建/编辑弹窗状态。
  const [virtualViewModal, setVirtualViewModal] = useState<{
    open: boolean;
    sourceId: string;
    editingView: VirtualView | null;
  }>({ open: false, sourceId: "", editingView: null });

  // 存储过程/触发器/事件 DDL 查看弹窗状态。
  const [schemaDdlModal, setSchemaDdlModal] = useState<{
    open: boolean;
    title: string;
    ddlText: string;
    loading: boolean;
    errorText: string;
  }>({ open: false, title: "", ddlText: "", loading: false, errorText: "" });

  const {
    treeData,
    treeState,
    onNodeClick,
    onNodeDoubleClick,
    onToggleNode,
    refreshFocusedSource,
    refreshSourceById,
    refreshObjectColumns,
    refreshGroupItems,
    collapseSourceNodes,
    locateNodeByTarget: locateTreeNodeByTarget,
    searchFocusedSourceObjects,
    openObjectByTarget
  } = useSourceTreeState({
    sources,
    selectedSourceId,
    selectedSourceObjects: objects,
    selectedSourceObjectsLoading: objectsLoading,
    onOpenObject,
    onOpenVirtualView: (viewNode, source) => {
      onOpenConsole?.(source, viewNode.sqlText);
    },
    onNotQueryableObjectClick,
    onFocusedSourceChange
  });

  const expandedNodeIdSet = useMemo(() => new Set(treeState.expandedNodeIds), [treeState.expandedNodeIds]);
  const sourceMap = useMemo(() => new Map(sources.map((source) => [source.id, source])), [sources]);

  const registerNodeElement = useCallback((nodeId: string, element: HTMLDivElement | null) => {
    nodeElementMapRef.current[nodeId] = element;
  }, []);

  // 节点定位滚动。
  useEffect(() => {
    if (!pendingScrollNodeId) return;

    const scrollToTargetNode = () => {
      const targetElement = nodeElementMapRef.current[pendingScrollNodeId];
      if (!targetElement) return;
      targetElement.scrollIntoView({
        block: "nearest",
        inline: "nearest"
      });
      setPendingScrollNodeId("");
    };

    const frameId = window.requestAnimationFrame(scrollToTargetNode);
    return () => window.cancelAnimationFrame(frameId);
  }, [pendingScrollNodeId, treeData, treeState.expandedNodeIds]);

  const resolveObjectItemFromNode = useCallback(
    (node: QueryTreeRenderNode): SalesforceObject | null => {
      if (node.kind !== "object") return null;
      const objectItems = treeState.sourceObjectsById[node.sourceId] || [];
      return objectItems.find((item) => item.name === node.objectName) || null;
    },
    [treeState.sourceObjectsById]
  );

  const locateNodeByTarget = useCallback(
    async (target: { sourceId: string; objectName?: string }) => {
      const locateResult = await locateTreeNodeByTarget(target);
      if (!locateResult) return;
      setPendingScrollNodeId(locateResult.targetNodeId);
    },
    [locateTreeNodeByTarget]
  );

  // 一键折叠全部数据源及其已展开子节点。
  const collapseAllSources = useCallback(() => {
    for (const source of sources) {
      collapseSourceNodes(source.id);
    }
  }, [collapseSourceNodes, sources]);

  // Hover 快捷动作：打开指定数据源的查询控制台。
  const handleQuickOpenConsole = useCallback(
    (sourceId: string) => {
      const targetSource = sourceMap.get(sourceId);
      if (!targetSource) return;
      onOpenConsole?.(targetSource);
    },
    [onOpenConsole, sourceMap]
  );

  // Hover 快捷动作：刷新指定数据源结构。
  const handleQuickRefreshSource = useCallback(
    (sourceId: string) => {
      const targetSource = sourceMap.get(sourceId);
      if (!targetSource) return;
      void (async () => {
        try {
          await refreshSourceById(sourceId);
          if (onRefreshSourceWorkspace) {
            await onRefreshSourceWorkspace(sourceId);
          }
          onNotify?.(`已刷新数据源 ${targetSource.name}`, "success");
        } catch (error) {
          onNotify?.(`刷新数据源失败：${String(error)}`, "error");
        }
      })();
    },
    [onNotify, onRefreshSourceWorkspace, refreshSourceById, sourceMap]
  );

  // 树容器键盘导航 + Speed Search（直接打字即触发搜索）。
  const handleTreeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // 忽略输入框/文本域内的按键，避免干扰弹窗输入。
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      // F5 刷新当前聚焦数据源。
      if (event.key === "F5") {
        event.preventDefault();
        void refreshFocusedSource();
        return;
      }

      // 直接打字即搜索（单字符可打印键且无修饰键）。
      if (
        onTypeToSearch
        && !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && event.key.length === 1
        && event.key.trim().length > 0
      ) {
        event.preventDefault();
        onTypeToSearch(event.key); // 行内注释：无焦点唤起浮动 Speed Search 并填入首字符。
        return;
      }

      const visibleEntries = flattenVisibleTreeNodes(treeData, expandedNodeIdSet);
      if (visibleEntries.length === 0) return;

      const currentIndex = visibleEntries.findIndex((entry) => entry.node.id === treeState.selectedNodeId);
      const currentEntry = currentIndex >= 0 ? visibleEntries[currentIndex] : null;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextEntry = visibleEntries[Math.min(visibleEntries.length - 1, currentIndex + 1)];
        onNodeClick(nextEntry.node);
        setPendingScrollNodeId(nextEntry.node.id);
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        const prevIndex = currentIndex <= 0 ? 0 : currentIndex - 1;
        const prevEntry = visibleEntries[prevIndex];
        onNodeClick(prevEntry.node);
        setPendingScrollNodeId(prevEntry.node.id);
        return;
      }

      if (event.key === "ArrowRight" && currentEntry) {
        event.preventDefault();
        if (currentEntry.node.expandable && !expandedNodeIdSet.has(currentEntry.node.id)) {
          void onToggleNode(currentEntry.node);
          return;
        }
        const nextEntry = visibleEntries[currentIndex + 1];
        if (nextEntry && nextEntry.parentId === currentEntry.node.id) {
          onNodeClick(nextEntry.node);
          setPendingScrollNodeId(nextEntry.node.id);
        }
        return;
      }

      if (event.key === "ArrowLeft" && currentEntry) {
        event.preventDefault();
        if (currentEntry.node.expandable && expandedNodeIdSet.has(currentEntry.node.id)) {
          void onToggleNode(currentEntry.node);
          return;
        }
        if (currentEntry.parentId) {
          const parentEntry = visibleEntries.find((entry) => entry.node.id === currentEntry.parentId);
          if (parentEntry) {
            onNodeClick(parentEntry.node);
            setPendingScrollNodeId(parentEntry.node.id);
          }
        }
        return;
      }

      if (event.key === "Enter" && currentEntry) {
        event.preventDefault();
        void onNodeDoubleClick(currentEntry.node);
      }
    },
    [
      expandedNodeIdSet,
      onNodeClick,
      onNodeDoubleClick,
      onToggleNode,
      onTypeToSearch,
      refreshFocusedSource,
      treeData,
      treeState.selectedNodeId
    ]
  );

  useEffect(() => {
    onReady?.({
      refreshFocusedSource: async () => {
        const focusedSourceId = treeState.focusedSourceId;
        await refreshFocusedSource();
        if (!focusedSourceId || !onRefreshSourceWorkspace) return;
        await onRefreshSourceWorkspace(focusedSourceId);
      },
      collapseAllSources,
      getFocusedSourceId: () => treeState.focusedSourceId,
      locateNodeByTarget,
      searchFocusedSourceObjects,
      openObjectByTarget
    });
  }, [
    collapseAllSources,
    locateNodeByTarget,
    onReady,
    onRefreshSourceWorkspace,
    openObjectByTarget,
    refreshFocusedSource,
    searchFocusedSourceObjects,
    treeState.focusedSourceId
  ]);

  // 构建对象 tooltip：通过驱动能力声明决定展示格式，禁止硬编码分支。
  const getObjectTooltip = useCallback(
    (node: QueryTreeRenderNode): string => {
      const objectItem = resolveObjectItemFromNode(node);
      if (!objectItem) return "";
      const driver = getDataSourceDriver(node.sourceType);
      if (driver.capabilities.supportsDdl) {
        return [`表名: ${objectItem.name}`, `注释: ${objectItem.comment?.trim() || "-"}`].join("\n");
      }
      return [
        `名称: ${objectItem.name}`,
        `标签: ${objectItem.label}`,
        `可查询: ${objectItem.queryable ? "是" : "否"}`,
        `可新增: ${objectItem.createable ? "是" : "否"}`,
        `可更新: ${objectItem.updateable ? "是" : "否"}`,
        `可删除: ${objectItem.deletable ? "是" : "否"}`
      ].join("\n");
    },
    [resolveObjectItemFromNode]
  );

  // 统一通过全局单例右键菜单打开任意树节点上下文菜单（动作执行前引擎会自动关闭菜单）。
  const handleNodeContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, node: QueryTreeRenderNode) => {
      const source = sourceMap.get(node.sourceId);
      if (!source) return;
      const objectItem = resolveObjectItemFromNode(node);
      const entries = buildSourceTreeContextMenuEntries({
        node,
        source,
        objectItem,
        handlers: {
          onOpenObjectData: (targetSource, targetObject) => {
            if (!targetObject.queryable) {
              onNotQueryableObjectClick?.(targetObject);
              return;
            }
            onOpenObject(targetObject, targetSource);
          },
          onOpenConsole: (targetSource, initialSql) => {
            onOpenConsole?.(targetSource, initialSql);
          },
          onRefreshSource: (targetSource) => {
            void (async () => {
              try {
                await refreshSourceById(targetSource.id);
                if (onRefreshSourceWorkspace) {
                  await onRefreshSourceWorkspace(targetSource.id);
                }
                onNotify?.(`已刷新数据源 ${targetSource.name}`, "success");
              } catch (error) {
                onNotify?.(`刷新数据源失败：${String(error)}`, "error");
              }
            })();
          },
          onRefreshGroup: (targetSource, groupType) => {
            void (async () => {
              try {
                await refreshGroupItems(targetSource.id, groupType);
                onNotify?.(`已刷新 ${groupType} 列表`, "success");
              } catch (error) {
                onNotify?.(`刷新 ${groupType} 列表失败：${String(error)}`, "error");
              }
            })();
          },
          onTestSourceConnection: (targetSource) => {
            void (async () => {
              try {
                const secret = await api.getSourceSecretView(targetSource.id);
                const driver = getDataSourceDriver(targetSource.sourceType);
                const hydrated = driver.hydrateSourceSecrets(targetSource, secret);
                await api.testSourceConnection({
                  name: hydrated.name,
                  sourceType: hydrated.sourceType,
                  configJson: hydrated.configJson,
                  instanceUrl: hydrated.instanceUrl,
                  accessToken: hydrated.accessToken || "",
                  apiVersion: hydrated.apiVersion
                });
                onNotify?.(`数据源 ${targetSource.name} 连接正常`, "success");
              } catch (error) {
                onNotify?.(`连接测试失败：${String(error)}`, "error");
              }
            })();
          },
          onCollapseSource: (sourceId) => {
            collapseSourceNodes(sourceId);
          },
          onEditSource: (targetSource) => {
            emitOpenSourceModal("edit", targetSource);
          },
          onDuplicateSource: (targetSource) => {
            emitOpenSourceModal("duplicate", targetSource);
          },
          onDeleteSource: (targetSource) => {
            emitDeleteSourceRequest(targetSource);
          },
          onCreateTable: (targetSource) => {
            setTableDesignerModal({ open: true, sourceId: targetSource.id, tableName: null });
          },
          onEditTable: (targetSource, tableName) => {
            setTableDesignerModal({ open: true, sourceId: targetSource.id, tableName });
          },
          onExportTableData: (targetSource, tableName) => {
            setExportModal({ open: true, sourceId: targetSource.id, objectName: tableName });
          },
          onBackupDatabase: (targetSource) => {
            setBackupModal({
              open: true,
              sourceId: targetSource.id,
              sourceName: targetSource.name,
              scope: "database"
            });
          },
          onBackupTable: (targetSource, tableName) => {
            setBackupModal({
              open: true,
              sourceId: targetSource.id,
              sourceName: targetSource.name,
              scope: "table",
              tableName
            });
          },
          onOpenAuthWindow: () => {
            onOpenAuthWindow?.();
          },
          onRefreshObject: (targetSource, objectName) => {
            void (async () => {
              try {
                await refreshObjectColumns(targetSource.id, objectName);
                const driver = getDataSourceDriver(targetSource.sourceType);
                if (driver.capabilities.supportsDdl) {
                  await onRefreshMysqlObjectMetadata(objectName, targetSource.id);
                }
                onNotify?.(`已刷新表 ${objectName} 结构`, "success");
              } catch (error) {
                onNotify?.(`刷新表结构失败：${String(error)}`, "error");
              }
            })();
          },
          onCopyText: (text, label) => {
            void navigator.clipboard.writeText(text).then(() => {
              onNotify?.(`已复制 ${label}`, "success");
            });
          },
          onCopyObjectDdl: (targetSource, objectName) => {
            void (async () => {
              try {
                const ddl = await api.getObjectDdl(targetSource.id, objectName);
                const text = ddl.createTableDdl || "";
                if (!text) {
                  onNotify?.("未获取到建表 DDL", "error");
                  return;
                }
                await navigator.clipboard.writeText(text);
                onNotify?.(`已复制 ${objectName} 建表 DDL`, "success");
              } catch (error) {
                onNotify?.(`获取 DDL 失败：${String(error)}`, "error");
              }
            })();
          },
          onOpenCloudListPage: (targetSource, targetObject) => {
            if (!targetObject.queryable) {
              onNotQueryableObjectClick?.(targetObject);
              return;
            }
            void api.openObjectListPage(targetSource.id, targetObject.name);
          },
          onOpenCloudEditPage: (targetSource, targetObject) => {
            void api.openObjectEditPage(targetSource.id, targetObject.name);
          },
          onViewSchemaObjectDdl: (targetSource, objectKind, objectName, routineType) => {
            const kindLabel =
              objectKind === "routine"
                ? routineType?.toUpperCase() === "FUNCTION"
                  ? "函数"
                  : "存储过程"
                : objectKind === "trigger"
                  ? "触发器"
                  : "定时事件";
            setSchemaDdlModal({
              open: true,
              title: `${kindLabel} ${objectName} 定义`,
              ddlText: "",
              loading: true,
              errorText: ""
            });
            void api
              .getSchemaObjectDdl(targetSource.id, objectKind, objectName, routineType)
              .then((ddl) => {
                setSchemaDdlModal((prev) => ({ ...prev, ddlText: ddl, loading: false }));
              })
              .catch((error) => {
                setSchemaDdlModal((prev) => ({
                  ...prev,
                  loading: false,
                  errorText: String(error)
                }));
              });
          },
          onCreateVirtualView: (targetSource) => {
            setVirtualViewModal({ open: true, sourceId: targetSource.id, editingView: null });
          },
          onEditVirtualView: (targetSource, viewNode) => {
            setVirtualViewModal({
              open: true,
              sourceId: targetSource.id,
              editingView: {
                id: viewNode.viewId,
                sourceId: targetSource.id,
                name: viewNode.viewName,
                sqlText: viewNode.sqlText,
                description: viewNode.description ?? null,
                createdAt: "",
                updatedAt: ""
              }
            });
          },
          onDeleteVirtualView: (targetSource, viewNode) => {
            void (async () => {
              try {
                await api.deleteVirtualView(viewNode.viewId);
                await refreshGroupItems(targetSource.id, "virtual-views");
                onNotify?.(`已删除虚拟视图 ${viewNode.viewName}`, "success");
              } catch (error) {
                onNotify?.(`删除虚拟视图失败：${String(error)}`, "error");
              }
            })();
          }
        }
      });
      openContextMenu(event, entries, { sourceId: `sourceTree.${node.kind}`, minWidth: 212 });
    },
    [
      collapseSourceNodes,
      onNotQueryableObjectClick,
      onNotify,
      onOpenAuthWindow,
      onOpenConsole,
      onOpenObject,
      onRefreshMysqlObjectMetadata,
      onRefreshSourceWorkspace,
      refreshGroupItems,
      refreshObjectColumns,
      refreshSourceById,
      resolveObjectItemFromNode,
      sourceMap
    ]
  );

  if (sources.length === 0) {
    return (
      <div className="flex h-full items-center justify-center bg-white px-4 text-[12px] text-neutral/60">
        暂无数据源，点击上方“新增数据源”开始配置。
      </div>
    );
  }

  return (
    <div
      className="h-full w-full overflow-hidden bg-white outline-none"
      tabIndex={0}
      onKeyDown={handleTreeKeyDown}
    >
      <div ref={containerRef} className="h-full w-full overflow-auto">
        <div className="min-h-full w-full min-w-0 py-1.5">
          <QuerySourceTreeBranch
            nodes={treeData}
            level={0}
            expandedNodeIdSet={expandedNodeIdSet}
            sourceAccentColorById={sourceAccentColorById}
            treeState={treeState}
            activeTabObjectName={activeTabObjectName}
            onNodeClick={onNodeClick}
            onNodeDoubleClick={onNodeDoubleClick}
            onToggleNode={onToggleNode}
            onNodeContextMenu={handleNodeContextMenu}
            onQuickOpenConsole={handleQuickOpenConsole}
            onQuickRefreshSource={handleQuickRefreshSource}
            getObjectTooltip={getObjectTooltip}
            registerNodeElement={registerNodeElement}
          />
        </div>
      </div>

      {/* 表结构设计器弹窗（新建表 / 编辑表结构） */}
      <TableDesignerModal
        open={tableDesignerModal.open}
        sourceId={tableDesignerModal.sourceId}
        tableName={tableDesignerModal.tableName}
        onClose={() => setTableDesignerModal((prev) => ({ ...prev, open: false }))}
        onSuccess={() => {
          const targetSourceId = tableDesignerModal.sourceId;
          void (async () => {
            try {
              await refreshSourceById(targetSourceId);
              if (onRefreshSourceWorkspace) {
                await onRefreshSourceWorkspace(targetSourceId);
              }
            } catch {
              // 行内注释：树节点内已写入错误状态，避免未捕获 Promise 拒绝。
            }
          })();
        }}
        onShowMessage={(message) => onNotify?.(message, "success")}
      />

      {/* 多格式异步流式导出弹窗 */}
      <DataExportModal
        open={exportModal.open}
        sourceId={exportModal.sourceId}
        objectName={exportModal.objectName}
        onClose={() => setExportModal((prev) => ({ ...prev, open: false }))}
        onShowMessage={(message) => onNotify?.(message, "success")}
      />

      {/* 纯 Rust 逻辑 SQL 备份弹窗 */}
      <DatabaseBackupModal
        open={backupModal.open}
        sourceId={backupModal.sourceId}
        sourceName={backupModal.sourceName}
        scope={backupModal.scope}
        tableName={backupModal.tableName}
        onClose={() => setBackupModal((prev) => ({ ...prev, open: false }))}
        onShowMessage={(message) => onNotify?.(message, "success")}
      />

      {/* 本地自定义虚拟视图新建/编辑弹窗 */}
      <VirtualViewModal
        open={virtualViewModal.open}
        sourceId={virtualViewModal.sourceId}
        editingView={virtualViewModal.editingView}
        onClose={() => setVirtualViewModal((prev) => ({ ...prev, open: false }))}
        onSaved={(saved) => {
          void refreshGroupItems(saved.sourceId, "virtual-views");
          onNotify?.(`已保存虚拟视图 ${saved.name}`, "success");
        }}
      />

      {/* 存储过程/触发器/定时事件 DDL 只读查看弹窗 */}
      <SchemaDdlModal
        open={schemaDdlModal.open}
        title={schemaDdlModal.title}
        ddlText={schemaDdlModal.ddlText}
        loading={schemaDdlModal.loading}
        errorText={schemaDdlModal.errorText}
        onClose={() => setSchemaDdlModal((prev) => ({ ...prev, open: false }))}
      />
    </div>
  );
}
