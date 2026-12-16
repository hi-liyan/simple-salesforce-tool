import { useCallback } from "react";
import { api } from "../../../../api";
import { getDataSourceDriver } from "../../../../drivers/registry";
import { buildObjectTabBindingKey, ObjectDescribe, QueryResult, TabLog, TabState } from "../../../../types";
import { resolveExecutedQueryStatementState } from "../../../../components/DataGrid/logic/queryPagination.ts";
import { resolveQueryExecutionContext } from "../logic/queryExecutionContext.ts";
import { ensureQueryTabReady } from "../logic/queryExecutionPreflight.ts";
import { extractOffsetValue } from "../logic/queryUtils.ts";

type UseQueryExecutionInput = {
  // 当前选中数据源 ID。
  selectedSourceId: string;
  // 当前选中数据源类型（salesforce/mysql）。
  selectedSourceType: string;
  // 当前 Query Tab 列表。
  tabs: TabState[];
  // 当前激活 Query Tab。
  activeTab: TabState | null;
  // 查询语言标签：SQL/SOQL。
  queryLanguageLabel: string;
  // 更新指定对象 Tab。
  patchTab: (tabIdentity: string, updater: (tab: TabState) => TabState) => void;
  // 追加 Tab 日志。
  appendTabLog: (tabIdentity: string, nextLog: Omit<TabLog, "id" | "timestamp">) => void;
  // 从 DB 读取字段可见性。
  loadColumnVisibilityFromDb: (
    sourceId: string,
    objectName: string,
    describe: ObjectDescribe
  ) => Promise<Record<string, boolean>>;
  // 持久化字段可见性。
  persistColumnVisibility: (sourceId: string, objectName: string, visibility: Record<string, boolean>) => Promise<void>;
  // 构建 SQL/SOQL 语句。
  buildQueryStatement: (
    sourceType: string,
    objectName: string,
    selectedFields: string[],
    whereClause: string,
    sortField: string,
    sortDirection: "ASC" | "DESC",
    limit: number,
    sortClause: string,
    offset?: number
  ) => string;
  // 归一化查询结果。
  normalizeQueryResult: (input: QueryResult) => QueryResult;
  // 从查询语句生成字段可见性。
  buildVisibilityFromSoql: (
    soql: string,
    describe: ObjectDescribe | null,
    fallback: Record<string, boolean>
  ) => Record<string, boolean>;
  // 从查询语句提取 where 子句。
  extractWhereClause: (soql: string, objectName: string) => string | null;
  // 构建基线记录快照。
  buildBaselineRecords: (
    records: Record<string, unknown>[],
    options?: { sourceType?: string; mysqlPrimaryKeyField?: string }
  ) => Record<string, Record<string, unknown>>;
  // 为查询结果补齐稳定行身份。
  normalizeRecordsWithStableIds: (
    records: Record<string, unknown>[],
    options?: { sourceType?: string; mysqlPrimaryKeyField?: string }
  ) => Record<string, unknown>[];
  // 获取可排序字段集合。
  getSortableFieldNames: (describe: ObjectDescribe) => string[];
  // 选择默认排序字段。
  pickDefaultSortField: (sortableFieldNames: string[]) => string;
};

