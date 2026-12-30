import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Coins } from "lucide-react";
import { formatTokens, formatUsd } from "../api";
import { useI18n } from "../i18n";

export interface TokenUsageSummaryData {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
  estimatedCostUsd?: number | null;
}

interface TokenUsagePopoverProps {
  usage: TokenUsageSummaryData;
  maxBudgetUsd?: number | null;
  models?: string[];
  metaLabel?: string;
}

export function TokenUsagePopover({
  usage,
  maxBudgetUsd,
  models,
  metaLabel,
}: TokenUsagePopoverProps) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const reasoningTokens = usage.reasoningTokens ?? 0;
  const hasCost =
    usage.estimatedCostUsd !== null &&
    usage.estimatedCostUsd !== undefined &&
    Number.isFinite(usage.estimatedCostUsd);
  const costUsd = hasCost ? (usage.estimatedCostUsd as number) : null;

  const uniqueModels = useMemo(() => {
    if (!models || models.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of models) {
      const m = raw?.trim();
      if (!m || seen.has(m)) continue;
      seen.add(m);
      out.push(m);
    }
    return out;
  }, [models]);

  const promptTotal =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const cacheHitRate =
    usage.cacheHitRate !== undefined
      ? usage.cacheHitRate
      : promptTotal > 0
      ? usage.cacheReadTokens / promptTotal
      : 0;

  const segments = useMemo(() => {
    const items = [
      {
        key: "input",
        label: t("tokenCard.input"),
        value: usage.inputTokens,
        barClass: "bg-indigo-400",
        dotClass: "bg-indigo-400",
      },
      {
        key: "output",
        label: t("tokenCard.output"),
        value: usage.outputTokens,
        barClass: "bg-amber-400",
        dotClass: "bg-amber-400",
      },
      {
        key: "cacheRead",
        label: t("tokenCard.cacheRead"),
        value: usage.cacheReadTokens,
        barClass: "bg-emerald-400",
        dotClass: "bg-emerald-400",
      },
      {
        key: "cacheWrite",
        label: t("tokenCard.cacheWrite"),
        value: usage.cacheWriteTokens,
        barClass: "bg-cyan-400",
        dotClass: "bg-cyan-400",
      },
    ];
    if (reasoningTokens > 0) {
      items.push({
        key: "reasoning",
        label: t("tokenCard.reasoning"),
        value: reasoningTokens,
        barClass: "bg-purple-400",
        dotClass: "bg-purple-400",
      });
    }
    return items;
  }, [
    t,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    reasoningTokens,
  ]);

  const segmentSum = segments.reduce((acc, s) => acc + Math.max(0, s.value), 0);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open) return;
    if (openTimerRef.current !== null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, 80);
  }, [open]);

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, 140);
  }, []);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScrollOrResize = () => setOpen(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const card = cardRef.current;
    if (!trigger || !card) return;
    const rect = trigger.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const margin = 12;
    const gap = 8;

    let left = rect.right - cardRect.width;
    left = Math.max(margin, Math.min(left, window.innerWidth - cardRect.width - margin));

    let top = rect.bottom + gap;
    if (top + cardRect.height > window.innerHeight - margin) {
      const above = rect.top - cardRect.height - gap;
      if (above >= margin) {
        top = above;
      } else {
        top = Math.max(margin, window.innerHeight - cardRect.height - margin);
      }
    }
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [open]);

  if (usage.totalTokens <= 0 && !(costUsd !== null && costUsd > 0)) {
    return null;
  }

  const budgetRatio =
    maxBudgetUsd && maxBudgetUsd > 0 && costUsd !== null
      ? Math.min(1, Math.max(0, costUsd / maxBudgetUsd))
      : null;
  const budgetPct =
    maxBudgetUsd && maxBudgetUsd > 0 && costUsd !== null
      ? Math.round((costUsd / maxBudgetUsd) * 100)
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        onFocus={scheduleOpen}
        onBlur={scheduleClose}
        onClick={() => {
          clearTimers();
          setOpen((v) => !v);
        }}
        className={`hidden h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 font-mono text-micro tabular-nums transition sm:inline-flex ${
          open
            ? "border-zinc-700/80 bg-zinc-800/90 text-zinc-100"
            : "border-transparent text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-200"
        }`}
      >
        <Coins className="h-3 w-3 shrink-0 text-amber-300/80" />
        <span>{formatTokens(usage.totalTokens)}</span>
        {costUsd !== null && (
          <>
            <span className="text-zinc-500/60">·</span>
            <span className="text-amber-300">
              {formatUsd(costUsd)}
              {maxBudgetUsd ? ` / ${formatUsd(maxBudgetUsd)}` : ""}
            </span>
          </>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={cardRef}
            onMouseEnter={scheduleOpen}
            onMouseLeave={scheduleClose}
            style={{
              left: pos ? `${pos.left}px` : "-9999px",
              top: pos ? `${pos.top}px` : "-9999px",
              opacity: pos ? 1 : 0,
            }}
            className="popover-surface fixed z-[9990] w-72 rounded-2xl border border-zinc-700/80 bg-zinc-900/95 p-3.5 shadow-2xl transition-opacity duration-100"
          >
            {/* Header */}
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Coins className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span className="truncate text-xs font-semibold text-zinc-100">
                  {t("tokenCard.title")}
                </span>
              </div>
              {metaLabel && (
                <span className="shrink-0 rounded-md border border-zinc-700/70 bg-zinc-800/70 px-1.5 py-0.5 text-micro font-medium text-zinc-300">
                  {metaLabel}
                </span>
              )}
            </div>

            {/* Hero 2-col metric tiles */}
            <div className="mb-2.5 grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-800/60 px-2.5 py-2">
                <div className="text-micro text-zinc-400">
                  {t("tokenCard.totalTokens")}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-zinc-100">
                  {formatTokens(usage.totalTokens)}
                </div>
                <div className="font-mono text-micro tabular-nums text-zinc-500">
                  {usage.totalTokens.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-800/60 px-2.5 py-2">
                <div className="text-micro text-zinc-400">
                  {t("tokenCard.estimatedCost")}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-amber-300">
                  {costUsd !== null ? formatUsd(costUsd) : "—"}
                </div>
                {maxBudgetUsd && budgetRatio !== null && budgetPct !== null ? (
                  <div className="mt-1 space-y-0.5">
                    <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-700/70">
                      <div
                        className={`h-full rounded-full ${
                          budgetPct >= 100
                            ? "bg-rose-400"
                            : budgetPct >= 80
                            ? "bg-amber-400"
                            : "bg-emerald-400"
                        }`}
                        style={{ width: `${Math.round(budgetRatio * 100)}%` }}
                      />
                    </div>
                    <div className="font-mono text-micro tabular-nums text-zinc-400">
                      {t("tokenCard.budgetUsed", { pct: budgetPct })}
                    </div>
                  </div>
                ) : (
                  <div className="font-mono text-micro text-zinc-500">USD</div>
                )}
              </div>
            </div>

            {/* Segmented distribution bar */}
            {segmentSum > 0 && (
              <div className="mb-2.5 flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800/80">
                {segments.map((seg) =>
                  seg.value > 0 ? (
                    <div
                      key={seg.key}
                      className={`h-full ${seg.barClass}`}
                      style={{
                        width: `${Math.max(1.5, (seg.value / segmentSum) * 100)}%`,
                      }}
                    />
                  ) : null
                )}
              </div>
            )}

            {/* Breakdown rows */}
            <div className="space-y-1.5 text-caption">
              {segments.map((seg) => (
                <div
                  key={seg.key}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-zinc-400">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${seg.dotClass}`}
                    />
                    <span className="truncate">{seg.label}</span>
                  </span>
                  <span className="flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums">
                    <span className="text-zinc-200">
                      {formatTokens(seg.value)}
                    </span>
                    <span className="text-micro text-zinc-500">
                      {seg.value.toLocaleString()}
                    </span>
                  </span>
                </div>
              ))}
            </div>

            {/* Cache hit rate */}
            {promptTotal > 0 && (
              <div className="mt-2.5 flex items-center justify-between border-t border-zinc-800/80 pt-2 text-caption">
                <span className="text-zinc-400">
                  {t("tokenCard.cacheHitRate")}
                </span>
                <span className="font-mono font-medium tabular-nums text-emerald-300">
                  {(cacheHitRate * 100).toFixed(1)}%
                </span>
              </div>
            )}

            {/* Models strip */}
            {uniqueModels.length > 0 && (
              <div className="mt-2 border-t border-zinc-800/80 pt-2">
                <div className="mb-1 text-micro text-zinc-500">
                  {t("tokenCard.models")}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {uniqueModels.slice(0, 3).map((m) => (
                    <span
                      key={m}
                      title={m}
                      className="max-w-[140px] truncate rounded-md border border-zinc-700/70 bg-zinc-800/70 px-1.5 py-0.5 font-mono text-micro text-zinc-300"
                    >
                      {m}
                    </span>
                  ))}
                  {uniqueModels.length > 3 && (
                    <span className="rounded-md bg-zinc-800/70 px-1.5 py-0.5 font-mono text-micro text-zinc-400">
                      +{uniqueModels.length - 3}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Disclaimer footer */}
            <div className="mt-2.5 border-t border-zinc-800/80 pt-2 text-micro text-zinc-500">
              {t("tokenCard.pricingHint")}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
