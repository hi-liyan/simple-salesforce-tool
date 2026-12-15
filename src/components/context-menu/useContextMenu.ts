import type { MouseEvent as ReactMouseEvent } from "react";
import { useCallback } from "react";
import { useContextMenuStore } from "./contextMenuStore";
import type { ContextMenuNode, OpenContextMenuOptions } from "./types";

type PointOrMouseEvent =
  | { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }
  | ReactMouseEvent;

// 统一右键菜单命令式入口：任何组件或逻辑层均可直接打开全局唯一菜单。
export function openContextMenu(
  eventOrPoint: PointOrMouseEvent,
  items: ContextMenuNode[],
  options?: OpenContextMenuOptions
) {
  eventOrPoint.preventDefault?.(); // 行内注释：阻止 WebView 原生右键菜单弹出。
  eventOrPoint.stopPropagation?.(); // 行内注释：防止父级容器重复接管并覆盖当前节点菜单。
  useContextMenuStore.getState().open(eventOrPoint.clientX, eventOrPoint.clientY, items, options);
}

// 关闭当前打开的全局右键菜单。
export function closeContextMenu() {
  useContextMenuStore.getState().close();
}

// 统一右键菜单 Hook：便于函数组件稳定获取 openMenu / closeMenu。
export function useContextMenu() {
  const openMenu = useCallback(
    (
      eventOrPoint: PointOrMouseEvent,
      items: ContextMenuNode[],
      options?: OpenContextMenuOptions
    ) => {
      openContextMenu(eventOrPoint, items, options);
    },
    []
  );

  const closeMenu = useCallback(() => {
    closeContextMenu();
  }, []);

  return { openMenu, closeMenu };
}
