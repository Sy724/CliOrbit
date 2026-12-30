import { Loader2, Shield, ShieldCheck, X } from "lucide-react";
import { SOURCE_META } from "../api";
import { useI18n } from "../i18n";
import type { WorkspaceTrustStatus } from "../types";

interface WorkspaceTrustModalProps {
  items: WorkspaceTrustStatus[];
  workspacePath: string;
  mode: "chat" | "workflow";
  useWorktree?: boolean;
  busy?: boolean;
  onTrustAndContinue: () => void;
  onContinueWithoutTrust: () => void;
  onCancel: () => void;
}

export function WorkspaceTrustModal({
  items,
  workspacePath,
  mode,
  useWorktree = false,
  busy = false,
  onTrustAndContinue,
  onContinueWithoutTrust,
  onCancel,
}: WorkspaceTrustModalProps) {
  const { t } = useI18n();
  const hasLocalSettings = items.some((i) => i.hasLocalSettings);
  const configPaths = Array.from(
    new Set(items.map((i) => i.configPath).filter((p): p is string => Boolean(p)))
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
              <Shield className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                {t("trust.modalTitle")}
              </h2>
              <p className="mt-0.5 break-all font-mono text-micro text-zinc-400">
                {workspacePath}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="text-xs leading-relaxed text-zinc-300">
          {t("trust.modalDesc")}
        </p>

        <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-caption">
          <div className="flex flex-wrap items-center gap-1.5">
            {items.map((item) => (
              <span
                key={item.source}
                className={`inline-flex items-center rounded border px-1.5 py-0.5 text-micro font-semibold ${SOURCE_META[item.source].badgeClass}`}
              >
                {SOURCE_META[item.source].label}
              </span>
            ))}
          </div>
          {configPaths.length > 0 && (
            <div className="space-y-1 text-zinc-400">
              <div className="text-micro text-zinc-500">
                {t("trust.configFileLabel")}
              </div>
              {configPaths.map((cp) => (
                <p key={cp} className="break-all font-mono text-micro text-zinc-300">
                  {cp}
                </p>
              ))}
            </div>
          )}
          {hasLocalSettings && (
            <p className="rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-micro leading-relaxed text-amber-200/90">
              {t("trust.modalLocalSettingsHint")}
            </p>
          )}
          {useWorktree && (
            <p className="rounded-lg bg-indigo-500/10 px-2.5 py-1.5 text-micro leading-relaxed text-indigo-200/90">
              {t("trust.modalWorktreeHint")}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onContinueWithoutTrust}
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            {t("trust.continueWithoutTrust")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onTrustAndContinue}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5" />
            )}
            {mode === "workflow"
              ? t("trust.confirmAndLaunch")
              : t("trust.confirmAndContinue")}
          </button>
        </div>
      </div>
    </div>
  );
}
