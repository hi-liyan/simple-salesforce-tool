import type { ReactNode } from "react";

// 右键菜单项语义色：用于区分主动作、常规操作、警告与危险操作。
export type MenuItemTone = "default" | "primary" | "warning" | "danger";

// 普通可点击菜单项。
export type ContextMenuActionItem = {
  // 节点类型（可省略，默认为 item）。
  type?: "item";
  // 菜单项唯一标识。
  id: string;
  // 菜单项显示文本。
  label: string;
  // 左侧图标（推荐 14px lucide-react 图标）。
  icon?: ReactNode;
  // 右侧快捷键提示（例如 "Ctrl+C" / "F2"）。
  shortcut?: string;
  // 右侧轻量徽章文案（例如 "只读"）。
  badge?: string;
  // 语义色：支持 primary / warning / danger 视觉区分。
  tone?: MenuItemTone;
  // 是否显示选中勾标。
  checked?: boolean;
  // 是否禁用交互。
  disabled?: boolean;
  // 是否隐藏（自动参与空分组与多余分隔线裁剪）。
  hidden?: boolean;
  // 选中后执行回调（引擎会自动先关闭菜单再调用）。
  onSelect: () => void;
};

// 二级子菜单项。
export type ContextMenuSubmenuItem = {
  // 节点类型：子菜单。
  type: "submenu";
  // 唯一标识。
  id: string;
  // 子菜单触发文本。
  label: string;
  // 左侧图标。
  icon?: ReactNode;
  // 是否禁用展开。
  disabled?: boolean;
  // 是否隐藏。
  hidden?: boolean;
  // 子菜单内部节点列表。
  items: ContextMenuNode[];
};

// 分组节点：支持可选轻量分组标题，组间自动插入分隔线。
export type ContextMenuGroup = {
  // 节点类型：分组。
  type: "group";
  // 分组唯一标识。
  id: string;
  // 可选分组标题文案。
  label?: string;
  // 分组内部节点列表。
  items: ContextMenuNode[];
};

// 分隔线节点。
export type ContextMenuSeparator = {
  // 节点类型：分隔线。
  type: "separator";
  // 分隔线唯一标识。
  id: string;
};

// 统一右键菜单树节点联合类型。
export type ContextMenuNode =
  | ContextMenuActionItem
  | ContextMenuSubmenuItem
  | ContextMenuGroup
  | ContextMenuSeparator;

// 标准化后的二级子菜单项（子项已完成归一化裁剪）。
export type NormalizedContextMenuSubmenuItem = Omit<ContextMenuSubmenuItem, "items"> & {
  // 已规范化的子节点列表。
  items: NormalizedContextMenuRow[];
};

// 标准化后的可执行叶子或子菜单项（供渲染与键盘导航共用）。
export type NormalizedContextMenuItem = ContextMenuActionItem | NormalizedContextMenuSubmenuItem;

// 标准化后的分组标题项。
export type NormalizedContextMenuHeader = {
  // 节点类型：分组标题。
  type: "header";
  // 唯一标识。
  id: string;
  // 标题文本。
  label: string;
};

// 标准化后的扁平渲染行。
export type NormalizedContextMenuRow =
  | NormalizedContextMenuItem
  | NormalizedContextMenuHeader
  | ContextMenuSeparator;

// 全局右键菜单打开参数。
export type OpenContextMenuOptions = {
  // 菜单最小宽度（像素），默认 204。
  minWidth?: number;
  // 菜单来源标识（便于调试或扩展）。
  sourceId?: string;
  // 菜单关闭时回调（可选）。
  onClose?: () => void;
};
