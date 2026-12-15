import { useEffect } from "react";
import { createPortal } from "react-dom";
import { ContextMenuPanel } from "./ContextMenuPanel";
import { useContextMenuStore } from "./contextMenuStore";

// 全局单例右键菜单宿主：在应用根组件挂载一次，通过 Portal 渲染并统一托管生命周期。
export function ContextMenuHost() {
  const session = useContextMenuStore((state) => state.session);
  const close = useContextMenuStore((state) => state.close);

  // 菜单打开期间统一监听外部点击、滚动、窗口失焦与缩放以自动收起菜单。
  useEffect(() => {
    if (!session) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-context-menu-panel="true"]')) return; // 行内注释：点击菜单内部不触发关闭。
      close();
    };

    const handleScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('[data-context-menu-panel="true"]')) return; // 行内注释：超长菜单自身滚动时不关闭。
      close();
    };

    const handleWindowChange = () => {
      close();
    };

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleWindowChange);
    window.addEventListener("blur", handleWindowChange);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleWindowChange);
      window.removeEventListener("blur", handleWindowChange);
    };
  }, [session, close]);

  if (!session) return null;

  return createPortal(
    /* 根菜单面板：通过 sessionId 作为 key，确保每次右键重新打开时重置内部高亮与子菜单状态。 */
    <ContextMenuPanel
      key={session.sessionId}
      rows={session.rows}
      minWidth={session.minWidth}
      anchorX={session.x}
      anchorY={session.y}
      isRoot
      zIndex={140}
      onCloseAll={close}
    />,
    document.body
  );
}