// 查询执行行为：统一封装对象查询与自定义 SQL/SOQL 执行流程。
export function useQueryExecution({
  selectedSourceId,
  selectedSourceType,
  tabs,
  activeTab,
  queryLanguageLabel,
  patchTab,
  appendTabLog,
  loadColumnVisibilityFromDb,
  persistColumnVisibility,
  buildQueryStatement,
  normalizeQueryResult,
  buildVisibilityFromSoql,
  extractWhereClause,
  buildBaselineRecords,
  normalizeRecordsWithStableIds,
  getSortableFieldNames,
  pickDefaultSortField
}: UseQueryExecutionInput) {
  // 执行对象查询：根据可见字段和筛选条件构建语句并回写结果。
  const queryTabData = useCallback(
    async (
      objectName: string,
      describeOverride?: ObjectDescribe,
      whereOverride?: string,
      sortFieldOverride?: string,
      limitOverride?: number,
      directionOverride?: "ASC" | "DESC",
      sortClauseOverride?: string,
      offsetOverride?: number,
      fallbackTab?: TabState
    ) => {
      const executionContext = resolveQueryExecutionContext({
        tabs,
        tabIdentity: objectName,
        selectedSourceId,
        selectedSourceType,
        fallbackTab
      });
      if (!executionContext && !describeOverride) return;

      const matchedTab = executionContext?.tab || fallbackTab || null;
      const tabObjectName = executionContext?.tabObjectName || matchedTab?.objectName || objectName;
      const resolvedSourceId = executionContext?.resolvedSourceId || matchedTab?.sourceId || selectedSourceId;
      const resolvedSourceType = executionContext?.resolvedSourceType || String(matchedTab?.sourceType || selectedSourceType || "salesforce");
      const tabBindingKey = executionContext?.tabBindingKey || matchedTab?.bindingKey || buildObjectTabBindingKey(resolvedSourceId, tabObjectName);
      if (!matchedTab) {
        patchTab(tabBindingKey, (item) => ({
          ...item,
          loading: false,
          notice: { type: "error", message: `当前查询标签不存在，无法执行 ${tabObjectName} 查询。` }
        }));
        return;
      }
      if (!resolvedSourceId) {
        patchTab(tabBindingKey, (item) => ({
          ...item,
          loading: false,
          notice: { type: "error", message: `未找到 ${tabObjectName} 绑定的数据源，请先重新选择数据源。` }
        }));
        return;
      }
      const readyState = await ensureQueryTabReady({
        tab: matchedTab,
        tabBindingKey,
        tabObjectName,
        resolvedSourceId,
        resolvedSourceType,
        describeOverride,
        loadDescribe: (sourceId, nextObjectName) => api.describeObject(sourceId, nextObjectName),
        loadColumnVisibility: loadColumnVisibilityFromDb,
        getSortableFieldNames,
        pickDefaultSortField,
        patchTab
      });
      const tab = readyState.tab;
      const describe = readyState.describe;

      const whereClause = (whereOverride ?? tab?.whereClause ?? "").trim();
      const limit = Math.max(1, Math.min(2000, limitOverride ?? tab?.limit ?? 200));
      const offset = Math.max(0, offsetOverride ?? extractOffsetValue(tab?.currentSoql || ""));
      const normalizedType = resolvedSourceType.toLowerCase();
      const sortableFieldSet = new Set(getSortableFieldNames(describe));
      const rawSortField = (sortFieldOverride ?? tab?.sortField ?? "").trim();
      // 排序字段兜底：仅允许使用字段元数据中 sortable=true 的字段，否则视为“不排序”。
      const sortField = sortableFieldSet.has(rawSortField) ? rawSortField : "";
      const sortDirection = directionOverride ?? tab?.sortDirection ?? "DESC";
      const sortClause = (sortClauseOverride ?? tab?.sortClause ?? "").trim();
      // MySQL 主键字段：用于生成稳定记录键，避免脏标记与基线键不一致。
      const mysqlPrimaryKeyField = normalizedType === "mysql"
        ? describe.fields.find((field) => String(field.metadata?.columnKey || "").toUpperCase() === "PRI")?.name || ""
        : "";
      const visibility = tab?.columnVisibility ?? {};
      const selectedFields = describe.fields
        .map((field) => field.name)
        .filter((name) => (visibility[name] ?? true) === true);

      if (selectedFields.length === 0) {
        patchTab(tabBindingKey, (item) => ({
          ...item,
          notice: { type: "error", message: `${tabObjectName} 至少要勾选一个字段。` },
          loading: false
        }));
        return;
      }

      patchTab(tabBindingKey, (item) => ({
        ...item,
        loading: true,
        whereClause,
        limit,
        sortField,
        sortDirection,
        sortClause
      }));

      try {
        const soql = buildQueryStatement(
          normalizedType,
          tabObjectName,
          selectedFields,
          whereClause,
          sortField,
          sortDirection,
          limit,
          sortClause,
          offset
        );
        // 统一走 v2 受安全网关保护的查询入口；支持交互式事务的数据源传入会话 ID 以便读取未提交变更。
        const supportsInteractiveTx = getDataSourceDriver(resolvedSourceType).capabilities.supportsInteractiveTransaction;
        const dataSessionId = supportsInteractiveTx ? `data:${tabBindingKey}` : undefined;
        const guarded = await api.executeGuardedQuery(
          resolvedSourceId,
          soql,
          tabObjectName,
          false,
          undefined,
          dataSessionId
        );
        if (guarded.status === "confirmation_required" || !guarded.result) {
          throw new Error(String(guarded.guardDecision?.reason || "当前语句需要高危二次确认，请在 SQL 控制台执行。"));
        }
        const rawResult = guarded.result;
        const normalizedResult = normalizeQueryResult(rawResult);
        const normalizedRecords = normalizeRecordsWithStableIds(normalizedResult.records, {
          sourceType: normalizedType,
          mysqlPrimaryKeyField
        });
        const result = {
          ...normalizedResult,
          records: normalizedRecords
        };

        patchTab(tabBindingKey, (item) => ({
          ...item,
          result,
          loading: false,
          selectedRecordIds: [],
          pendingDeleteRecordIds: [],
          currentSoql: soql,
          soqlDraft: soql,
          dirtyCellKeys: [],
          baselineRecords: buildBaselineRecords(normalizedRecords, {
            sourceType: normalizedType,
            mysqlPrimaryKeyField
          }),
          notice: { type: "success", message: `${tabObjectName} 查询成功，共 ${result.totalSize} 条。` }
        }));
        appendTabLog(tabBindingKey, {
          action: "QUERY",
          success: true,
          request: soql,
          summary: `查询成功，返回 ${result.totalSize} 条。`
        });
      } catch (error) {
        patchTab(tabBindingKey, (item) => ({
          ...item,
          loading: false,
          notice: { type: "error", message: `${tabObjectName} 查询失败：${String(error)}` }
        }));
        appendTabLog(tabBindingKey, {
          action: "QUERY",
          success: false,
          request: `object=${tabObjectName}, where=${whereClause}, sort=${
            normalizedType === "mysql" ? (sortClause || "无排序") : sortField ? `${sortField} ${sortDirection}` : "无排序"
          }, limit=${limit}, offset=${offset}`,
          summary: "查询失败。",
          errorMessage: String(error)
        });
      }
    },
    [
      tabs,
      selectedSourceId,
      selectedSourceType,
      getSortableFieldNames,
      pickDefaultSortField,
      loadColumnVisibilityFromDb,
      patchTab,
      buildQueryStatement,
      normalizeQueryResult,
      buildBaselineRecords,
      appendTabLog
    ]
  );

  // 执行自定义 SQL/SOQL：按草稿执行并同步结果与字段可见性。
  const executeCustomSoql = useCallback(async () => {
    if (!activeTab) return;
    const resolvedSourceId = activeTab.sourceId || selectedSourceId;
    if (!resolvedSourceId) return;
    const resolvedSourceType = String(activeTab.sourceType || selectedSourceType || "salesforce");
    const activeTabBindingKey =
      activeTab.bindingKey || buildObjectTabBindingKey(resolvedSourceId, activeTab.objectName);
    if (!activeTab.soqlDraft.trim()) {
      patchTab(activeTabBindingKey, (item) => ({ ...item, notice: { type: "error", message: `${queryLanguageLabel} 不能为空。` } }));
      return;
    }

    patchTab(activeTabBindingKey, (item) => ({ ...item, loading: true }));
    try {
      const normalizedType = resolvedSourceType.toLowerCase();
      // 自定义 SQL/SOQL 执行后仍需使用统一记录键策略，保证高亮与撤销一致。
      const mysqlPrimaryKeyField = normalizedType === "mysql"
        ? activeTab.describe?.fields.find((field) => String(field.metadata?.columnKey || "").toUpperCase() === "PRI")?.name || ""
        : "";
      // 统一走 v2 受安全网关保护的查询入口，确保自定义查询经过 SqlGuard 并落 sql_execution_audit。
      const guarded = await api.executeGuardedQuery(resolvedSourceId, activeTab.soqlDraft, activeTab.objectName, false);
      if (guarded.status === "confirmation_required" || !guarded.result) {
        throw new Error(String(guarded.guardDecision?.reason || "当前语句需要高危二次确认，请在 SQL 控制台执行。"));
      }
      const rawResult = guarded.result;
      const normalizedResult = normalizeQueryResult(rawResult);
      const normalizedRecords = normalizeRecordsWithStableIds(normalizedResult.records, {
        sourceType: normalizedType,
        mysqlPrimaryKeyField
      });
      const result = {
        ...normalizedResult,
        records: normalizedRecords
      };
      const nextVisibility = buildVisibilityFromSoql(activeTab.soqlDraft, activeTab.describe, activeTab.columnVisibility);
      const nextStatementState = resolveExecutedQueryStatementState({
        queryText: activeTab.soqlDraft,
        fallbackLimit: activeTab.limit,
        fallbackSortField: activeTab.sortField,
        fallbackSortDirection: activeTab.sortDirection,
        fallbackSortClause: activeTab.sortClause
      });

      patchTab(activeTabBindingKey, (item) => ({
        ...item,
        result,
        loading: false,
        selectedRecordIds: [],
        pendingDeleteRecordIds: [],
        currentSoql: activeTab.soqlDraft,
        limit: nextStatementState.limit,
        sortField: nextStatementState.sortField,
        sortDirection: nextStatementState.sortDirection,
        sortClause: nextStatementState.sortClause,
        columnVisibility: nextVisibility,
        dirtyCellKeys: [],
        baselineRecords: buildBaselineRecords(normalizedRecords, {
          sourceType: normalizedType,
          mysqlPrimaryKeyField
        }),
        whereClause: extractWhereClause(activeTab.soqlDraft, activeTab.objectName) ?? item.whereClause,
        notice: { type: "success", message: `${activeTab.objectName} 执行${queryLanguageLabel}成功，共 ${result.totalSize} 条。` }
      }));
      appendTabLog(activeTabBindingKey, {
        action: queryLanguageLabel === "SOQL" ? "SOQL" : "SQL",
        success: true,
        request: activeTab.soqlDraft,
        summary: `执行${queryLanguageLabel}成功，返回 ${result.totalSize} 条。`
      });
      await persistColumnVisibility(resolvedSourceId, activeTab.objectName, nextVisibility);
    } catch (error) {
      patchTab(activeTabBindingKey, (item) => ({
        ...item,
        loading: false,
        notice: { type: "error", message: `执行${queryLanguageLabel}失败：${String(error)}` }
      }));
      appendTabLog(activeTabBindingKey, {
        action: queryLanguageLabel === "SOQL" ? "SOQL" : "SQL",
        success: false,
        request: activeTab.soqlDraft,
        summary: `执行${queryLanguageLabel}失败。`,
        errorMessage: String(error)
      });
    }
  }, [
    selectedSourceId,
    activeTab,
    patchTab,
    queryLanguageLabel,
    normalizeQueryResult,
      buildVisibilityFromSoql,
      buildBaselineRecords,
      normalizeRecordsWithStableIds,
      extractWhereClause,
      selectedSourceType,
      appendTabLog,
    persistColumnVisibility
  ]);

  return {
    queryTabData,
    executeCustomSoql
  };
}
