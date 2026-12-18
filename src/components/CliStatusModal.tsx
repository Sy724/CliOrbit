import {
  CheckCircle2,
  FolderOpen,
  Radio,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import { api, formatTimestamp, SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import type { DetectedCli } from "../types";

interface CliStatusModalProps {
  clis: DetectedCli[];
  scannedAt: number | null;
  scanning: boolean;
  onRescan: () => void;
  onClose: () => void;
}

export function CliStatusModal({
  clis,
  scannedAt,
  scanning,
  onRescan,
  onClose,
}: CliStatusModalProps) {
  const { locale, t } = useI18n();
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[82vh] w-full max-w-2xl flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-100">
                {t("cliModal.title")}
              </h2>
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                <Radio className="h-2.5 w-2.5 animate-pulse" />
                {locale === "en" ? "Auto-monitoring" : "自动监测中"}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              {t("cliModal.autoMonitorHint")}
              {scannedAt
                ? ` · ${t("cliModal.lastScan", {
                    time: formatTimestamp(scannedAt, locale),
                  })}`
                : ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              onClick={onRescan}
              disabled={scanning}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${scanning ? "animate-spin" : ""}`}
              />
              <span>
                {scanning ? t("cliModal.rescanning") : t("cliModal.rescan")}
              </span>
            </button>
            <button
              onClick={onClose}
              className="shrink-0 rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto pr-1">
          {clis.map((cli) => {
            const badgeClass = cli.source
              ? SOURCE_META[cli.source].badgeClass
              : "bg-violet-500/15 text-violet-300 border-violet-500/30";
            const shortLabel = cli.source
              ? SOURCE_META[cli.source].short
              : cli.binaryName.toUpperCase();

            return (
              <div
                key={cli.id}
                className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badgeClass}`}
                    >
                      {shortLabel}
                    </span>
                    <span className="text-xs font-semibold text-zinc-100">
                      {cli.displayName}
                    </span>
                    <span className="text-[10.5px] text-zinc-500">
                      {cli.vendor}
                    </span>
                    {cli.version && (
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
                        {cli.version}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs">
                    {cli.sessionSupported ? (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                        {locale === "en" ? "Session Sync" : "会话追踪"}
                      </span>
                    ) : (
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                        {locale === "en" ? "Env Only" : "仅环境探测"}
                      </span>
                    )}
                    {cli.installed ? (
                      <span className="inline-flex items-center gap-1 text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        {t("cliModal.installed")}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-zinc-500">
                        <XCircle className="h-3.5 w-3.5 text-zinc-500" />
                        {t("cliModal.notInstalled")}
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-2.5 space-y-1 text-[11px] text-zinc-400">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">
                      {locale === "en" ? "Binary" : "可执行文件"}
                    </span>
                    <span className="truncate font-mono text-zinc-300">
                      {cli.binaryPath ?? "—"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">
                      {locale === "en" ? "Data Dir" : "数据目录"}
                    </span>
                    <button
                      onClick={() =>
                        cli.dataDirExists && api.revealInFinder(cli.dataDir)
                      }
                      disabled={!cli.dataDirExists}
                      className="inline-flex items-center gap-1 truncate font-mono text-zinc-300 hover:text-indigo-300 disabled:opacity-50"
                    >
                      <span className="truncate">{cli.dataDir}</span>
                      {cli.dataDirExists && (
                        <FolderOpen className="h-3 w-3 shrink-0" />
                      )}
                    </button>
                  </div>
                  {cli.sessionSupported && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-500">
                        {locale === "en" ? "Indexed Sessions" : "已索引会话"}
                      </span>
                      <span className="font-mono text-zinc-200">
                        {cli.sessionCount}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
