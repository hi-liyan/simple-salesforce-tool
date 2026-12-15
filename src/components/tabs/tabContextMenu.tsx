import { ArrowLeftToLine, ArrowRightToLine, Pencil, Trash2, X, XCircle } from "lucide-react";
import type { ContextMenuNode } from "../context-menu";

type BuildTabContextMenuInput = {
  // 是否支持重命名。
  canRename?: boolean;
  // 是否支持关闭当前。
  canCloseCurrent?: boolean;
  // 是否存在左侧标签。
  hasLeftTabs: boolean;
  // 是否存在右侧标签。
  hasRightTabs: boolean;
  // 是否存在其他标签。
  hasOtherTabs: boolean;
  // 是否存在任何可关闭标签。
  hasAnyTabs: boolean;
  // 重命名回调。
  onRename?: () => void;
  // 关闭当前回调。
  onCloseCurrent?: () => void;
  // 关闭左侧回调。
  onCloseLeft?: () => void;
  // 关闭右侧回调。
  onCloseRight?: () => void;
  // 关闭其他回调。
  onCloseOthers?: () => void;
  // 全部关闭回调。
  onCloseAll?: () => void;
};

// 通用 Tab 右键菜单构建器：统一工作区、终端、工具与 SOQL 编辑器 Tab 的分组、图标和危险操作语义。
export function buildTabContextMenuNodes({
  canRename = false,
  canCloseCurrent = true,
  hasLeftTabs,
  hasRightTabs,
  hasOtherTabs,
  hasAnyTabs,
  onRename,
  onCloseCurrent,
  onCloseLeft,
  onCloseRight,
  onCloseOthers,
  onCloseAll
}: BuildTabContextMenuInput): ContextMenuNode[] {
  return [
    {
      type: "group",
      id: "tab-edit",
      label: "操作",
      items: [
        {
          id: "tab-rename",
          label: "重命名",
          icon: <Pencil size={13} />,
          hidden: !onRename,
          disabled: !canRename,
          onSelect: () => onRename?.()
        }
      ]
    },
    {
      type: "group",
      id: "tab-close",
      label: "关闭",
      items: [
        {
          id: "tab-close-current",
          label: "关闭",
          icon: <X size={13} />,
          disabled: !canCloseCurrent || !onCloseCurrent,
          onSelect: () => onCloseCurrent?.()
        },
        {
          id: "tab-close-left",
          label: "关闭左侧",
          icon: <ArrowLeftToLine size={13} />,
          disabled: !hasLeftTabs || !onCloseLeft,
          onSelect: () => onCloseLeft?.()
        },
        {
          id: "tab-close-right",
          label: "关闭右侧",
          icon: <ArrowRightToLine size={13} />,
          disabled: !hasRightTabs || !onCloseRight,
          onSelect: () => onCloseRight?.()
        },
        {
          id: "tab-close-others",
          label: "关闭其他",
          icon: <XCircle size={13} />,
          disabled: !hasOtherTabs || !onCloseOthers,
          onSelect: () => onCloseOthers?.()
        }
      ]
    },
    {
      type: "group",
      id: "tab-danger",
      items: [
        {
          id: "tab-close-all",
          label: "全部关闭",
          icon: <Trash2 size={13} />,
          tone: "danger",
          disabled: !hasAnyTabs || !onCloseAll,
          onSelect: () => onCloseAll?.()
        }
      ]
    }
  ];
}
