import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  BarChart3,
  ExternalLink,
  MessageSquarePlus,
  Power,
  Sparkles,
} from "lucide-react";
import { api, formatTokens, formatUsd, SOURCE_META } from "../api";
import { applyAppearance, loadSettings } from "../settings";
import { isWindows } from "../utils/platform";
import type { TokenStatsReport } from "../types";

interface TrayDataPayload {
  runningCount: number;
  todayTokens: number;
  todayCostUsd: number;
  locale: "zh" | "en";
}

export function TrayPopover() {
  const [settings, setSettings] = useState(() => loadSettings());
  const [runningCount, setRunningCount] = useState(0);
  const [todayStats, setTodayStats] = useState<TokenStatsReport | null>(null);
  const [weekStats, setWeekStats] = useState<TokenStatsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const cardRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);

  const isEn = settings.locale === "en";

  const refresh = useCallback(async () => {
    const latestSettings = loadSettings();
    setSettings(latestSettings);
    applyAppearance(latestSettings);
    try {
      const [running, today, week] = await Promise.all([
        api.trayGetRunningCount(),
        api.getTokenStats(1),
        api.getTokenStats(7),
      ]);
      setRunningCount(running);
      setTodayStats(today);
      setWeekStats(week);
    } catch {
      // ignore transient errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    applyAppearance(settings);
    void refresh();

    const unlistenUpdate = listen<TrayDataPayload>(
      "tray-data-updated",
      (ev) => {
        setRunningCount(ev.payload.runningCount);
        if (!document.hidden) {
          void refresh();
        }
      }
    );

    const onVisibility = () => {
      if (!document.hidden) {
        void refresh();
      }
    };
    const onFocus = () => {
      void refresh();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === "cli-orbit-settings-v1") {
        const next = loadSettings();
        setSettings(next);
        applyAppearance(next);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void api.trayHidePopover();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("storage", onStorage);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      void unlistenUpdate.then((fn) => fn());
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [refresh]);

  // Keep native popover window height perfectly fitted to the rendered card so nothing clips
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;

    const syncHeight = () => {
      const nextHeight = Math.ceil(el.getBoundingClientRect().height);
      if (nextHeight > 0 && Math.abs(nextHeight - lastHeightRef.current) >= 1) {
        lastHeightRef.current = nextHeight;
        void api.trayResizePopover(nextHeight);
      }
    };

    syncHeight();
    const ro = new ResizeObserver(syncHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, todayStats, weekStats, settings.locale]);

  const handleAction = (
    action: "show" | "new-chat" | "analytics-today" | "quit"
  ) => {
    void api.trayAction(action);
  };

  const todayTokens = todayStats?.totalTokens ?? 0;
  const todayCost = todayStats?.estimatedCostUsd ?? 0;
  const todaySessions = todayStats?.totalSessions ?? 0;
  const weekTokens = weekStats?.totalTokens ?? 0;
  const weekCost = weekStats?.estimatedCostUsd ?? 0;
  const activeSources =
    todayStats?.bySource.filter((s) => s.totalTokens > 0).slice(0, 3) ?? [];

  return (
    <div ref={cardRef} className={isWindows ? "p-1.5" : ""}>
      <div className="tray-popover-card w-full overflow-hidden rounded-[16px] p-3 text-zinc-100 select-none">
      {/* Header */}
      <div className="tray-popover-divider flex items-center justify-between gap-2 border-b pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-400">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold leading-tight text-zinc-100">
              CliOrbit
            </div>
            <div className="mt-0.5 truncate text-[11px] leading-tight text-zinc-400">
              {isEn ? "Local AI CLI Hub" : "本地 AI CLI 统一中枢"}
            </div>
          </div>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
            runningCount > 0
              ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-400"
              : "tray-popover-chip text-zinc-300"
          }`}
        >
          <Activity
            className={`h-2.5 w-2.5 ${runningCount > 0 ? "animate-pulse" : ""}`}
          />
          {runningCount > 0
            ? isEn
              ? `${runningCount} running`
              : `${runningCount} 运行中`
            : isEn
            ? "Idle"
            : "空闲"}
        </span>
      </div>

      {/* Token Stats Summary */}
      <button
        type="button"
        onClick={() => handleAction("analytics-today")}
        className="tray-popover-surface mt-2.5 block w-full rounded-xl p-2.5 text-left transition"
      >
        <div className="flex items-center justify-between text-[11.5px] leading-none text-zinc-400">
          <span className="inline-flex items-center gap-1 font-medium">
            <BarChart3 className="h-3 w-3 text-indigo-400" />
            {isEn ? "Today's Usage" : "今日消耗"}
          </span>
          <span className="text-zinc-400 tabular-nums">
            {isEn ? `${todaySessions} sessions` : `${todaySessions} 会话`}
          </span>
        </div>

        <div className="mt-2 flex items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-1">
            <span className="font-mono text-[20px] font-semibold leading-none tracking-tight text-zinc-100 tabular-nums">
              {loading ? "—" : formatTokens(todayTokens)}
            </span>
            <span className="text-[11.5px] leading-none text-zinc-400">tok</span>
          </div>
          <span className="font-mono text-[13px] font-semibold leading-none text-emerald-400 tabular-nums">
            {loading ? "—" : formatUsd(todayCost)}
          </span>
        </div>

        <div className="tray-popover-divider mt-2 flex items-center justify-between border-t pt-2 text-[11.5px] leading-none text-zinc-400">
          <span>{isEn ? "Last 7 days" : "近 7 天"}</span>
          <span className="font-mono text-zinc-300 tabular-nums">
            {loading
              ? "—"
              : `${formatTokens(weekTokens)} tok · ${formatUsd(weekCost)}`}
          </span>
        </div>

        {activeSources.length > 0 && (
          <div
            className="mt-2 grid gap-1.5"
            style={{
              gridTemplateColumns: `repeat(${activeSources.length}, minmax(0, 1fr))`,
            }}
          >
            {activeSources.map((s) => {
              const meta = SOURCE_META[s.source];
              return (
                <div
                  key={s.source}
                  className="tray-popover-chip flex min-w-0 flex-col rounded-lg px-2 py-1.5"
                >
                  <div className="flex items-center gap-1 text-[10.5px] font-medium leading-none text-zinc-400">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dotClass}`}
                    />
                    <span className="truncate">{meta.short}</span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[11.5px] font-medium leading-none text-zinc-100 tabular-nums">
                    {formatTokens(s.totalTokens)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </button>

      {/* Actions */}
      <div className="mt-2.5 flex flex-col gap-1">
        <button
          type="button"
          onClick={() => handleAction("new-chat")}
          className="flex h-8 w-full items-center gap-2 rounded-lg bg-indigo-500 px-2.5 text-[12.5px] font-medium leading-none text-white shadow-xs transition hover:bg-indigo-400"
        >
          <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1 text-left">
            {isEn ? "New CLI Chat" : "新建对话"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => handleAction("show")}
          className="tray-popover-item flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[12.5px] font-medium leading-none text-zinc-200 transition"
        >
          <ExternalLink className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <span className="flex-1 text-left">
            {isEn ? "Open CliOrbit" : "打开主面板"}
          </span>
        </button>

        <div className="tray-popover-divider my-0.5 border-t" />

        <button
          type="button"
          onClick={() => handleAction("quit")}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[12.5px] leading-none text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-400"
        >
          <Power className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1 text-left">
            {isEn ? "Quit CliOrbit" : "退出 CliOrbit"}
          </span>
        </button>
      </div>
      </div>
    </div>
  );
}
