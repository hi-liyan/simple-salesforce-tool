// 视口安全边距（像素）：避免菜单紧贴窗口边缘。
const VIEWPORT_PADDING_PX = 8;

type RectSize = {
  // 面板测量宽度。
  width: number;
  // 面板测量高度。
  height: number;
};

// 计算主右键菜单位置：靠近右/下边界时自动翻转到光标左/上方。
export function computeMenuPosition(
  anchorX: number,
  anchorY: number,
  menuSize: RectSize,
  viewportWidth = window.innerWidth,
  viewportHeight = window.innerHeight
): { left: number; top: number } {
  let left = anchorX;
  let top = anchorY;

  // 右侧空间不足时向左翻转。
  if (left + menuSize.width > viewportWidth - VIEWPORT_PADDING_PX) {
    left = anchorX - menuSize.width;
  }
  // 底部空间不足时向上翻转。
  if (top + menuSize.height > viewportHeight - VIEWPORT_PADDING_PX) {
    top = anchorY - menuSize.height;
  }

  // 最终钳制在视口安全区域内，防止超长菜单溢出负坐标。
  return {
    left: Math.max(VIEWPORT_PADDING_PX, Math.min(left, viewportWidth - menuSize.width - VIEWPORT_PADDING_PX)),
    top: Math.max(VIEWPORT_PADDING_PX, Math.min(top, viewportHeight - menuSize.height - VIEWPORT_PADDING_PX))
  };
}

// 计算二级子菜单位置：优先贴父项右侧，空间不足时自动翻转到左侧。
export function computeSubmenuPosition(
  triggerRect: DOMRect,
  submenuSize: RectSize,
  viewportWidth = window.innerWidth,
  viewportHeight = window.innerHeight
): { left: number; top: number } {
  const gapX = 4;
  const preferRightLeft = triggerRect.right + gapX;
  const left =
    preferRightLeft + submenuSize.width <= viewportWidth - VIEWPORT_PADDING_PX
      ? preferRightLeft
      : triggerRect.left - submenuSize.width - gapX; // 行内注释：右侧不足时折返到父菜单左侧。

  const top = Math.max(
    VIEWPORT_PADDING_PX,
    Math.min(triggerRect.top - 4, viewportHeight - submenuSize.height - VIEWPORT_PADDING_PX)
  );

  return {
    left: Math.max(VIEWPORT_PADDING_PX, Math.min(left, viewportWidth - submenuSize.width - VIEWPORT_PADDING_PX)),
    top
  };
}
