import { create } from "zustand";
import { normalizeMenuNodes } from "./normalize";
import type { NormalizedContextMenuRow, ContextMenuNode, OpenContextMenuOptions } from "./types";

// 全局单例右键菜单会话状态。
export type ContextMenuSession = {
  // 每次打开递增的会话版本号（用于强制重置高亮与子菜单）。
  sessionId: number;
  // 鼠标触发时的 X 坐标。
  x: number;
  // 鼠标触发时的 Y 坐标。
  y: number;
  // 规范化后的菜单渲染行。
  rows: NormalizedContextMenuRow[];
  // 菜单最小宽度（像素）。
  minWidth: number;
  // 菜单来源标识。
  sourceId?: string;
  // 菜单关闭回调。
  onClose?: () => void;
};

type ContextMenuStoreState = {
  // 当前打开的菜单会话；null 表示关闭。
  session: ContextMenuSession | null;
  // 打开新菜单（自动替换旧菜单，确保全局唯一）。
  open: (x: number, y: number, items: ContextMenuNode[], options?: OpenContextMenuOptions) => void;
  // 关闭当前菜单。
  close: () => void;
};

// 会话递增计数器。
let nextSessionId = 1;

// 全局单例右键菜单 Store：纯瞬态内存状态，禁止持久化。
export const useContextMenuStore = create<ContextMenuStoreState>((set, get) => ({
  session: null,
  open: (x, y, items, options) => {
    const prev = get().session;
    prev?.onClose?.(); // 行内注释：新菜单接管前通知旧菜单清理回调。

    const rows = normalizeMenuNodes(items);
    if (rows.length === 0) {
      set({ session: null }); // 行内注释：全部项隐藏时不显示空白壳。
      return;
    }

    set({
      session: {
        sessionId: nextSessionId++,
        x,
        y,
        rows,
        minWidth: options?.minWidth ?? 204,
        sourceId: options?.sourceId,
        onClose: options?.onClose
      }
    });
  },
  close: () => {
    const prev = get().session;
    if (!prev) return;
    set({ session: null });
    prev.onClose?.();
  }
}));
