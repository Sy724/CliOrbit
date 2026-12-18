import type React from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const INTERACTIVE_SELECTOR =
  "button, input, textarea, select, option, a, label, [data-no-drag]";

/**
 * Reliable macOS titlebar drag handler for Tauri v2 overlay windows.
 * Initiates native OS window drag on primary mouse down anywhere except interactive controls,
 * and toggles maximize on double-click (standard macOS behavior).
 */
export function handleTitlebarMouseDown(e: React.MouseEvent<HTMLElement>) {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;

  if (e.detail === 2) {
    void getCurrentWindow().toggleMaximize().catch(() => {});
  } else {
    void getCurrentWindow().startDragging().catch(() => {});
  }
}
