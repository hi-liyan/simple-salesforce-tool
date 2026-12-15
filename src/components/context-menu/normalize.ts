import type {
  ContextMenuNode,
  NormalizedContextMenuItem,
  NormalizedContextMenuRow
} from "./types";

// 递归展开分组与过滤隐藏节点，返回干净的扁平渲染序列。
function flattenNodes(nodes: ContextMenuNode[]): NormalizedContextMenuRow[] {
  const result: NormalizedContextMenuRow[] = [];

  for (const node of nodes) {
    if (node.type === "separator") {
      result.push(node);
      continue;
    }

    if (node.type === "group") {
      const inner = flattenNodes(node.items); // 行内注释：递归展开子项并剔除隐藏节点。
      const hasActionItem = inner.some((row) => row.type !== "separator" && row.type !== "header");
      if (!hasActionItem) continue; // 行内注释：空分组不渲染标题也不产生多余分隔线。

      if (result.length > 0) {
        result.push({ type: "separator", id: `sep-before-${node.id}` }); // 行内注释：分组前自动补齐分隔线。
      }
      if (node.label) {
        result.push({ type: "header", id: `hdr-${node.id}`, label: node.label });
      }
      result.push(...inner);
      continue;
    }

    if (node.hidden) continue;

    if (node.type === "submenu") {
      const normalizedChildren = normalizeMenuNodes(node.items);
      const hasEnabledChild = normalizedChildren.some((row) => row.type !== "separator" && row.type !== "header");
      if (!hasEnabledChild) continue; // 行内注释：无可用子项的子菜单自动隐藏。
      result.push({
        ...node,
        items: normalizedChildren
      });
      continue;
    }

    result.push({
      ...node,
      type: "item"
    });
  }

  return result;
}

// 规范化右键菜单节点：自动剔除隐藏项、空分组、首尾分隔线以及连续分隔线。
export function normalizeMenuNodes(nodes: ContextMenuNode[]): NormalizedContextMenuRow[] {
  const flat = flattenNodes(nodes);
  const cleaned: NormalizedContextMenuRow[] = [];

  for (const row of flat) {
    if (row.type === "separator") {
      if (cleaned.length === 0) continue; // 行内注释：丢弃顶部多余分隔线。
      if (cleaned[cleaned.length - 1].type === "separator") continue; // 行内注释：合并相邻分隔线。
      if (cleaned[cleaned.length - 1].type === "header") continue; // 行内注释：避免标题紧跟分隔线。
    }
    cleaned.push(row);
  }

  // 移除尾部多余的分隔线或孤立标题。
  while (
    cleaned.length > 0 &&
    (cleaned[cleaned.length - 1].type === "separator" || cleaned[cleaned.length - 1].type === "header")
  ) {
    cleaned.pop();
  }

  return cleaned;
}

// 提取可参与键盘上下导航的非禁用项列表。
export function getFocusableMenuItems(rows: NormalizedContextMenuRow[]): NormalizedContextMenuItem[] {
  return rows.filter(
    (row): row is NormalizedContextMenuItem =>
      row.type !== "separator" && row.type !== "header" && !row.disabled
  );
}
