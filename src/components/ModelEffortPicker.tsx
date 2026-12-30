import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { clampEffortToModel, filterEffortOptions, resolveEffectiveModelId } from "../api";
import { useI18n } from "../i18n";
import type { CliModelOption, ReasoningEffort } from "../types";

interface ModelEffortPickerProps {
  models: CliModelOption[];
  model: string;
  reasoningEffort: ReasoningEffort;
  disabled?: boolean;
  placement?: "top" | "bottom";
  align?: "left" | "right";
  variant?: "compact" | "modal";
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
}

export function ModelEffortPicker({
  models,
  model,
  reasoningEffort,
  disabled = false,
  placement = "top",
  align,
  variant = "compact",
  onChangeModel,
  onChangeEffort,
}: ModelEffortPickerProps) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"slider" | "models">("slider");
  const rootRef = useRef<HTMLDivElement>(null);

  const effectiveAlign = align ?? (variant === "compact" ? "right" : "left");

  const effectiveModelId = useMemo(
    () => resolveEffectiveModelId(models, model),
    [models, model]
  );

  const availableEfforts = useMemo(
    () => filterEffortOptions(models, effectiveModelId, locale),
    [models, effectiveModelId, locale]
  );

  const activeEffort = useMemo(
    () =>
      availableEfforts.find((o) => o.value === reasoningEffort) ??
      availableEfforts[0] ?? {
        value: "default" as ReasoningEffort,
        label: t("composer.effortTooltip"),
        shortLabel: locale === "en" ? "Default" : "默认",
      },
    [availableEfforts, reasoningEffort, t, locale]
  );

  const activeIdx = Math.max(
    0,
    availableEfforts.findIndex((o) => o.value === activeEffort.value)
  );

  const allOptions = useMemo(() => {
    const items: { id: string; label: string; sub?: string }[] = [];
    if (effectiveModelId && !models.some((m) => m.id === effectiveModelId)) {
      items.push({ id: effectiveModelId, label: effectiveModelId });
    }
    for (const m of models) {
      items.push({
        id: m.id,
        label: m.label,
        sub: m.id !== m.label ? m.id : undefined,
      });
    }
    return items;
  }, [models, effectiveModelId]);

  const selectedLabel = useMemo(() => {
    if (!effectiveModelId) return "…";
    return (
      models.find((m) => m.id === effectiveModelId)?.label ?? effectiveModelId
    );
  }, [models, effectiveModelId]);

  const ratio =
    availableEfforts.length > 1
      ? activeIdx / (availableEfforts.length - 1)
      : 0;

  useEffect(() => {
    if (!open) {
      setView("slider");
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (view === "models") {
          setView("slider");
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, view]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  const handleToggle = () => {
    setView("slider");
    setOpen((v) => !v);
  };

  const handleSelectModel = (nextModelId: string) => {
    onChangeModel(nextModelId);
    const clamped = clampEffortToModel(models, nextModelId, reasoningEffort, locale);
    if (clamped !== reasoningEffort) {
      onChangeEffort(clamped);
    }
    setView("slider");
  };

  const fullTitle = `${selectedLabel} · ${activeEffort.label}`;

  return (
    <div
      ref={rootRef}
      className={`relative ${variant === "modal" ? "w-full min-w-0" : "min-w-0"}`}
    >
      <button
        type="button"
        disabled={disabled}
        title={fullTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={handleToggle}
        className={
          variant === "modal"
            ? "flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-100 transition hover:border-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
            : "model-picker-trigger-pill inline-flex h-7 max-w-[220px] min-w-0 items-center gap-1.5 rounded-full px-3 text-xs transition disabled:cursor-not-allowed disabled:opacity-50"
        }
      >
        <span className="min-w-0 truncate font-medium">{selectedLabel}</span>
        <span className="flex shrink-0 items-center gap-1">
          <span className="model-picker-trigger-effort shrink-0">
            {activeEffort.shortLabel}
          </span>
          {variant === "modal" && (
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 ${
                open ? "rotate-180" : ""
              }`}
            />
          )}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t("composer.modelEffortTooltip")}
          className={`model-picker-popover absolute z-40 w-[272px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl border ${
            placement === "top" ? "bottom-full mb-2.5" : "top-full mt-1.5"
          } ${effectiveAlign === "right" ? "right-0" : "left-0"}`}
        >
          {view === "slider" ? (
            <div className="px-4 pt-3.5 pb-4">
              {/* Centered active reasoning effort */}
              <div className="effort-title-accent text-center text-base font-semibold leading-tight">
                {activeEffort.shortLabel}
              </div>

              {/* Clickable Model Name > to switch to model list */}
              <div className="mt-1 flex justify-center">
                <button
                  type="button"
                  title={selectedLabel}
                  onClick={() => setView("models")}
                  className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-md px-2 py-0.5 text-xs text-zinc-400 transition hover:bg-zinc-800/70 hover:text-zinc-200"
                >
                  <span className="min-w-0 truncate">{selectedLabel}</span>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-80" />
                </button>
              </div>

              {/* Thick pill-shaped stepped slider */}
              {availableEfforts.length > 1 ? (
                <div className="effort-pill-track relative mt-3.5 h-7 w-full select-none rounded-full">
                  <div
                    className="effort-pill-fill pointer-events-none absolute top-0 bottom-0 left-0 rounded-full transition-[width] duration-150"
                    style={{
                      width: `calc(28px + (100% - 28px) * ${ratio})`,
                    }}
                  />
                  {availableEfforts.map((opt, idx) => {
                    if (idx === activeIdx) return null;
                    const stopRatio = idx / (availableEfforts.length - 1);
                    const insideFill = idx < activeIdx;
                    return (
                      <span
                        key={opt.value}
                        className={`pointer-events-none absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors ${
                          insideFill ? "bg-white/45" : "bg-zinc-500/45"
                        }`}
                        style={{
                          left: `calc(14px + (100% - 28px) * ${stopRatio})`,
                        }}
                      />
                    );
                  })}
                  <div
                    className="effort-pill-thumb pointer-events-none absolute top-0 h-7 w-7 rounded-full transition-[left] duration-150"
                    style={{
                      left: `calc((100% - 28px) * ${ratio})`,
                    }}
                  />
                  <input
                    type="range"
                    min={0}
                    max={availableEfforts.length - 1}
                    step={1}
                    value={activeIdx}
                    aria-label={t("composer.effortSectionTitle")}
                    onChange={(e) => {
                      const nextIdx = Number(e.target.value);
                      const target = availableEfforts[nextIdx];
                      if (target) onChangeEffort(target.value);
                    }}
                    className="effort-pill-input absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
                  />
                </div>
              ) : (
                <div className="mt-3 text-center text-micro text-zinc-500">
                  {t("composer.effortFixedHint")}
                </div>
              )}
            </div>
          ) : (
            <div>
              <div className="flex items-center border-b border-zinc-800/80 px-2 py-2">
                <button
                  type="button"
                  onClick={() => setView("slider")}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800/70 hover:text-zinc-100"
                >
                  <ChevronLeft className="h-3.5 w-3.5 shrink-0" />
                  <span>{t("composer.modelListTitle")}</span>
                </button>
              </div>
              <div className="max-h-[240px] space-y-0.5 overflow-y-auto p-1.5">
                {allOptions.map((item) => {
                  const isSelected = item.id === effectiveModelId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={
                        item.sub ? `${item.label}\n${item.sub}` : item.label
                      }
                      onClick={() => handleSelectModel(item.id)}
                      className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                        isSelected
                          ? "bg-indigo-500/18 text-zinc-100"
                          : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium leading-snug">
                          {item.label}
                        </div>
                        {item.sub && (
                          <div className="truncate font-mono text-micro leading-snug text-zinc-500">
                            {item.sub}
                          </div>
                        )}
                      </div>
                      {isSelected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
