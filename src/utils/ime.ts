import type React from "react";

const IME_ENTER_GRACE_MS = 80;

/**
 * Returns true when a key event is part of an active IME composition
 * (including the macOS WKWebView edge case where `compositionend` fires
 * immediately before the confirming `Enter` keydown).
 */
export function isImeComposingKeyEvent(
  e: React.KeyboardEvent,
  composing: boolean,
  lastCompositionEndAt: number
): boolean {
  const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
  if (
    composing ||
    native.isComposing ||
    native.keyCode === 229 ||
    e.key === "Process"
  ) {
    return true;
  }
  if (
    e.key === "Enter" &&
    lastCompositionEndAt > 0 &&
    performance.now() - lastCompositionEndAt < IME_ENTER_GRACE_MS
  ) {
    return true;
  }
  return false;
}
