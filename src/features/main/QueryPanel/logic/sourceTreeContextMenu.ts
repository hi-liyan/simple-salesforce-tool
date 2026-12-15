import { createElement } from "react";
import {
  Archive,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FilePlus2,
  FolderMinus,
  KeyRound,
  Pencil,
  PlugZap,
  RefreshCw,
  Settings2,
  Table2,
  TerminalSquare,
  Trash2,
  type LucideIcon
} from "lucide-react";
import type { ContextMenuNode } from "../../../../components/context-menu";
import { getDataSourceDriver } from "../../../../drivers/registry.ts";
import type { SalesforceObject, SalesforceSource } from "../../../../types";
import type { QueryTreeNode } from "../types/tree.ts";

// 统一创建 14px 菜单图标，保持 .ts 文件扩展名兼容现有导入。
function menuIcon(Icon: LucideIcon) {
  return createElement(Icon, { size: 13 });
}

export type SourceTreeContextMenuHandlers = {
  // 打开对象数据 Tab。
  onOpenObjectData: (source: SalesforceSource, objectItem: SalesforceObject) => void;
  // 新建查询控制台（可选附带初始 SQL）。
  onOpenConsole: (source: SalesforceSource, initialSql?: string) => void;
  // 刷新整个数据源结构。
  onRefreshSource: (source: SalesforceSource) => void;
  // 刷新指定分组列表。
  onRefreshGroup?: (source: SalesforceSource, groupType: string) => void;
  // 测试数据源连接。
  onTestSourceConnection: (source: SalesforceSource) => void;
  // 折叠指定数据源下的所有展开节点。
  onCollapseSource: (sourceId: string) => void;
  // 编辑数据源连接配置。
  onEditSource?: (source: SalesforceSource) => void;
  // 复制数据源连接配置。
  onDuplicateSource?: (source: SalesforceSource) => void;
  // 删除数据源连接。
  onDeleteSource?: (source: SalesforceSource) => void;
  // 打开 OAuth 授权窗口（仅支持驱动）。
  onOpenAuthWindow: () => void;
  // 刷新单表/单对象元数据与 DDL。
  onRefreshObject: (source: SalesforceSource, objectName: string) => void;
  // 复制文本到剪贴板。
  onCopyText: (text: string, label: string) => void;
  // 复制建表 DDL（仅支持驱动）。
  onCopyObjectDdl: (source: SalesforceSource, objectName: string) => void;
  // 打开云端列表页（仅支持驱动）。
  onOpenCloudListPage: (source: SalesforceSource, objectItem: SalesforceObject) => void;
  // 打开云端对象管理页（仅支持驱动）。
  onOpenCloudEditPage: (source: SalesforceSource, objectItem: SalesforceObject) => void;
  // 打开新建表设计器（仅支持表设计器的驱动）。
  onCreateTable?: (source: SalesforceSource) => void;
  // 打开编辑表结构设计器（仅支持表设计器的驱动）。
  onEditTable?: (source: SalesforceSource, tableName: string) => void;
  // 打开多格式全表导出弹窗。
  onExportTableData?: (source: SalesforceSource, tableName: string) => void;
  // 打开整库备份弹窗（仅支持备份的驱动）。
  onBackupDatabase?: (source: SalesforceSource) => void;
  // 打开单表备份弹窗（仅支持备份的驱动）。
  onBackupTable?: (source: SalesforceSource, tableName: string) => void;
  // 查看存储过程/函数、触发器或定时事件的 DDL 定义。
  onViewSchemaObjectDdl?: (
    source: SalesforceSource,
    objectKind: "routine" | "trigger" | "event",
    objectName: string,
    routineType?: string
  ) => void;
  // 新建本地虚拟视图。
  onCreateVirtualView?: (source: SalesforceSource) => void;
  // 编辑本地虚拟视图。
  onEditVirtualView?: (
    source: SalesforceSource,
    viewNode: Extract<QueryTreeNode, { kind: "virtual-view" }>
  ) => void;
  // 删除本地虚拟视图。
  onDeleteVirtualView?: (
    source: SalesforceSource,
    viewNode: Extract<QueryTreeNode, { kind: "virtual-view" }>
  ) => void;
};

type BuildTreeContextMenuInput = {
  node: QueryTreeNode;
  source: SalesforceSource;
  objectItem?: SalesforceObject | null;
  handlers: SourceTreeContextMenuHandlers;
};

