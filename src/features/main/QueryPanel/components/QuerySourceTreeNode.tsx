import { AlertCircle, ChevronRight, Folder, RefreshCw, TerminalSquare } from "lucide-react";
import { memo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { buildObjectTabBindingKey } from "../../../../types";
import { buildQuerySourceErrorPresentation } from "../logic/sourceTreeErrorPresentation.ts";
import { buildTreeNodeInteractionClassName } from "../logic/sourceTreeInteractions.ts";
import { resolveQueryTreeBadgeMeta, resolveQueryTreeVisualKind } from "../logic/queryTreeVisuals.ts";
import type { QueryTreeRenderNode } from "../hooks/useSourceTreeState.ts";
import type { SourceTreeState } from "../types/tree.ts";
import { splitSourceDisplayLabel } from "./QueryTreeSpeedSearch.tsx";

type QuerySourceTreeNodeProps = {
  // 当前树节点。
  node: QueryTreeRenderNode;
  // 当前节点层级：用于按树结构缩进显示。
  level: number;
  // 当前节点是否处于展开态。
  isOpen: boolean;
  // 当前节点所属数据源强调色（渲染左侧 3px 细色条，避免大面积底色干扰状态语义）。
  sourceAccentColor: string;
  // 左树纯状态：用于渲染聚焦、刷新和错误态。
  treeState: SourceTreeState;
  // 当前激活对象 Tab 身份。
  activeTabObjectName: string;
  // 单击节点。
  onNodeClick: (node: QueryTreeRenderNode) => void;
  // 双击节点。
  onNodeDoubleClick: (node: QueryTreeRenderNode) => void | Promise<void>;
  // 点击展开箭头。
  onToggleNode: (node: QueryTreeRenderNode) => void | Promise<void>;
  // 右键任意节点。
  onNodeContextMenu?: (event: ReactMouseEvent<HTMLDivElement>, node: QueryTreeRenderNode) => void;
  // Hover 快捷动作：在数据源上新建查询。
  onQuickOpenConsole?: (sourceId: string) => void;
  // Hover 快捷动作：刷新数据源。
  onQuickRefreshSource?: (sourceId: string) => void;
  // 解析 Object 节点 tooltip。
  getObjectTooltip?: (node: QueryTreeRenderNode) => string;
  // 注册节点 DOM：供父组件执行滚动定位。
  registerNodeElement?: (nodeId: string, element: HTMLDivElement | null) => void;
};

// 文字小徽标：把树节点前缀收敛成紧凑清晰的字母标签。
function QueryTreeBadge({ text, tone }: { text: string; tone: "neutral" | "blue" | "green" | "amber" | "orange" | "gray" | "muted" }) {
  const toneClassMap = {
    neutral: "border-base-300 bg-base-200 text-base-content/65",
    blue: "border-sky-200 bg-sky-50 text-sky-700",
    green: "border-lime-300/80 bg-lime-50 text-lime-700",
    amber: "border-amber-200 bg-amber-50 text-amber-700",
    orange: "border-orange-200 bg-orange-50 text-orange-700",
    gray: "border-slate-200 bg-slate-100 text-slate-500",
    muted: "border-transparent bg-base-300 text-base-content/75"
  } as const;

  return (
    <span
      className={`inline-flex h-[17px] min-w-[18px] items-center justify-center rounded border px-[3px] font-mono text-[9px] font-semibold leading-[1] ${toneClassMap[tone]}`}
      aria-hidden="true"
    >
      {text}
    </span>
  );
}

// 比较节点渲染所依赖的最小状态切片：避免某个无关 source 更新时整棵树一起重渲染。
function areQuerySourceTreeNodePropsEqual(prevProps: QuerySourceTreeNodeProps, nextProps: QuerySourceTreeNodeProps): boolean {
  const prevNode = prevProps.node;
  const nextNode = nextProps.node;
  const prevSourceId = prevNode.sourceId;
  const nextSourceId = nextNode.sourceId;
  const prevObjectBindingKey = prevNode.kind === "object" ? buildObjectTabBindingKey(prevNode.sourceId, prevNode.objectName) : "";
  const nextObjectBindingKey = nextNode.kind === "object" ? buildObjectTabBindingKey(nextNode.sourceId, nextNode.objectName) : "";
  const prevIsSelectedNode = prevProps.treeState.selectedNodeId === prevNode.id;
  const nextIsSelectedNode = nextProps.treeState.selectedNodeId === nextNode.id;
  const prevIsFocusedSource = prevNode.kind === "source" && prevProps.treeState.focusedSourceId === prevSourceId;
  const nextIsFocusedSource = nextNode.kind === "source" && nextProps.treeState.focusedSourceId === nextSourceId;
  const prevIsActiveObject = prevNode.kind === "object"
    && (prevProps.activeTabObjectName === prevObjectBindingKey || prevProps.activeTabObjectName === prevNode.objectName);
  const nextIsActiveObject = nextNode.kind === "object"
    && (nextProps.activeTabObjectName === nextObjectBindingKey || nextProps.activeTabObjectName === nextNode.objectName);
  const prevSourceLoading = Boolean(prevProps.treeState.sourceLoadingById[prevSourceId] || prevProps.treeState.sourceRefreshingById[prevSourceId]);
  const nextSourceLoading = Boolean(nextProps.treeState.sourceLoadingById[nextSourceId] || nextProps.treeState.sourceRefreshingById[nextSourceId]);
  const prevSourceAuthPending = Boolean(prevProps.treeState.sourceAuthPendingById[prevSourceId]);
  const nextSourceAuthPending = Boolean(nextProps.treeState.sourceAuthPendingById[nextSourceId]);
  const prevSourceError = prevProps.treeState.sourceErrorById[prevSourceId] || "";
  const nextSourceError = nextProps.treeState.sourceErrorById[nextSourceId] || "";
  const prevSourceLoaded = Array.isArray(prevProps.treeState.sourceObjectsById[prevSourceId]);
  const nextSourceLoaded = Array.isArray(nextProps.treeState.sourceObjectsById[nextSourceId]);
  const prevObjKey = prevNode.kind === "object" ? `${prevNode.sourceId}:${prevNode.objectName}` : "";
  const nextObjKey = nextNode.kind === "object" ? `${nextNode.sourceId}:${nextNode.objectName}` : "";
  const prevObjLoading = prevObjKey ? Boolean(prevProps.treeState.objectFieldsLoadingByKey[prevObjKey]) : false;
  const nextObjLoading = nextObjKey ? Boolean(nextProps.treeState.objectFieldsLoadingByKey[nextObjKey]) : false;
  const prevGroupKey = prevNode.kind === "group" ? `${prevNode.sourceId}:${prevNode.groupType}` : "";
  const nextGroupKey = nextNode.kind === "group" ? `${nextNode.sourceId}:${nextNode.groupType}` : "";
  const prevGroupLoading = prevGroupKey ? Boolean(prevProps.treeState.groupLoadingByKey[prevGroupKey]) : false;
  const nextGroupLoading = nextGroupKey ? Boolean(nextProps.treeState.groupLoadingByKey[nextGroupKey]) : false;
  const prevGroupError = prevGroupKey ? prevProps.treeState.groupErrorByKey[prevGroupKey] || "" : "";
  const nextGroupError = nextGroupKey ? nextProps.treeState.groupErrorByKey[nextGroupKey] || "" : "";

  return (
    prevNode === nextNode
    && prevProps.level === nextProps.level
    && prevProps.isOpen === nextProps.isOpen
    && prevProps.sourceAccentColor === nextProps.sourceAccentColor
    && prevProps.onNodeClick === nextProps.onNodeClick
    && prevProps.onNodeDoubleClick === nextProps.onNodeDoubleClick
    && prevProps.onToggleNode === nextProps.onToggleNode
    && prevProps.onNodeContextMenu === nextProps.onNodeContextMenu
    && prevProps.onQuickOpenConsole === nextProps.onQuickOpenConsole
    && prevProps.onQuickRefreshSource === nextProps.onQuickRefreshSource
    && prevProps.getObjectTooltip === nextProps.getObjectTooltip
    && prevProps.registerNodeElement === nextProps.registerNodeElement
    && prevIsSelectedNode === nextIsSelectedNode
    && prevIsFocusedSource === nextIsFocusedSource
    && prevIsActiveObject === nextIsActiveObject
    && prevSourceLoading === nextSourceLoading
    && prevSourceLoaded === nextSourceLoaded
    && prevObjLoading === nextObjLoading
    && prevGroupLoading === nextGroupLoading
    && prevGroupError === nextGroupError
    && prevSourceAuthPending === nextSourceAuthPending
    && prevSourceError === nextSourceError
  );
}

// 左侧树节点渲染器：使用受控 DOM 树渲染，主副信息分离、左侧 3px 细色条、Hover 快捷动作与连接状态点。
function QuerySourceTreeNodeComponent({
  node,
  level,
  isOpen,
  sourceAccentColor,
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
}: QuerySourceTreeNodeProps) {
  // 错误浮层坐标：固定锚定到红色叹号左下方，避免手动推算居中带来的偏移误差。
  const [errorTooltipPosition, setErrorTooltipPosition] = useState<{ left: number; top: number } | null>(null);
  const data = node;
  const sourceId = data.sourceId;
  const isSourceNode = data.kind === "source";
  const isObjectNode = data.kind === "object";
  const isObjectFolderNode = data.kind === "object-folder";
  const isColumnNode = data.kind === "column";
  const isMetaLeafNode =
    isColumnNode
    || data.kind === "key"
    || data.kind === "index"
    || data.kind === "collation"
    || data.kind === "user"
    || data.kind === "routine"
    || data.kind === "trigger"
    || data.kind === "event"
    || data.kind === "virtual-view";
  const groupCacheKey = data.kind === "group" ? `${data.sourceId}:${data.groupType}` : "";
  const groupLoading = groupCacheKey ? Boolean(treeState.groupLoadingByKey[groupCacheKey]) : false;
  const groupError = groupCacheKey ? treeState.groupErrorByKey[groupCacheKey] || "" : "";
  const objectBindingKey = isObjectNode ? buildObjectTabBindingKey(data.sourceId, data.objectName) : "";
  const isFocusedSource = isSourceNode && treeState.focusedSourceId === sourceId;
  const isActiveObject = isObjectNode && (activeTabObjectName === objectBindingKey || activeTabObjectName === data.objectName);
  const isSelectedNode = treeState.selectedNodeId === data.id;
  const sourceLoading = Boolean(treeState.sourceLoadingById[sourceId] || treeState.sourceRefreshingById[sourceId]);
  const objectFieldsLoading = isObjectNode && Boolean(treeState.objectFieldsLoadingByKey[`${data.sourceId}:${data.objectName}`]);
  const sourceAuthPending = Boolean(treeState.sourceAuthPendingById[sourceId]);
  const sourceError = treeState.sourceErrorById[sourceId] || "";
  const sourceLoaded = Array.isArray(treeState.sourceObjectsById[sourceId]);
  const sourceErrorPresentation = buildQuerySourceErrorPresentation(sourceError);
  const sourceHasVisibleError = isSourceNode && !sourceLoading && Boolean(sourceError);
  const visualKind = resolveQueryTreeVisualKind(data);
  const badgeMeta = resolveQueryTreeBadgeMeta(visualKind);
  const showFolderIcon = data.kind === "group" || isObjectFolderNode;
  const folderIconClassName = visualKind === "group-views" ? "text-violet-400" : "text-primary/75";
  // 数据源节点主副信息拆分：主行显示连接名，副文案弱化展示账号或实例信息。
  const sourceLabelParts = isSourceNode ? splitSourceDisplayLabel(data.label) : null;
  // Object 节点 tooltip 或数据源完整名称 tooltip。
  const objectTooltip = isObjectNode
    ? getObjectTooltip?.(data) || ""
    : isSourceNode
      ? data.label
      : "";

  return (
    // 节点外层：独立承接滚动定位 ref，并在数据源节点左侧绘制 3px 细彩色竖条。
    <div
      ref={(element) => {
        registerNodeElement?.(data.id, element);
      }}
      className="relative min-w-full"
    >
      {/* 左侧 3px 来源强调色条：仅在配置了自定义来源色时显示，避免整行红底被误判为报错。 */}
      {isSourceNode && sourceAccentColor ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-[3px] left-0 top-[3px] w-[3px] rounded-r-full"
          style={{ backgroundColor: sourceAccentColor }}
        />
      ) : null}

      {/* 行容器：按层级缩进，并统一承接单击、双击与右键菜单。 */}
      <div
        style={{ paddingLeft: level * 18 }}
        className={buildTreeNodeInteractionClassName({
          // 真实选中态优先用于整行浅蓝背景；兼容态仅保留正常文字强调。
          selected: isSelectedNode,
          active: isActiveObject || isFocusedSource
        })}
        title={objectTooltip || undefined}
        onClick={() => {
          onNodeClick(data); // 行内注释：单击仅处理高亮与聚焦，不自动展开节点。
        }}
        onDoubleClick={(event) => {
          event.stopPropagation(); // 行内注释：双击只在当前节点内消费，避免外层容器收到重复事件。
          void onNodeDoubleClick(data);
        }}
        onContextMenu={(event) => {
          if (!onNodeContextMenu) return;
          onNodeContextMenu(event, data);
        }}
      >
        {/* 节点主体：数据源节点采用 w-full + truncate 防止长邮箱撑爆或硬截断；子节点保持内容宽便于横向滚动。 */}
        <div
          className={`flex min-h-[30px] items-center gap-1.5 px-2 py-[3px] text-[12px] ${
            isSourceNode ? "w-full min-w-0 pr-1.5" : "w-max min-w-full"
          }`}
        >
          {/* 展开箭头：减弱存在感，只负责树结构层级提示。 */}
          <button
            type="button"
            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded ${!data.expandable ? "invisible" : "visible hover:bg-base-300/50"}`}
            onClick={(event) => {
              event.stopPropagation();
              void onToggleNode(data); // 行内注释：仅切换当前节点展开态，不触发行点击。
            }}
            aria-label={isOpen ? "折叠节点" : "展开节点"}
          >
            <ChevronRight size={12} className={`${isOpen ? "rotate-90" : ""} text-base-content/55 transition-transform`} />
          </button>

          {/* 主图标：可展开节点改为文件夹图标，保持树结构语义更直观。 */}
          <span className="flex h-[15px] w-[18px] shrink-0 items-center justify-center">
            {showFolderIcon ? (
              /* 文件夹图标：仅用于可展开节点，替代原来的文字徽标。 */
              <Folder size={15} className={folderIconClassName} aria-hidden="true" />
            ) : (
              /* 文字徽标：不可展开节点继续保留当前轻量视觉。 */
              <QueryTreeBadge text={badgeMeta.text} tone={badgeMeta.tone} />
            )}
          </span>

          {/* source 状态位：优先显示 loading；无 loading 且最终失败时显示红色叹号。 */}
          {isSourceNode && sourceLoading && <span className="loading loading-spinner shrink-0" style={{ width: 12, height: 12 }} />}
          {sourceHasVisibleError && !sourceLoading && (
            <span
              className="relative inline-flex shrink-0"
              onMouseEnter={(event) => {
                const iconRect = event.currentTarget.getBoundingClientRect();
                setErrorTooltipPosition({
                  left: Math.min(Math.max(12, iconRect.left), Math.max(12, window.innerWidth - 272)),
                  top: Math.min(Math.max(12, iconRect.bottom + 8), Math.max(12, window.innerHeight - 84))
                }); // 行内注释：错误卡片直接锚定叹号左下角，避免再做宽度居中计算。
              }}
              onMouseLeave={() => {
                setErrorTooltipPosition(null); // 行内注释：移出叹号后立即关闭错误浮层。
              }}
            >
              <span
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-error"
                aria-label={sourceErrorPresentation.title}
              >
                {/* 红色叹号图标：放在数据源名称前，复用原 loading 的视觉位置。 */}
                <AlertCircle size={14} aria-hidden="true" />
              </span>

              {/* 错误悬浮卡片：固定显示在叹号下方，并提升层级避免被侧边 panel tabs 遮挡。 */}
              {errorTooltipPosition && (
                createPortal(
                  <span
                    className="pointer-events-none fixed z-[140] w-[260px]"
                    style={{
                      left: errorTooltipPosition.left,
                      top: errorTooltipPosition.top
                    }}
                  >
                    <span className="block rounded-md border border-[#f3c2c2] bg-[#fff6f6] px-2 py-1.5 text-left text-[#8b2a2a] shadow-md">
                      {/* 错误标题：沿用之前的摘要标题，帮助用户快速理解失败类型。 */}
                      <span className="block text-[11px] font-semibold leading-[1.3]">{sourceErrorPresentation.title}</span>
                      {/* 错误说明：保持短说明风格，避免把树节点 hover 做成日志面板。 */}
                      <span className="mt-0.5 block break-words text-[11px] leading-[1.4] text-[#a54848]">
                        {sourceErrorPresentation.detail}
                      </span>
                    </span>
                  </span>,
                  document.body
                )
              )}
            </span>
          )}

          {/* 名称主体：数据源节点执行主副信息分离与 truncate 省略号；子节点保持紧凑单行展示。 */}
          {isSourceNode && sourceLabelParts ? (
            <div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
              <span
                className={`shrink-0 truncate leading-[1.35] ${
                  isFocusedSource ? "font-semibold" : "font-medium"
                } ${sourceHasVisibleError ? "text-error" : "text-base-content"}`}
                style={{ maxWidth: sourceLabelParts.secondary ? "65%" : "100%" }}
              >
                {sourceLabelParts.primary}
              </span>
              {sourceLabelParts.secondary ? (
                <span className="min-w-0 flex-1 truncate text-[11px] leading-[1.35] text-base-content/45">
                  {sourceLabelParts.secondary}
                </span>
              ) : null}
            </div>
          ) : (
            <span
              className={`whitespace-nowrap leading-[1.35] ${
                isMetaLeafNode ? "text-[11px] text-neutral/85" : ""
              }`}
            >
              {isColumnNode ? data.columnName : data.label}
            </span>
          )}
          {/* 表/对象注释：存在非空 comment 时以弱化辅助样式紧跟在表名右侧展示。 */}
          {isObjectNode && data.comment && (
            <span className="whitespace-nowrap text-[11px] text-base-content/45">{data.comment}</span>
          )}
          {(data.kind === "group" || isObjectFolderNode) && typeof data.count === "number" && (
            <span className="shrink-0 text-[11px] text-base-content/45">{data.count}</span>
          )}
          {isColumnNode && data.dataType && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">{data.dataType}</span>
          )}
          {(data.kind === "key" || data.kind === "index") && data.detail && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">{data.detail}</span>
          )}
          {data.kind === "collation" && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">
              {data.charset}{data.isDefault ? " · default" : ""}
            </span>
          )}
          {data.kind === "routine" && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">
              {data.dataType ? `${data.routineType.toLowerCase()} -> ${data.dataType}` : data.routineType.toLowerCase()}
            </span>
          )}
          {data.kind === "trigger" && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">
              {data.timing} {data.event} ON {data.tableName}
            </span>
          )}
          {data.kind === "event" && (
            <span className="shrink-0 font-mono text-[10px] text-neutral/50">
              {data.eventType} · {data.status}
            </span>
          )}
          {data.kind === "virtual-view" && data.description && (
            <span className="whitespace-nowrap text-[11px] text-base-content/45">{data.description}</span>
          )}
          {groupLoading && (
            <span className="loading loading-spinner shrink-0 text-neutral/50" style={{ width: 11, height: 11 }} />
          )}
          {!groupLoading && groupError && (
            <span className="shrink-0 text-[10px] text-error" title={groupError}>
              加载失败
            </span>
          )}
          {objectFieldsLoading && (
            <span className="loading loading-spinner shrink-0 text-neutral/50" style={{ width: 11, height: 11 }} />
          )}

          {/* 认证刷新提示：当前 source 正在自动刷新 token 时显示轻量文案。 */}
          {isSourceNode && sourceAuthPending && (
            <span className="shrink-0 rounded bg-warning/15 px-1.5 py-[2px] text-[10px] leading-[1] text-warning-content">
              认证中
            </span>
          )}

          {/* 数据源右侧：Hover 时浮现轻量快捷按钮（新建查询 / 刷新），常驻连接状态圆点。 */}
          {isSourceNode ? (
            <div className="ml-auto flex shrink-0 items-center gap-0.5 pl-1">
              {onQuickOpenConsole ? (
                <button
                  type="button"
                  className="hidden h-5 w-5 items-center justify-center rounded text-neutral/55 transition-colors hover:bg-base-300/60 hover:text-primary group-hover:flex"
                  title="新建查询"
                  aria-label="新建查询"
                  onClick={(event) => {
                    event.stopPropagation();
                    onQuickOpenConsole(sourceId);
                  }}
                >
                  <TerminalSquare size={12} />
                </button>
              ) : null}
              {onQuickRefreshSource ? (
                <button
                  type="button"
                  className="hidden h-5 w-5 items-center justify-center rounded text-neutral/55 transition-colors hover:bg-base-300/60 hover:text-neutral group-hover:flex"
                  title="刷新"
                  aria-label="刷新"
                  onClick={(event) => {
                    event.stopPropagation();
                    onQuickRefreshSource(sourceId);
                  }}
                >
                  <RefreshCw size={11} />
                </button>
              ) : null}
              <span
                aria-hidden="true"
                title={
                  sourceHasVisibleError
                    ? "连接异常"
                    : sourceAuthPending
                      ? "认证中"
                      : sourceLoaded
                        ? "已连接"
                        : "未连接"
                }
                className={`ml-0.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full group-hover:hidden ${
                  sourceHasVisibleError
                    ? "bg-error"
                    : sourceAuthPending
                      ? "bg-warning"
                      : sourceLoaded
                        ? "bg-success"
                        : "bg-base-content/20"
                }`}
              />
            </div>
          ) : null}

          {/* 不可查询 badge：沿用旧对象列表的中性灰提示语义。 */}
          {isObjectNode && !data.queryable && (
            <span className="shrink-0 rounded bg-base-300 px-1.5 py-[2px] text-[10px] leading-[1] text-base-content/80">不可查询</span>
          )}
        </div>
      </div>
    </div>
  );
}

// 导出记忆化节点组件：把渲染范围收敛到真正受影响的节点。
export const QuerySourceTreeNode = memo(QuerySourceTreeNodeComponent, areQuerySourceTreeNodePropsEqual);
