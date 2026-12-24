import type { TerminalApp } from "../types";

const ua =
  typeof navigator !== "undefined"
    ? navigator.platform || navigator.userAgent || ""
    : "";

export const isMac = /Mac|iPhone|iPad|iPod/i.test(ua);
export const isWindows = /Win/i.test(ua);

export function formatShortcut(shortcut: string): string {
  if (isMac) return shortcut;
  return shortcut
    .replace(/⌘/g, "Ctrl+")
    .replace(/⇧/g, "Shift+")
    .replace(/⌥/g, "Alt+")
    .replace(/↩/g, "Enter")
    .replace(/\+\+/g, "+")
    .replace(/\+$/, "");
}

export const MAC_TERMINAL_APPS: { value: TerminalApp; label: string }[] = [
  { value: "Terminal", label: "macOS Terminal" },
  { value: "iTerm", label: "iTerm2" },
  { value: "Ghostty", label: "Ghostty" },
  { value: "Warp", label: "Warp" },
  { value: "WezTerm", label: "WezTerm" },
];

export const WINDOWS_TERMINAL_APPS: { value: TerminalApp; label: string }[] = [
  { value: "WindowsTerminal", label: "Windows Terminal" },
  { value: "PowerShell7", label: "PowerShell 7 (pwsh)" },
  { value: "PowerShell", label: "Windows PowerShell" },
  { value: "Cmd", label: "Command Prompt (cmd)" },
  { value: "WezTerm", label: "WezTerm" },
  { value: "GitBash", label: "Git Bash" },
];

export function getTerminalAppOptions(): { value: TerminalApp; label: string }[] {
  return isWindows ? WINDOWS_TERMINAL_APPS : MAC_TERMINAL_APPS;
}

export function getDefaultTerminalApp(): TerminalApp {
  return isWindows ? "WindowsTerminal" : "Terminal";
}

export function coerceTerminalApp(value: unknown): TerminalApp {
  const valid = getTerminalAppOptions().map((o) => o.value);
  if (typeof value === "string" && valid.includes(value as TerminalApp)) {
    return value as TerminalApp;
  }
  return getDefaultTerminalApp();
}

export function getUpdateScriptCommand(): string {
  if (isWindows) {
    return "irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1 | iex";
  }
  return "curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh";
}
