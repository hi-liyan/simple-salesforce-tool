import test from "node:test";
import assert from "node:assert/strict";
import {
  collectRestorableSourceIds,
  normalizePersistedSourceTreeUiState,
  resolveSourceIdFromTreeNodeId,
  sanitizePersistedSourceTreeUiState,
  shouldPersistSourceTreeUiState,
  shouldResetTreeStateOnEmptySources
} from "../../src/features/main/QueryPanel/logic/sourceTreePersistence.ts";
import type { SalesforceSource } from "../../src/types/index.ts";

// 构造最小数据源：仅保留树状态恢复测试所需字段。
function createSource(partial: Partial<SalesforceSource>): SalesforceSource {
  return {
    id: partial.id || "sf-1",
    name: partial.name || "默认数据源",
    sourceType: partial.sourceType || "salesforce",
    sortOrder: partial.sortOrder ?? 0,
    color: partial.color || "",
    orgId: partial.orgId || "",
    loginUrl: partial.loginUrl || "",
    instanceUrl: partial.instanceUrl || "",
    username: partial.username || "",
    isDefault: partial.isDefault ?? false
  } as SalesforceSource;
}

test("normalizePersistedSourceTreeUiState: 应过滤非法 expandedNodeIds 并去重", () => {
  const next = normalizePersistedSourceTreeUiState({
    selectedNodeId: "source:sf-1",
    focusedSourceId: "sf-1",
    expandedNodeIds: ["source:sf-1", "", "source:sf-1", 1 as never]
  });

  assert.deepEqual(next, {
    selectedNodeId: "source:sf-1",
    focusedSourceId: "sf-1",
    expandedNodeIds: ["source:sf-1"]
  });
});

test("resolveSourceIdFromTreeNodeId: 应解析 source/group/object 节点所属数据源", () => {
  assert.equal(resolveSourceIdFromTreeNodeId("source:sf-1"), "sf-1");
  assert.equal(resolveSourceIdFromTreeNodeId("group:mysql-1:tables"), "mysql-1");
  assert.equal(resolveSourceIdFromTreeNodeId("object:sf-2:Account"), "sf-2");
  assert.equal(resolveSourceIdFromTreeNodeId("invalid"), "");
});

test("sanitizePersistedSourceTreeUiState: 应过滤失效节点并回退到排序后的首个 source", () => {
  const sources = [
    createSource({ id: "z-last", name: "最后", sortOrder: 20 }),
    createSource({ id: "a-first", name: "最前", sortOrder: 10 })
  ];

  const next = sanitizePersistedSourceTreeUiState(
    {
      selectedNodeId: "object:missing:Account",
      focusedSourceId: "missing",
      expandedNodeIds: ["source:missing", "group:a-first:tables"]
    },
    sources
  );

  assert.deepEqual(next, {
    selectedNodeId: "source:a-first",
    focusedSourceId: "a-first",
    expandedNodeIds: ["group:a-first:tables"]
  });
});

test("collectRestorableSourceIds: 应仅汇总展开节点与需要内容恢复的选中节点所属数据源", () => {
  const sources = [
    createSource({ id: "sf-1", name: "Salesforce" }),
    createSource({ id: "mysql-1", name: "MySQL" })
  ];

  const next = collectRestorableSourceIds(
    {
      selectedNodeId: "object:sf-1:Account",
      focusedSourceId: "mysql-1",
      expandedNodeIds: ["group:mysql-1:tables", "source:sf-1"]
    },
    sources
  );

  assert.deepEqual(next.sort(), ["mysql-1", "sf-1"]);
});

test("collectRestorableSourceIds: 仅聚焦或选中 source 根节点时不应触发预加载", () => {
  const sources = [
    createSource({ id: "sf-1", name: "Salesforce" }),
    createSource({ id: "mysql-1", name: "MySQL" })
  ];

  const next = collectRestorableSourceIds(
    {
      selectedNodeId: "source:sf-1",
      focusedSourceId: "sf-1",
      expandedNodeIds: []
    },
    sources
  );

  assert.deepEqual(next, []);
});

test("sanitizePersistedSourceTreeUiState: 已保存有效焦点时不应被 preferredSourceId 覆盖", () => {
  const sources = [
    createSource({ id: "mysql-1", name: "MySQL 1", sourceType: "mysql", sortOrder: 1 }),
    createSource({ id: "sf-2", name: "Salesforce 2", sourceType: "salesforce", sortOrder: 2 })
  ];

  const next = sanitizePersistedSourceTreeUiState(
    {
      selectedNodeId: "source:mysql-1",
      focusedSourceId: "mysql-1",
      expandedNodeIds: []
    },
    sources,
    "sf-2"
  );

  assert.deepEqual(next, {
    selectedNodeId: "source:mysql-1",
    focusedSourceId: "mysql-1",
    expandedNodeIds: []
  });
});

test("shouldResetTreeStateOnEmptySources: 启动空列表不应清空恢复状态，运行时删空才允许重置", () => {
  assert.equal(shouldResetTreeStateOnEmptySources(false), false);
  assert.equal(shouldResetTreeStateOnEmptySources(true), true);
});

test("shouldPersistSourceTreeUiState: 仅在 hydration 回灌且数据源就绪后才允许写回持久化", () => {
  assert.equal(shouldPersistSourceTreeUiState(false, false, 0, false), false);
  assert.equal(shouldPersistSourceTreeUiState(true, false, 2, true), false);
  assert.equal(shouldPersistSourceTreeUiState(true, true, 0, false), false);
  assert.equal(shouldPersistSourceTreeUiState(true, true, 2, true), true);
  assert.equal(shouldPersistSourceTreeUiState(true, true, 0, true), true);
});
