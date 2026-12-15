import { useEffect, useRef } from "react";
import { Braces, Copy, Eraser, ExternalLink, FileSpreadsheet, FileText, RotateCcw, TerminalSquare } from "lucide-react";
import { closeContextMenu, openContextMenu, type ContextMenuNode } from "../../context-menu";
import type { ExportFormat } from "../../../types";
import { RowContextMenuState } from "../types";

type RowContextMenuProps = {
  // 当前右键菜单状态。
  menuState: RowContextMenuState;
  // 复制单元格值。
  onCopyCell: () => void;
  // 将选中行或当前行复制为指定格式。
  onCopyRowsAsFormat: (format: Exclude<ExportFormat, "xlsx">) => void;
  // 设置单元格为空（None/Null）。
  onSetNullish: () => void;
  // 设置单元格恢复默认值。
  onSetDefaultValue: () => void;
  // 打开 Salesforce 记录页。
  onOpenRecordPage: () => void;
  // 当前上下文是否允许打开 Salesforce 记录页。
  canOpenRecordPage: boolean;
  // 是否显示“打开 Salesforce 记录页”菜单项。
  showOpenRecordPage: boolean;
};

// 行右键菜单：桥接全局单例右键菜单引擎，提供分组、图标与「复制为」二级子菜单。
export function RowContextMenu({
  menuState,
  onCopyCell,
  onCopyRowsAsFormat,
  onSetNullish,
  onSetDefaultValue,
  onOpenRecordPage,
  canOpenRecordPage,
  showOpenRecordPage
}: RowContextMenuProps) {
  // 缓存最新回调函数，避免父组件重渲染导致菜单闪烁重建。
  const callbacksRef = useRef({
    onCopyCell,
    onCopyRowsAsFormat,
    onSetNullish,
    onSetDefaultValue,
    onOpenRecordPage
  });
  callbacksRef.current = {
    onCopyCell,
    onCopyRowsAsFormat,
    onSetNullish,
    onSetDefaultValue,
    onOpenRecordPage
  };

  useEffect(() => {
    const entries: ContextMenuNode[] = [
      {
        type: "group",
        id: "grid-clipboard",
        label: "剪贴板",
        items: [
          {
            id: "copy-cell",
            label: "复制单元格",
            icon: <Copy size={13} />,
            shortcut: "Ctrl+C",
            onSelect: () => callbacksRef.current.onCopyCell()
          },
          {
            type: "submenu",
            id: "copy-rows-as",
            label: "复制为",
            icon: <FileSpreadsheet size={13} />,
            items: [
              {
                id: "copy-rows-sql",
                label: "SQL INSERT",
                icon: <TerminalSquare size={13} />,
                onSelect: () => callbacksRef.current.onCopyRowsAsFormat("sqlInsert")
              },
              {
                id: "copy-rows-json",
                label: "JSON",
                icon: <Braces size={13} />,
                onSelect: () => callbacksRef.current.onCopyRowsAsFormat("json")
              },
              {
                id: "copy-rows-csv",
                label: "CSV",
                icon: <FileSpreadsheet size={13} />,
                onSelect: () => callbacksRef.current.onCopyRowsAsFormat("csv")
              },
              {
                id: "copy-rows-md",
                label: "Markdown",
                icon: <FileText size={13} />,
                onSelect: () => callbacksRef.current.onCopyRowsAsFormat("markdown")
              }
            ]
          }
        ]
      },
      {
        type: "group",
        id: "grid-edit",
        label: "编辑",
        items: [
          {
            id: "set-nullish",
            label: menuState.nullishActionLabel,
            icon: <Eraser size={13} />,
            hidden: !menuState.canSetNullish,
            onSelect: () => callbacksRef.current.onSetNullish()
          },
          {
            id: "set-default-value",
            label: menuState.defaultValueActionLabel,
            icon: <RotateCcw size={13} />,
            hidden: !menuState.canSetDefaultValue,
            onSelect: () => callbacksRef.current.onSetDefaultValue()
          }
        ]
      },
      {
        type: "group",
        id: "grid-external",
        label: "外部",
        items: [
          {
            id: "open-record-page",
            label: "打开记录页",
            icon: <ExternalLink size={13} />,
            hidden: !showOpenRecordPage,
            disabled: !canOpenRecordPage,
            onSelect: () => callbacksRef.current.onOpenRecordPage()
          }
        ]
      }
    ];

    openContextMenu(
      { clientX: menuState.x, clientY: menuState.y },
      entries,
      { sourceId: "datagrid.row", minWidth: 204 }
    );

    return () => {
      closeContextMenu(); // 行内注释：卸载时同步收起全局单例菜单。
    };
  }, [
    menuState.x,
    menuState.y,
    menuState.canSetNullish,
    menuState.nullishActionLabel,
    menuState.canSetDefaultValue,
    menuState.defaultValueActionLabel,
    showOpenRecordPage,
    canOpenRecordPage
  ]);

  return null;
}
