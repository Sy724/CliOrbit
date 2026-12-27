import type React from "react";
import { ChevronDown } from "lucide-react";

interface SelectFieldProps
  extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "className"> {
  compact?: boolean;
  className?: string;
}

/**
 * Custom-styled native <select> with `appearance-none` so macOS WKWebView
 * respects exact height & padding and aligns pixel-perfectly with <input>.
 */
export function SelectField({
  compact = false,
  className = "",
  children,
  ...props
}: SelectFieldProps) {
  return (
    <div className={`relative ${compact ? "inline-flex items-center max-w-full min-w-0" : "w-full min-w-0"} ${className}`}>
      <select
        {...props}
        className={
          compact
            ? "composer-select h-6 min-w-0 max-w-full cursor-pointer appearance-none truncate bg-transparent pl-1 pr-5 text-caption leading-[1.35] text-zinc-300 outline-none disabled:cursor-not-allowed disabled:opacity-50"
            : "h-9 w-full min-w-0 max-w-full cursor-pointer appearance-none truncate rounded-lg border border-zinc-800 bg-zinc-950 pl-3 pr-8 text-xs text-zinc-100 outline-none transition focus:border-indigo-500/60 disabled:cursor-not-allowed disabled:opacity-50"
        }
      >
        {children}
      </select>
      <ChevronDown
        className={
          compact
            ? "pointer-events-none absolute right-0.5 h-3 w-3 text-zinc-500"
            : "pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500"
        }
      />
    </div>
  );
}
