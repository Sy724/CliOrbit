import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Coins,
  Cpu,
  FolderGit2,
  Gauge,
  MessageSquare,
  PanelLeftOpen,
  Sparkles,
} from "lucide-react";
import { formatTokens, formatUsd, SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import { Tooltip as UiTooltip } from "./Tooltip";
import { dragRegionAttr, titlebarDragProps } from "../windowDrag";
import type { TokenStatsReport } from "../types";

interface StatsDashboardProps {
  stats: TokenStatsReport | null;
  days: number | null;
  loading: boolean;
  effectiveTheme: "dark" | "light";
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onChangeDays: (days: number | null) => void;
}

export default function StatsDashboard({
  stats,
  days,
  loading,
  effectiveTheme,
  sidebarCollapsed,
  onExpandSidebar,
  onChangeDays,
}: StatsDashboardProps) {
  const { locale, t } = useI18n();
  const rangeOptions: { label: string; value: number | null }[] = [
    { label: t("stats.rangeToday"), value: 1 },
    { label: t("stats.range7d"), value: 7 },
    { label: t("stats.range30d"), value: 30 },
    { label: t("stats.range90d"), value: 90 },
    { label: t("stats.rangeAll"), value: null },
  ];
  const isLight = effectiveTheme === "light";
  const isTodayHourly = days === 1;
  const trendData = isTodayHourly
    ? (stats?.hourly ?? []).map((item) => ({
        label: item.hour,
        inputTokens: item.inputTokens,
        cacheReadTokens: item.cacheReadTokens,
        outputTokens: item.outputTokens,
      }))
    : (stats?.daily ?? []).map((item) => ({
        label: item.date,
        inputTokens: item.inputTokens,
        cacheReadTokens: item.cacheReadTokens,
        outputTokens: item.outputTokens,
      }));
  const maxTrendTotal = trendData.reduce(
    (acc, d) =>
      Math.max(acc, d.inputTokens + d.cacheReadTokens + d.outputTokens),
    0
  );
  const maxTickLen = formatTokens(maxTrendTotal).length;
  const yAxisWidth = Math.min(80, Math.max(54, Math.ceil(maxTickLen * 7.5) + 14));
  const gridStroke = isLight ? "#e4e4e7" : "#3b4252";
  const tickColor = isLight ? "#71717a" : "#a8b3c7";
  const tooltipStyle = isLight
    ? {
        backgroundColor: "#ffffff",
        borderColor: "#d4d4d8",
        color: "#18181b",
        borderRadius: "10px",
        fontSize: "12px",
        boxShadow: "0 8px 24px rgba(0,0,0,0.08)",
      }
    : {
        backgroundColor: "#2e3340",
        borderColor: "#4f586d",
        color: "#f8fafc",
        borderRadius: "10px",
        fontSize: "12px",
      };

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
      {/* Header */}
      <header
        {...titlebarDragProps}
        className={`flex h-12 shrink-0 items-center justify-between border-b border-zinc-800/80 pr-6 ${
          sidebarCollapsed ? "pl-[max(var(--inset-traffic),24px)]" : "pl-6"
        }`}
      >
        <div {...dragRegionAttr} className="flex items-center gap-2.5">
          {sidebarCollapsed && (
            <UiTooltip content={t("layout.expandSidebar")} shortcut="⌘B">
              <button
                type="button"
                onClick={onExpandSidebar}
                className="btn-icon"
              >
                <PanelLeftOpen className="h-3.5 w-3.5" />
              </button>
            </UiTooltip>
          )}
          <h1
            {...dragRegionAttr}
            className="text-sm font-semibold text-zinc-100"
          >
            {t("stats.title")}
          </h1>
          <span className="text-caption text-zinc-500">
            {t("stats.subtitle")}
          </span>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5">
          {rangeOptions.map((opt) => (
            <button
              key={opt.label}
              onClick={() => onChangeDays(opt.value)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                days === opt.value
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-5">
        {loading && !stats ? (
          <div className="flex h-60 items-center justify-center text-xs text-zinc-500">
            {t("stats.loading")}
          </div>
        ) : !stats ? (
          <div className="flex h-60 items-center justify-center text-xs text-zinc-500">
            {t("stats.noData")}
          </div>
        ) : (
          <div className="mx-auto max-w-6xl space-y-5">
            {/* KPI Row */}
            <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
              <KpiCard
                icon={<Sparkles className="h-4 w-4 text-indigo-400" />}
                label={t("stats.cardTotalTokens")}
                value={formatTokens(stats.totalTokens)}
                sub={`${t("stats.colInput")} ${formatTokens(stats.totalUsage.inputTokens)} · ${t("stats.colOutput")} ${formatTokens(stats.totalUsage.outputTokens)}`}
              />
              <KpiCard
                icon={<Coins className="h-4 w-4 text-amber-400" />}
                label={t("stats.cardEstimatedCost")}
                value={formatUsd(stats.estimatedCostUsd)}
                sub={t("stats.cardCostSub")}
              />
              <KpiCard
                icon={<Gauge className="h-4 w-4 text-emerald-400" />}
                label={t("stats.cardCacheHit")}
                value={`${stats.cacheHitRate.toFixed(1)}%`}
                sub={`${t("stats.colCacheRead")} ${formatTokens(stats.totalUsage.cacheReadTokens)}`}
              />
              <KpiCard
                icon={<MessageSquare className="h-4 w-4 text-sky-400" />}
                label={locale === "en" ? "Active Sessions" : "活跃会话 / 消息数"}
                value={String(stats.totalSessions)}
                sub={
                  locale === "en"
                    ? `${stats.totalMessages} messages`
                    : `涉及 ${stats.totalMessages} 条消息`
                }
              />
            </div>

            {/* Daily Trend Chart + CLI Breakdown */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4 lg:col-span-2">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <h2 className="text-xs font-semibold text-zinc-200">
                      {isTodayHourly
                        ? t("stats.hourlyTrend")
                        : t("stats.dailyTrend")}
                    </h2>
                    {isTodayHourly && (
                      <span className="rounded-md border border-indigo-500/25 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400">
                        {t("stats.hourlyBadge")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-micro text-zinc-400">
                    <span className="flex items-center gap-1">
                      <span className="h-2 w-2 rounded-xs bg-indigo-400" />
                      {t("stats.colInput")}
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="h-2 w-2 rounded-xs bg-sky-400/70" />
                      {t("stats.colCacheRead")}
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="h-2 w-2 rounded-xs bg-emerald-400" />
                      {t("stats.colOutput")}
                    </span>
                  </div>
                </div>

                {trendData.length === 0 ? (
                  <div className="flex h-56 items-center justify-center text-xs text-zinc-600">
                    {t("stats.noData")}
                  </div>
                ) : (
                  <div className="h-56 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={trendData}
                        margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                      >
                        <CartesianGrid
                          strokeDasharray="3 3"
                          stroke={gridStroke}
                          vertical={false}
                        />
                        <XAxis
                          dataKey="label"
                          tick={{ fill: tickColor, fontSize: 11 }}
                          tickFormatter={(v: string) =>
                            isTodayHourly ? v : v.slice(5)
                          }
                          minTickGap={isTodayHourly ? 18 : 12}
                          axisLine={{ stroke: gridStroke }}
                          tickLine={false}
                        />
                        <YAxis
                          width={yAxisWidth}
                          tick={{ fill: tickColor, fontSize: 11 }}
                          tickFormatter={(v: number) => formatTokens(v)}
                          axisLine={false}
                          tickLine={false}
                        />
                        <Tooltip
                          cursor={{
                            fill: isLight
                              ? "rgba(0,0,0,0.04)"
                              : "rgba(255,255,255,0.04)",
                          }}
                          contentStyle={tooltipStyle}
                          itemStyle={{ color: isLight ? "#27272a" : "#e4e4e7" }}
                          labelStyle={{
                            color: isLight ? "#52525b" : "#a1a1aa",
                            marginBottom: 4,
                          }}
                          labelFormatter={(label) => {
                            const text = String(label ?? "");
                            if (isTodayHourly && /^\d{2}:00$/.test(text)) {
                              return `${text} – ${text.slice(0, 2)}:59`;
                            }
                            return text;
                          }}
                          formatter={(value, name) => [
                            formatTokens(Number(value ?? 0)),
                            name === "inputTokens"
                              ? t("stats.tooltipInput")
                              : name === "cacheReadTokens"
                              ? t("stats.tooltipCacheRead")
                              : t("stats.tooltipOutput"),
                          ]}
                        />
                        <Bar
                          dataKey="inputTokens"
                          stackId="a"
                          fill="#818cf8"
                          maxBarSize={isTodayHourly ? 22 : 42}
                          radius={[0, 0, 0, 0]}
                        />
                        <Bar
                          dataKey="cacheReadTokens"
                          stackId="a"
                          fill="#38bdf8"
                          fillOpacity={0.65}
                          maxBarSize={isTodayHourly ? 22 : 42}
                        />
                        <Bar
                          dataKey="outputTokens"
                          stackId="a"
                          fill="#34d399"
                          maxBarSize={isTodayHourly ? 22 : 42}
                          radius={[4, 4, 0, 0]}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

              {/* By CLI Source */}
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
                <h2 className="mb-3 text-xs font-semibold text-zinc-200">
                  {t("stats.byCli")}
                </h2>
                <div className="space-y-3.5">
                  {stats.bySource.length === 0 ? (
                    <p className="text-xs text-zinc-600">{t("stats.noData")}</p>
                  ) : (
                    stats.bySource.map((item) => {
                      const pct =
                        stats.totalTokens > 0
                          ? (item.totalTokens / stats.totalTokens) * 100
                          : 0;
                      const meta = SOURCE_META[item.source];
                      return (
                        <div key={item.source}>
                          <div className="mb-1 flex items-center justify-between text-xs">
                            <span className="flex items-center gap-2 font-medium text-zinc-200">
                              <span
                                className={`h-2 w-2 rounded-full ${meta.dotClass}`}
                              />
                              {item.displayName}
                            </span>
                            <span className="font-mono text-zinc-300">
                              {formatTokens(item.totalTokens)}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.max(pct, 2)}%`,
                                backgroundColor: meta.color,
                              }}
                            />
                          </div>
                          <div className="mt-1 flex items-center justify-between text-micro text-zinc-500">
                            <span>
                              {t("stats.sessionsCount", {
                                count: item.sessionCount,
                              })}{" "}
                              · {pct.toFixed(1)}%
                            </span>
                            <span className="font-mono">
                              {formatUsd(item.estimatedCostUsd)}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {/* Model & Workspace Tables */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
                <div className="mb-3 flex items-center gap-2">
                  <Cpu className="h-3.5 w-3.5 text-zinc-400" />
                  <h2 className="text-xs font-semibold text-zinc-200">
                    {t("stats.byModel")}
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 text-caption text-zinc-500">
                        <th className="pb-2 font-medium">{t("stats.colModel")}</th>
                        <th className="pb-2 text-right font-medium">
                          {t("stats.colSessions")}
                        </th>
                        <th className="pb-2 text-right font-medium">Tokens</th>
                        <th className="pb-2 text-right font-medium">
                          {t("stats.colCost")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/50">
                      {stats.byModel.map((m) => (
                        <tr key={m.model} className="hover:bg-zinc-800/30">
                          <td className="max-w-[200px] truncate py-2 font-mono text-caption text-zinc-200">
                            {m.model}
                          </td>
                          <td className="py-2 text-right text-zinc-400">
                            {m.sessionCount}
                          </td>
                          <td className="py-2 text-right font-mono text-zinc-300">
                            {formatTokens(m.totalTokens)}
                          </td>
                          <td className="py-2 text-right font-mono text-amber-300/90">
                            {formatUsd(m.estimatedCostUsd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
                <div className="mb-3 flex items-center gap-2">
                  <FolderGit2 className="h-3.5 w-3.5 text-zinc-400" />
                  <h2 className="text-xs font-semibold text-zinc-200">
                    {t("stats.byWorkspace")}
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 text-caption text-zinc-500">
                        <th className="pb-2 font-medium">
                          {locale === "en" ? "Project" : "项目"}
                        </th>
                        <th className="pb-2 text-right font-medium">
                          {t("stats.colSessions")}
                        </th>
                        <th className="pb-2 text-right font-medium">Tokens</th>
                        <th className="pb-2 text-right font-medium">
                          {t("stats.colCost")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/50">
                      {stats.byWorkspace.map((w) => (
                        <tr
                          key={w.workspacePath}
                          title={w.workspacePath}
                          className="hover:bg-zinc-800/30"
                        >
                          <td className="max-w-[200px] truncate py-2 text-zinc-200">
                            {w.displayName}
                          </td>
                          <td className="py-2 text-right text-zinc-400">
                            {w.sessionCount}
                          </td>
                          <td className="py-2 text-right font-mono text-zinc-300">
                            {formatTokens(w.totalTokens)}
                          </td>
                          <td className="py-2 text-right font-mono text-amber-300/90">
                            {formatUsd(w.estimatedCostUsd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}

function KpiCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/55 p-4">
      <div className="flex items-center justify-between text-xs text-zinc-400">
        <span>{label}</span>
        {icon}
      </div>
      <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-zinc-50">
        {value}
      </div>
      <div className="mt-1 truncate text-caption text-zinc-500">{sub}</div>
    </div>
  );
}
