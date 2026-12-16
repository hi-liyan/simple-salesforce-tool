import { Clipboard, Copy, PencilLine, Plus, Trash2 } from "lucide-react";
import type { ContextMenuNode } from "../../components/context-menu";
import type { TerminalCommandGroup, TerminalCommandItem } from "../../types";

type CommandMenuActions = {
  // 粘贴命令文本到当前终端（不自动执行）。
  onFill: () => void;
  // 复制命令文本到系统剪贴板。
  onCopy: () => void;
  // 打开编辑弹窗。
  onEdit: () => void;
  // 触发删除二次确认弹窗。
  onDelete: () => void;
};

type GroupMenuActions = {
  // 在当前分组新建命令。
  onCreateCommand: () => void;
  // 重命名当前分组。
  onRenameGroup: () => void;
  // 触发删除分组二次确认弹窗。
  onDeleteGroup: () => void;
};

// 构建常用命令条目的统一右键菜单项列表。
export function buildCommandContextMenuItems(
  _groupId: string,
  _item: TerminalCommandItem,
  actions: CommandMenuActions
): ContextMenuNode[] {
  return [
    {
      type: "group",
      id: "command-transfer",
      items: [
        {
          id: "paste-to-terminal",
          label: "粘贴到当前终端",
          icon: <Clipboard size={14} />,
          onSelect: actions.onFill // 行内注释：仅填入当前终端输入缓冲区，不自动回车执行。
        },
        {
          id: "copy-to-clipboard",
          label: "复制到剪贴板",
          icon: <Copy size={14} />,
          onSelect: actions.onCopy // 行内注释：写入系统剪贴板并触发轻量提示。
        }
      ]
    },
    {
      type: "group",
      id: "command-manage",
      items: [
        {
          id: "edit-command",
          label: "编辑",
          icon: <PencilLine size={14} />,
          onSelect: actions.onEdit
        },
        {
          id: "delete-command",
          label: "删除",
          icon: <Trash2 size={14} />,
          tone: "danger",
          onSelect: actions.onDelete // 行内注释：交由父组件弹出二次确认框。
        }
      ]
    }
  ];
}

// 构建命令分组头部的统一右键菜单项列表。
export function buildGroupContextMenuItems(
  _group: TerminalCommandGroup,
  actions: GroupMenuActions
): ContextMenuNode[] {
  return [
    {
      type: "group",
      id: "group-create",
      items: [
        {
          id: "create-command-in-group",
          label: "在此分组新建命令",
          icon: <Plus size={14} />,
          onSelect: actions.onCreateCommand
        }
      ]
    },
    {
      type: "group",
      id: "group-manage",
      items: [
        {
          id: "rename-group",
          label: "重命名分组",
          icon: <PencilLine size={14} />,
          onSelect: actions.onRenameGroup
        },
        {
          id: "delete-group",
          label: "删除分组",
          icon: <Trash2 size={14} />,
          tone: "danger",
          onSelect: actions.onDeleteGroup // 行内注释：删除分组同样复用二次确认框。
        }
      ]
    }
  ];
}
