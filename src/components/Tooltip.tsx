import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { formatShortcut } from "../utils/platform";

interface TooltipProps {
  content: ReactNode;
  shortcut?: string;
  side?: "top" | "bottom";
  delayMs?: number;
  children: ReactNode;
}

export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  delayMs = 150,
  children,
}: TooltipProps) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const show = useCallback(() => {
    if (!content) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      setOpen(true);
    }, delayMs);
  }, [content, delayMs]);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, []);

  useEffect(() => () => clearTimer(), []);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !tipRef.current) {
      setPos(null);
      return;
    }
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const tipRect = tipRef.current.getBoundingClientRect();
    const pad = 8;
    const gap = 7;

    let left = triggerRect.left + triggerRect.width / 2 - tipRect.width / 2;
    left = Math.max(pad, Math.min(window.innerWidth - tipRect.width - pad, left));

    let top =
      side === "bottom"
        ? triggerRect.bottom + gap
        : triggerRect.top - tipRect.height - gap;

    if (side === "bottom" && top + tipRect.height > window.innerHeight - pad) {
      top = triggerRect.top - tipRect.height - gap;
    } else if (side === "top" && top < pad) {
      top = triggerRect.bottom + gap;
    }

    setPos({ left, top });
  }, [open, side, content, shortcut]);

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={show}
        onMouseLeave={hide}
        onPointerDown={hide}
        onFocus={show}
        onBlur={hide}
        className="inline-flex items-center"
      >
        {children}
      </span>
      {open &&
        content &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{
              left: pos ? `${pos.left}px` : "-9999px",
              top: pos ? `${pos.top}px` : "-9999px",
              opacity: pos ? 1 : 0,
            }}
            className="pointer-events-none fixed z-[9999] max-w-xs rounded-lg border border-zinc-700/90 bg-zinc-900/95 px-2.5 py-1.5 text-caption leading-snug text-zinc-100 shadow-xl backdrop-blur-sm transition-opacity duration-100"
          >
            {typeof content === "string" ? (
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="truncate">{content}</span>
                {shortcut && (
                  <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 py-0.2 font-mono text-micro text-zinc-300">
                    {formatShortcut(shortcut)}
                  </kbd>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                {content}
                {shortcut && (
                  <kbd className="self-start rounded border border-zinc-700 bg-zinc-800 px-1 py-0.2 font-mono text-micro text-zinc-300">
                    {formatShortcut(shortcut)}
                  </kbd>
                )}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
