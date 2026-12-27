import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { formatTimestamp } from "../api";
import { useI18n } from "../i18n";

export interface TurnNode {
  turnNumber: number;
  messageIndex: number;
  messageId: string;
  preview: string;
  timestamp: number | null;
}

interface TurnMinimapProps {
  nodes: TurnNode[];
  activeMessageIndex: number;
  onJump: (node: TurnNode) => void;
}

export function TurnMinimap({
  nodes,
  activeMessageIndex,
  onJump,
}: TurnMinimapProps) {
  const { locale, t } = useI18n();
  const [hovered, setHovered] = useState<{
    node: TurnNode;
    top: number;
    left: number;
  } | null>(null);

  useEffect(() => {
    setHovered(null);
  }, [nodes]);

  if (nodes.length === 0) return null;

  let activeTurnNumber = nodes[0].turnNumber;
  for (const n of nodes) {
    if (n.messageIndex <= activeMessageIndex) {
      activeTurnNumber = n.turnNumber;
    } else {
      break;
    }
  }

  return (
    <>
      <nav
        aria-label={t("minimap.navLabel")}
        className="flex w-6 shrink-0 flex-col items-center overflow-y-auto py-3 pl-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onMouseLeave={() => setHovered(null)}
      >
        <div className="my-auto flex flex-col items-center gap-0.5">
          {nodes.map((node) => {
            const isActive = node.turnNumber === activeTurnNumber;
            const isHovered = hovered?.node.messageId === node.messageId;
            return (
              <button
                key={node.messageId}
                type="button"
                onClick={() => onJump(node)}
                onMouseEnter={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const clampedTop = Math.max(
                    64,
                    Math.min(window.innerHeight - 130, rect.top - 12)
                  );
                  setHovered({
                    node,
                    top: clampedTop,
                    left: rect.right + 10,
                  });
                }}
                onMouseLeave={() =>
                  setHovered((cur) =>
                    cur?.node.messageId === node.messageId ? null : cur
                  )
                }
                aria-label={t("minimap.turnLabel", { n: node.turnNumber })}
                aria-current={isActive ? "true" : undefined}
                className="group flex h-2.5 w-4 cursor-pointer items-center justify-start focus:outline-none"
              >
                <span
                  className={`block rounded-full transition-all duration-150 ${
                    isActive
                      ? "h-[3px] w-3.5 bg-indigo-400"
                      : isHovered
                      ? "h-[3px] w-3 bg-indigo-300/75"
                      : "h-[2px] w-2 bg-zinc-600/60 group-hover:w-3 group-hover:bg-zinc-400"
                  }`}
                />
              </button>
            );
          })}
        </div>
      </nav>

      {/* Portal to body so backdrop-filter/transform on ancestors cannot shift fixed coordinates */}
      {hovered &&
        createPortal(
          <div
            style={{ top: hovered.top, left: hovered.left }}
            className="popover-surface pointer-events-none fixed z-50 w-72 rounded-xl border border-zinc-700/90 bg-zinc-900/95 px-3 py-2.5 shadow-2xl"
          >
            <div className="mb-1 flex items-center justify-between text-micro text-zinc-400">
              <span className="font-semibold text-indigo-400">
                #{hovered.node.turnNumber} {t("minimap.turnLabel", { n: hovered.node.turnNumber })}
              </span>
              {hovered.node.timestamp && (
                <span className="font-mono text-micro text-zinc-500">
                  {formatTimestamp(hovered.node.timestamp, locale)}
                </span>
              )}
            </div>
            <p className="line-clamp-4 text-xs leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">
              {hovered.node.preview}
            </p>
          </div>,
          document.body
        )}
    </>
  );
}
