import { useEffect, useRef, useState } from "react";

interface ResizeHandleProps {
  /** Called with cumulative deltaX in pixels since mouseDown */
  onDragStart?: () => void;
  onDragMove: (deltaX: number) => void;
  onDragEnd?: () => void;
  onReset?: () => void;
  title?: string;
}

export function ResizeHandle({
  onDragStart,
  onDragMove,
  onDragEnd,
  onReset,
  title,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const startXRef = useRef(0);
  const callbacksRef = useRef({ onDragStart, onDragMove, onDragEnd });
  callbacksRef.current = { onDragStart, onDragMove, onDragEnd };

  useEffect(() => {
    if (!dragging) return;

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const handleMove = (e: MouseEvent) => {
      callbacksRef.current.onDragMove(e.clientX - startXRef.current);
    };

    const handleUp = () => {
      setDragging(false);
      callbacksRef.current.onDragEnd?.();
    };

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);

    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [dragging]);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title={title}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        startXRef.current = e.clientX;
        callbacksRef.current.onDragStart?.();
        setDragging(true);
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        onReset?.();
      }}
      className="group relative z-20 -mx-[3px] flex w-[6px] shrink-0 cursor-col-resize items-stretch justify-center select-none"
    >
      <div
        className={`w-[2px] transition-colors ${
          dragging
            ? "bg-indigo-500/80"
            : "bg-transparent group-hover:bg-indigo-500/50"
        }`}
      />
    </div>
  );
}