// 根据节点层级与驱动能力生成统一分组、图标与语义色的右键上下文菜单（禁止硬编码数据源分支）。
export function buildSourceTreeContextMenuEntries({
  node,
  source,
  objectItem,
  handlers
}: BuildTreeContextMenuInput): ContextMenuNode[] {
  const driver = getDataSourceDriver(source.sourceType);

  if (node.kind === "source") {
    return [
      {
        type: "group",
        id: "source-primary",
        label: "常用",
        items: [
          {
            id: "source-open-console",
            label: "新建查询",
            icon: menuIcon(TerminalSquare),
            tone: "primary",
            onSelect: () => handlers.onOpenConsole(source)
          },
          {
            id: "source-refresh",
            label: "刷新",
            icon: menuIcon(RefreshCw),
            onSelect: () => handlers.onRefreshSource(source)
          },
          {
            id: "source-test",
            label: "测试连接",
            icon: menuIcon(PlugZap),
            onSelect: () => handlers.onTestSourceConnection(source)
          },
          {
            id: "source-collapse",
            label: "全部折叠",
            icon: menuIcon(FolderMinus),
            onSelect: () => handlers.onCollapseSource(source.id)
          }
        ]
      },
      {
        type: "group",
        id: "source-backup-auth",
        label: "维护",
        items: [
          {
            id: "source-backup-db",
            label: "备份数据库...",
            icon: menuIcon(Archive),
            hidden: !(driver.capabilities.supportsBackup && handlers.onBackupDatabase),
            onSelect: () => handlers.onBackupDatabase?.(source)
          },
          {
            id: "source-oauth",
            label: "重新授权...",
            icon: menuIcon(KeyRound),
            hidden: !driver.capabilities.supportsAuthWindow,
            onSelect: () => handlers.onOpenAuthWindow()
          }
        ]
      },
      {
        type: "group",
        id: "source-manage",
        label: "连接",
        items: [
          {
            id: "source-edit",
            label: "编辑连接...",
            icon: menuIcon(Pencil),
            hidden: !handlers.onEditSource,
            onSelect: () => handlers.onEditSource?.(source)
          },
          {
            id: "source-duplicate",
            label: "复制连接...",
            icon: menuIcon(Copy),
            hidden: !handlers.onDuplicateSource,
            onSelect: () => handlers.onDuplicateSource?.(source)
          }
        ]
      },
      {
        type: "group",
        id: "source-danger",
        items: [
          {
            id: "source-delete",
            label: "删除连接",
            icon: menuIcon(Trash2),
            tone: "danger",
            hidden: !handlers.onDeleteSource,
            onSelect: () => handlers.onDeleteSource?.(source)
          }
        ]
      }
    ];
  }

  if (node.kind === "group") {
    return [
      {
        type: "group",
        id: "group-actions",
        label: "分组",
        items: [
          {
            id: "group-refresh",
            label: "刷新",
            icon: menuIcon(RefreshCw),
            onSelect: () =>
              handlers.onRefreshGroup
                ? handlers.onRefreshGroup(source, node.groupType)
                : handlers.onRefreshSource(source)
          },
          {
            id: "group-open-console",
            label: "新建查询",
            icon: menuIcon(TerminalSquare),
            tone: "primary",
            onSelect: () => handlers.onOpenConsole(source)
          }
        ]
      },
      {
        type: "group",
        id: "group-create",
        label: "新建",
        items: [
          {
            id: "group-create-table",
            label: "新建表...",
            icon: menuIcon(FilePlus2),
            hidden: !(node.groupType === "tables" && driver.capabilities.supportsTableDesigner && handlers.onCreateTable),
            onSelect: () => handlers.onCreateTable?.(source)
          },
          {
            id: "group-create-virtual-view",
            label: "新建虚拟视图...",
            icon: menuIcon(Eye),
            hidden: !(node.groupType === "virtual-views" && handlers.onCreateVirtualView),
            onSelect: () => handlers.onCreateVirtualView?.(source)
          }
        ]
      }
    ];
  }

  if (node.kind === "object-folder") {
    return [
      {
        type: "group",
        id: "object-folder-actions",
        items: [
          {
            id: "object-folder-refresh",
            label: "刷新结构",
            icon: menuIcon(RefreshCw),
            onSelect: () => handlers.onRefreshObject(source, node.objectName)
          },
          {
            id: "object-folder-open-console",
            label: "新建查询",
            icon: menuIcon(TerminalSquare),
            tone: "primary",
            onSelect: () => handlers.onOpenConsole(source, `SELECT * FROM ${node.objectName} LIMIT 100;`)
          }
        ]
      }
    ];
  }

  if (node.kind === "key") {
    return [
      {
        id: "key-copy-name",
        label: "复制键名",
        icon: menuIcon(Copy),
        onSelect: () => handlers.onCopyText(node.keyName, `键 ${node.keyName}`)
      }
    ];
  }

  if (node.kind === "index") {
    return [
      {
        id: "index-copy-name",
        label: "复制索引名",
        icon: menuIcon(Copy),
        onSelect: () => handlers.onCopyText(node.indexName, `索引 ${node.indexName}`)
      }
    ];
  }

  if (node.kind === "column") {
    return [
      {
        type: "group",
        id: "column-copy",
        label: "复制",
        items: [
          {
            id: "column-copy-name",
            label: "复制字段名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.columnName, `字段 ${node.columnName}`)
          },
          {
            id: "column-copy-select",
            label: "复制 SELECT 片段",
            icon: menuIcon(Code2),
            onSelect: () =>
              handlers.onCopyText(
                `SELECT ${node.columnName} FROM ${node.objectName};`,
                "SELECT 语句"
              )
          }
        ]
      }
    ];
  }

  if (node.kind === "collation") {
    return [
      {
        type: "group",
        id: "collation-copy",
        label: "复制",
        items: [
          {
            id: "collation-copy-name",
            label: "复制排序规则名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.collationName, `排序规则 ${node.collationName}`)
          },
          {
            id: "collation-copy-charset",
            label: "复制字符集名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.charset, `字符集 ${node.charset}`)
          }
        ]
      }
    ];
  }

  if (node.kind === "user") {
    return [
      {
        type: "group",
        id: "user-actions",
        items: [
          {
            id: "user-show-grants",
            label: "查看权限",
            icon: menuIcon(TerminalSquare),
            tone: "primary",
            onSelect: () => handlers.onOpenConsole(source, `SHOW GRANTS FOR ${node.accountLabel};`)
          },
          {
            id: "user-copy-account",
            label: "复制账号名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.accountLabel, `账号 ${node.accountLabel}`)
          }
        ]
      }
    ];
  }

  if (node.kind === "routine") {
    const isFunc = node.routineType.toUpperCase() === "FUNCTION";
    const callSnippet = isFunc ? `SELECT ${node.routineName}();` : `CALL ${node.routineName}();`;
    return [
      {
        type: "group",
        id: "routine-actions",
        items: [
          {
            id: "routine-view-ddl",
            label: "查看定义",
            icon: menuIcon(FileCode2),
            tone: "primary",
            hidden: !handlers.onViewSchemaObjectDdl,
            onSelect: () =>
              handlers.onViewSchemaObjectDdl?.(source, "routine", node.routineName, node.routineType)
          },
          {
            id: "routine-open-call",
            label: "调用并查询",
            icon: menuIcon(TerminalSquare),
            onSelect: () => handlers.onOpenConsole(source, callSnippet)
          }
        ]
      },
      {
        type: "group",
        id: "routine-copy",
        items: [
          {
            id: "routine-copy-name",
            label: "复制名称",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.routineName, node.routineName)
          }
        ]
      }
    ];
  }

  if (node.kind === "trigger") {
    return [
      {
        type: "group",
        id: "trigger-actions",
        items: [
          {
            id: "trigger-view-ddl",
            label: "查看定义",
            icon: menuIcon(FileCode2),
            tone: "primary",
            hidden: !handlers.onViewSchemaObjectDdl,
            onSelect: () => handlers.onViewSchemaObjectDdl?.(source, "trigger", node.triggerName)
          },
          {
            id: "trigger-copy-name",
            label: "复制触发器名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.triggerName, `触发器 ${node.triggerName}`)
          }
        ]
      }
    ];
  }

  if (node.kind === "event") {
    return [
      {
        type: "group",
        id: "event-actions",
        items: [
          {
            id: "event-view-ddl",
            label: "查看定义",
            icon: menuIcon(FileCode2),
            tone: "primary",
            hidden: !handlers.onViewSchemaObjectDdl,
            onSelect: () => handlers.onViewSchemaObjectDdl?.(source, "event", node.eventName)
          },
          {
            id: "event-copy-name",
            label: "复制事件名",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.eventName, `事件 ${node.eventName}`)
          }
        ]
      }
    ];
  }

  if (node.kind === "virtual-view") {
    return [
      {
        type: "group",
        id: "virtual-view-actions",
        label: "虚拟视图",
        items: [
          {
            id: "virtual-view-open-console",
            label: "在查询中打开",
            icon: menuIcon(TerminalSquare),
            tone: "primary",
            onSelect: () => handlers.onOpenConsole(source, node.sqlText)
          },
          {
            id: "virtual-view-edit",
            label: "编辑虚拟视图...",
            icon: menuIcon(Pencil),
            hidden: !handlers.onEditVirtualView,
            onSelect: () => handlers.onEditVirtualView?.(source, node)
          },
          {
            id: "virtual-view-copy-sql",
            label: "复制 SQL",
            icon: menuIcon(Copy),
            onSelect: () => handlers.onCopyText(node.sqlText, `虚拟视图 ${node.viewName} SQL`)
          }
        ]
      },
      {
        type: "group",
        id: "virtual-view-danger",
        items: [
          {
            id: "virtual-view-delete",
            label: "删除虚拟视图",
            icon: menuIcon(Trash2),
            tone: "danger",
            hidden: !handlers.onDeleteVirtualView,
            onSelect: () => handlers.onDeleteVirtualView?.(source, node)
          }
        ]
      }
    ];
  }

  // Object / Table 节点菜单：按打开与查询、复制子菜单、导出与备份、云端页面分层展示。
  const targetObject: SalesforceObject = objectItem || {
    name: node.objectName,
    label: node.label,
    queryable: node.queryable,
    createable: false,
    updateable: false,
    deletable: false
  };

  return [
    {
      type: "group",
      id: "object-primary",
      label: "打开与查询",
      items: [
        {
          id: "object-open-data",
          label: "打开数据",
          icon: menuIcon(Table2),
          tone: "primary",
          disabled: !targetObject.queryable,
          onSelect: () => handlers.onOpenObjectData(source, targetObject)
        },
        {
          id: "object-open-console",
          label: "新建查询",
          icon: menuIcon(TerminalSquare),
          onSelect: () =>
            handlers.onOpenConsole(
              source,
              `SELECT * FROM ${targetObject.name} LIMIT 100;`
            )
        },
        {
          id: "object-refresh",
          label: "刷新结构",
          icon: menuIcon(RefreshCw),
          onSelect: () => handlers.onRefreshObject(source, targetObject.name)
        },
        {
          id: "object-edit-table",
          label: "设计表...",
          icon: menuIcon(Settings2),
          hidden: !(driver.capabilities.supportsTableDesigner && handlers.onEditTable && node.objectGroupType !== "views"),
          onSelect: () => handlers.onEditTable?.(source, targetObject.name)
        }
      ]
    },
    {
      type: "group",
      id: "object-copy",
      items: [
        {
          type: "submenu",
          id: "object-copy-submenu",
          label: "复制",
          icon: menuIcon(Copy),
          items: [
            {
              id: "object-copy-name",
              label: "表名",
              icon: menuIcon(Copy),
              onSelect: () => handlers.onCopyText(targetObject.name, `表名 ${targetObject.name}`)
            },
            {
              id: "object-copy-select",
              label: "SELECT 语句",
              icon: menuIcon(Code2),
              onSelect: () =>
                handlers.onCopyText(
                  `SELECT * FROM ${targetObject.name} LIMIT 100;`,
                  "SELECT 语句"
                )
            },
            {
              id: "object-copy-ddl",
              label: "建表 DDL",
              icon: menuIcon(FileCode2),
              hidden: !driver.capabilities.supportsDdl,
              onSelect: () => handlers.onCopyObjectDdl(source, targetObject.name)
            }
          ]
        }
      ]
    },
    {
      type: "group",
      id: "object-export-backup",
      label: "导出与备份",
      items: [
        {
          id: "object-export-data",
          label: "导出数据...",
          icon: menuIcon(Download),
          hidden: !handlers.onExportTableData,
          disabled: !targetObject.queryable,
          onSelect: () => handlers.onExportTableData?.(source, targetObject.name)
        },
        {
          id: "object-backup-table",
          label: "备份表...",
          icon: menuIcon(Archive),
          hidden: !(driver.capabilities.supportsBackup && handlers.onBackupTable),
          onSelect: () => handlers.onBackupTable?.(source, targetObject.name)
        }
      ]
    },
    {
      type: "group",
      id: "object-cloud",
      label: "云端",
      items: [
        {
          id: "object-cloud-list",
          label: "打开云端列表",
          icon: menuIcon(ExternalLink),
          hidden: !driver.gridAdapter.supportsOpenRecordPage,
          disabled: !targetObject.queryable,
          onSelect: () => handlers.onOpenCloudListPage(source, targetObject)
        },
        {
          id: "object-cloud-edit",
          label: "打开对象设置",
          icon: menuIcon(Settings2),
          hidden: !driver.gridAdapter.supportsOpenRecordPage,
          onSelect: () => handlers.onOpenCloudEditPage(source, targetObject)
        }
      ]
    }
  ];
}
