import type React from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isMac } from "./utils/platform";

const INTERACTIVE_SELECTOR =
  "button, input, textarea, select, option, a, label, [data-no-drag]";

/**
 * Reliable macOS titlebar drag handler for Tauri v2 overlay windows.
 * On Windows/Linux, native OS decorations handle dragging and maximizing.
 */
export function handleTitlebarMouseDown(e: React.MouseEvent<HTMLElement>) {
  if (!isMac) return;
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;

  if (e.detail === 2) {
    void getCurrentWindow().toggleMaximize().catch(() => {});
  } else {
    void getCurrentWindow().startDragging().catch(() => {});
  }
}

export const titlebarDragProps = isMac
  ? ({
      "data-tauri-drag-region": true,
      onMouseDown: handleTitlebarMouseDown,
    } as const)
  : ({} as const);

export const dragRegionAttr = isMac
  ? ({ "data-tauri-drag-region": true } as const)
  : ({} as const);
