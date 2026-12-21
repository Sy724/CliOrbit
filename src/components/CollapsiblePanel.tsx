import type { ReactNode } from "react";

interface CollapsiblePanelProps {
  collapsed: boolean;
  /** Expanded width in px. */
  width: number;
  /** Whether the width/opacity transition is currently enabled. */
  animating: boolean;
  children: ReactNode;
}

/** Sidebar width in px; keep in sync with `w-60` on <Sidebar>. */
export const SIDEBAR_WIDTH = 240;

/**
 * Wraps a side panel so collapsing animates width + opacity instead of
 * unmounting it. While collapsed the content is inert (no focus / clicks).
 */
export function CollapsiblePanel({
  collapsed,
  width,
  animating,
  children,
}: CollapsiblePanelProps) {
  return (
    <div
      inert={collapsed}
      aria-hidden={collapsed}
      style={{ width: collapsed ? 0 : width }}
      className={`h-full shrink-0 overflow-hidden ${
        animating
          ? "transition-[width,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]"
          : ""
      } ${collapsed ? "opacity-0" : "opacity-100"}`}
    >
      {children}
    </div>
  );
}
