import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {
  ChevronDown,
  ChevronUp,
  Eraser,
  Plus,
  RotateCcw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { pathBasename } from "../utils/path";
import { Tooltip } from "./Tooltip";
import type { TerminalExitEvent, TerminalOutputEvent } from "../types";

interface TerminalTab {
  id: string;
  sessionKey: string;
  label: string;
  dynamicTitle: string | null;
  customTitle: string | null;
  shell: string;
  cwd: string;
  status: "starting" | "running" | "exited";
  exitCode: number | null;
}

export interface SessionTerminalTabSummary {
  id: string;
  label: string;
  cwd: string;
  status: "starting" | "running" | "exited";
}

export interface SessionTerminalStats {
  total: number;
  running: number;
  tabs: SessionTerminalTabSummary[];
}

interface TerminalPanelProps {
  sessionKey: string;
  open: boolean;
  height?: number;
  workspacePath: string | null;
  effectiveTheme: "dark" | "light";
  deletedSessionId: string | null;
  migratedSession: { from: string; to: string } | null;
  embedded?: boolean;
  activeTerminalId?: string | null;
  closeTerminalRequest?: { id: string; seq: number } | null;
  renameTerminalRequest?: { id: string; title: string; seq: number } | null;
  onChangeHeight?: (height: number) => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  onStatsChange?: (statsBySession: Record<string, SessionTerminalStats>) => void;
  onNotify: (msg: string) => void;
}

const DARK_THEME = {
  background: "rgba(0, 0, 0, 0)",
  foreground: "#f1f5f9",
  cursor: "#93c5fd",
  cursorAccent: "#18181b",
  selectionBackground: "rgba(99, 102, 241, 0.38)",
  black: "#2e3340",
  red: "#fca5a5",
  green: "#6ee7b7",
  yellow: "#fde047",
  blue: "#7dd3fc",
  magenta: "#d8b4fe",
  cyan: "#67e8f9",
  white: "#f1f5f9",
  brightBlack: "#8794ab",
  brightRed: "#fecaca",
  brightGreen: "#a7f3d0",
  brightYellow: "#fef08a",
  brightBlue: "#bae6fd",
  brightMagenta: "#e9d5ff",
  brightCyan: "#a5f3fc",
  brightWhite: "#ffffff",
};

const LIGHT_THEME = {
  background: "rgba(0, 0, 0, 0)",
  foreground: "#18181b",
  cursor: "#4f46e5",
  cursorAccent: "#f5f5f7",
  selectionBackground: "rgba(79, 70, 229, 0.22)",
  black: "#18181b",
  red: "#dc2626",
  green: "#059669",
  yellow: "#d97706",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#ef4444",
  brightGreen: "#10b981",
  brightYellow: "#f59e0b",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#27272a",
};

function shortDirName(path: string | null): string {
  if (!path) return "~";
  return pathBasename(path);
}

function resolveTabDisplayName(tab: TerminalTab): string {
  return tab.customTitle?.trim() || tab.dynamicTitle?.trim() || tab.label;
}

export function TerminalPanel({
  sessionKey,
  open,
  height = 240,
  workspacePath,
  effectiveTheme,
  deletedSessionId,
  migratedSession,
  embedded = false,
  activeTerminalId = null,
  closeTerminalRequest = null,
  renameTerminalRequest = null,
  onChangeHeight,
  onExpand,
  onCollapse,
  onStatsChange,
  onNotify,
}: TerminalPanelProps) {
  const { t } = useI18n();
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeIdBySession, setActiveIdBySession] = useState<
    Record<string, string>
  >({});
  const [dragging, setDragging] = useState(false);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabValue, setEditingTabValue] = useState("");

  const counterBySessionRef = useRef<Record<string, number>>({});
  const creatingSessionRef = useRef<Set<string>>(new Set());
  const creatingTerminalIdsRef = useRef<Set<string>>(new Set());
  const instancesRef = useRef<
    Map<string, { term: XTerm; fit: FitAddon; resizeObserver: ResizeObserver }>
  >(new Map());
  const containersRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const pendingOutputRef = useRef<Map<string, string[]>>(new Map());
  const dragStartRef = useRef({ y: 0, h: height });
  const themeRef = useRef(effectiveTheme);
  themeRef.current = effectiveTheme;
  const tRef = useRef(t);
  tRef.current = t;

  const sessionTabs = useMemo(
    () => tabs.filter((tab) => tab.sessionKey === sessionKey),
    [tabs, sessionKey]
  );

  const activeId = useMemo(() => {
    if (embedded && activeTerminalId) {
      return activeTerminalId;
    }
    const preferred = activeIdBySession[sessionKey];
    if (preferred && sessionTabs.some((tab) => tab.id === preferred)) {
      return preferred;
    }
    return sessionTabs[0]?.id ?? null;
  }, [embedded, activeTerminalId, activeIdBySession, sessionKey, sessionTabs]);

  const activeTab = useMemo(
    () => sessionTabs.find((tab) => tab.id === activeId) ?? null,
    [sessionTabs, activeId]
  );

  const sessionRunningCount = useMemo(
    () =>
      sessionTabs.filter(
        (tab) => tab.status === "running" || tab.status === "starting"
      ).length,
    [sessionTabs]
  );

  // Report per-session terminal stats up to App (for header & session-list badges)
  useEffect(() => {
    if (!onStatsChange) return;
    const stats: Record<string, SessionTerminalStats> = {};
    for (const tab of tabs) {
      const cur = stats[tab.sessionKey] ?? { total: 0, running: 0, tabs: [] };
      cur.total += 1;
      if (tab.status === "running" || tab.status === "starting") {
        cur.running += 1;
      }
      cur.tabs.push({
        id: tab.id,
        label: resolveTabDisplayName(tab),
        cwd: tab.cwd,
        status: tab.status,
      });
      stats[tab.sessionKey] = cur;
    }
    onStatsChange(stats);
  }, [tabs, onStatsChange]);

  const startTabRename = useCallback((tab: TerminalTab) => {
    setEditingTabId(tab.id);
    setEditingTabValue(resolveTabDisplayName(tab));
  }, []);

  const commitTabRename = useCallback(
    (tabId: string) => {
      const nextTitle = editingTabValue.trim() || null;
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId ? { ...tab, customTitle: nextTitle } : tab
        )
      );
      setEditingTabId(null);
    },
    [editingTabValue]
  );

  // Migrate draft terminal tabs when a brand-new draft resolves to its real session ID
  useEffect(() => {
    if (!migratedSession || migratedSession.from === migratedSession.to) return;
    const { from, to } = migratedSession;
    if (counterBySessionRef.current[from] !== undefined) {
      counterBySessionRef.current[to] = Math.max(
        counterBySessionRef.current[to] ?? 0,
        counterBySessionRef.current[from]
      );
      delete counterBySessionRef.current[from];
    }
    setTabs((prev) =>
      prev.some((tab) => tab.sessionKey === from)
        ? prev.map((tab) =>
            tab.sessionKey === from ? { ...tab, sessionKey: to } : tab
          )
        : prev
    );
    setActiveIdBySession((prev) => {
      if (!prev[from]) return prev;
      const next = { ...prev, [to]: prev[to] ?? prev[from] };
      delete next[from];
      return next;
    });
  }, [migratedSession]);

  // Kill & clean up terminals bound to a permanently deleted session
  useEffect(() => {
    if (!deletedSessionId) return;
    setTabs((prev) => {
      const toRemove = prev.filter((tab) => tab.sessionKey === deletedSessionId);
      if (toRemove.length === 0) return prev;
      for (const tab of toRemove) {
        void api.terminalClose(tab.id).catch(() => {});
        const inst = instancesRef.current.get(tab.id);
        if (inst) {
          inst.resizeObserver.disconnect();
          inst.term.dispose();
          instancesRef.current.delete(tab.id);
        }
        containersRef.current.delete(tab.id);
        pendingOutputRef.current.delete(tab.id);
      }
      return prev.filter((tab) => tab.sessionKey !== deletedSessionId);
    });
    setActiveIdBySession((prev) => {
      if (!prev[deletedSessionId]) return prev;
      const next = { ...prev };
      delete next[deletedSessionId];
      return next;
    });
  }, [deletedSessionId]);

  const fitActiveTerminal = useCallback((id: string | null) => {
    if (!id) return;
    const container = containersRef.current.get(id);
    if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) {
      return;
    }
    const inst = instancesRef.current.get(id);
    if (!inst) return;
    try {
      inst.fit.fit();
      const { cols, rows } = inst.term;
      if (cols > 0 && rows > 0) {
        void api.terminalResize(id, cols, rows).catch(() => {});
      }
    } catch {
      // ignore fit errors when element is hidden
    }
  }, []);

  const mountXterm = useCallback(
    (tabId: string, container: HTMLDivElement) => {
      if (instancesRef.current.has(tabId)) return;

      const monoFont =
        getComputedStyle(document.documentElement)
          .getPropertyValue("--hub-font-mono")
          .trim() || '"SF Mono", ui-monospace, Menlo, monospace';

      const term = new XTerm({
        allowTransparency: true,
        cursorBlink: true,
        cursorStyle: "bar",
        fontSize: 12,
        lineHeight: 1.35,
        fontFamily: monoFont,
        scrollback: 5000,
        macOptionIsMeta: true,
        theme: themeRef.current === "light" ? LIGHT_THEME : DARK_THEME,
      });

      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(container);

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
        // Ctrl+` always bubbles to toggle the terminal panel
        if (
          ev.ctrlKey &&
          !ev.metaKey &&
          !ev.altKey &&
          (ev.code === "Backquote" || ev.key === "`")
        ) {
          return false;
        }
        const mod = isMac
          ? ev.metaKey && !ev.ctrlKey
          : ev.ctrlKey && !ev.metaKey;
        const code = ev.code;
        const key = ev.key.toLowerCase();
        if (mod) {
          // Cmd+K (Mac) clears terminal without bubbling to session search
          if (isMac && (code === "KeyK" || key === "k")) {
            ev.preventDefault();
            ev.stopPropagation();
            term.clear();
            return false;
          }
          // Let global app shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+J) bubble out
          if (
            code === "KeyB" ||
            key === "b" ||
            code === "KeyJ" ||
            key === "j"
          ) {
            return false;
          }
        }
        return true;
      });

      term.onData((data) => {
        void api.terminalWrite(tabId, data).catch(() => {});
      });

      term.onTitleChange((rawTitle) => {
        const cleaned = rawTitle.replace(/[\u0000-\u001f\u007f]/g, "").trim();
        const nextDynamic = cleaned || null;
        setTabs((prev) =>
          prev.some(
            (tab) => tab.id === tabId && tab.dynamicTitle !== nextDynamic
          )
            ? prev.map((tab) =>
                tab.id === tabId
                  ? { ...tab, dynamicTitle: nextDynamic }
                  : tab
              )
            : prev
        );
      });

      const queued = pendingOutputRef.current.get(tabId);
      if (queued && queued.length > 0) {
        for (const chunk of queued) {
          term.write(chunk);
        }
        pendingOutputRef.current.delete(tabId);
      }

      const resizeObserver = new ResizeObserver(() => {
        try {
          if (container.clientWidth > 0 && container.clientHeight > 0) {
            fit.fit();
            if (term.cols > 0 && term.rows > 0) {
              void api.terminalResize(tabId, term.cols, term.rows).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      });
      resizeObserver.observe(container);

      instancesRef.current.set(tabId, { term, fit, resizeObserver });

      requestAnimationFrame(() => {
        try {
          if (container.clientWidth > 0 && container.clientHeight > 0) {
            fit.fit();
            if (term.cols > 0 && term.rows > 0) {
              void api.terminalResize(tabId, term.cols, term.rows).catch(() => {});
            }
            term.focus();
          }
        } catch {
          // ignore
        }
      });
    },
    []
  );

  const createTab = useCallback(
    async (
      targetSessionKey: string,
      targetWorkspacePath: string | null,
      forcedId?: string
    ) => {
      const nextNum = (counterBySessionRef.current[targetSessionKey] ?? 0) + 1;
      counterBySessionRef.current[targetSessionKey] = nextNum;
      const id =
        forcedId ?? `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const label =
        nextNum === 1
          ? shortDirName(targetWorkspacePath)
          : `${shortDirName(targetWorkspacePath)} #${nextNum}`;

      setTabs((prev) => [
        ...prev,
        {
          id,
          sessionKey: targetSessionKey,
          label,
          dynamicTitle: null,
          customTitle: null,
          shell: "zsh",
          cwd: targetWorkspacePath ?? "~",
          status: "starting",
          exitCode: null,
        },
      ]);
      setActiveIdBySession((prev) => ({ ...prev, [targetSessionKey]: id }));

      try {
        const info = await api.terminalCreate(id, targetWorkspacePath, 100, 24);
        setTabs((prev) =>
          prev.map((tab) =>
            tab.id === id
              ? {
                  ...tab,
                  shell: info.shell,
                  cwd: info.cwd,
                  label:
                    nextNum === 1
                      ? `${info.shell} · ${shortDirName(info.cwd)}`
                      : `${info.shell} · ${shortDirName(info.cwd)} #${nextNum}`,
                  status: "running",
                }
              : tab
          )
        );
        requestAnimationFrame(() => fitActiveTerminal(id));
      } catch (e) {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.id === id ? { ...tab, status: "exited", exitCode: -1 } : tab
          )
        );
        onNotify(t("terminal.startFail", { err: String(e) }));
      }
    },
    [fitActiveTerminal, onNotify, t]
  );

  const closeTab = useCallback(
    (tab: TerminalTab) => {
      void api.terminalClose(tab.id).catch(() => {});
      const inst = instancesRef.current.get(tab.id);
      if (inst) {
        inst.resizeObserver.disconnect();
        inst.term.dispose();
        instancesRef.current.delete(tab.id);
      }
      containersRef.current.delete(tab.id);
      pendingOutputRef.current.delete(tab.id);

      setTabs((prev) => {
        const sameSession = prev.filter((item) => item.sessionKey === tab.sessionKey);
        const idx = sameSession.findIndex((item) => item.id === tab.id);
        const remainingSame = sameSession.filter((item) => item.id !== tab.id);
        const nextAll = prev.filter((item) => item.id !== tab.id);

        setActiveIdBySession((curMap) => {
          if (curMap[tab.sessionKey] !== tab.id) return curMap;
          const nextMap = { ...curMap };
          if (remainingSame.length === 0) {
            delete nextMap[tab.sessionKey];
          } else {
            nextMap[tab.sessionKey] =
              remainingSame[Math.max(0, idx - 1)]?.id ?? remainingSame[0].id;
          }
          return nextMap;
        });

        if (remainingSame.length === 0 && tab.sessionKey === sessionKey) {
          onCollapse?.();
        }
        return nextAll;
      });
    },
    [sessionKey, onCollapse]
  );

  // External close request when embedded inside WorkspaceTabDrawer
  const lastCloseSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!closeTerminalRequest) return;
    if (closeTerminalRequest.seq === lastCloseSeqRef.current) return;
    lastCloseSeqRef.current = closeTerminalRequest.seq;
    const targetId = closeTerminalRequest.id;
    void api.terminalClose(targetId).catch(() => {});
    const inst = instancesRef.current.get(targetId);
    if (inst) {
      inst.resizeObserver.disconnect();
      inst.term.dispose();
      instancesRef.current.delete(targetId);
    }
    containersRef.current.delete(targetId);
    pendingOutputRef.current.delete(targetId);
    setTabs((prev) => prev.filter((item) => item.id !== targetId));
  }, [closeTerminalRequest]);

  // External rename request when embedded tab is double-clicked in WorkspaceTabDrawer
  const lastRenameSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!renameTerminalRequest) return;
    if (renameTerminalRequest.seq === lastRenameSeqRef.current) return;
    lastRenameSeqRef.current = renameTerminalRequest.seq;
    const { id, title } = renameTerminalRequest;
    const nextTitle = title.trim() || null;
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === id ? { ...tab, customTitle: nextTitle } : tab
      )
    );
  }, [renameTerminalRequest]);

  const restartTab = useCallback(
    async (tab: TerminalTab) => {
      const inst = instancesRef.current.get(tab.id);
      if (inst) {
        inst.term.reset();
      }
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tab.id
            ? { ...item, status: "starting", exitCode: null }
            : item
        )
      );
      try {
        const cols = inst?.term.cols || 100;
        const rows = inst?.term.rows || 24;
        const info = await api.terminalCreate(tab.id, tab.cwd, cols, rows);
        setTabs((prev) =>
          prev.map((item) =>
            item.id === tab.id
              ? { ...item, shell: info.shell, cwd: info.cwd, status: "running" }
              : item
          )
        );
        requestAnimationFrame(() => {
          fitActiveTerminal(tab.id);
          instancesRef.current.get(tab.id)?.term.focus();
        });
      } catch (e) {
        setTabs((prev) =>
          prev.map((item) =>
            item.id === tab.id
              ? { ...item, status: "exited", exitCode: -1 }
              : item
          )
        );
        onNotify(t("terminal.startFail", { err: String(e) }));
      }
    },
    [fitActiveTerminal, onNotify, t]
  );

  // Auto-create PTY for activeTerminalId (embedded mode) or first tab (dock mode)
  useEffect(() => {
    if (!open) return;
    if (embedded && activeTerminalId) {
      if (tabs.some((tab) => tab.id === activeTerminalId)) return;
      if (creatingTerminalIdsRef.current.has(activeTerminalId)) return;
      creatingTerminalIdsRef.current.add(activeTerminalId);
      void createTab(sessionKey, workspacePath, activeTerminalId).finally(() => {
        creatingTerminalIdsRef.current.delete(activeTerminalId);
      });
      return;
    }
    if (sessionTabs.length > 0) return;
    if (creatingSessionRef.current.has(sessionKey)) return;
    creatingSessionRef.current.add(sessionKey);
    void createTab(sessionKey, workspacePath).finally(() => {
      creatingSessionRef.current.delete(sessionKey);
    });
  }, [
    open,
    embedded,
    activeTerminalId,
    tabs,
    sessionTabs.length,
    sessionKey,
    workspacePath,
    createTab,
  ]);

  // Refit & focus when becoming visible, switching session, or switching active tab
  useEffect(() => {
    if (!open || !activeId) return;
    const raf = requestAnimationFrame(() => {
      fitActiveTerminal(activeId);
      instancesRef.current.get(activeId)?.term.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, sessionKey, activeId, height, fitActiveTerminal]);

  // Update xterm theme live when dark/light mode changes
  useEffect(() => {
    const palette = effectiveTheme === "light" ? LIGHT_THEME : DARK_THEME;
    for (const inst of instancesRef.current.values()) {
      inst.term.options.theme = palette;
    }
  }, [effectiveTheme]);

  // Subscribe to backend PTY output & exit events
  useEffect(() => {
    const unlistenOut = listen<TerminalOutputEvent>("terminal-output", (ev) => {
      const { id, data } = ev.payload;
      const inst = instancesRef.current.get(id);
      if (inst) {
        inst.term.write(data);
      } else {
        const list = pendingOutputRef.current.get(id) ?? [];
        list.push(data);
        pendingOutputRef.current.set(id, list);
      }
    });

    const unlistenExit = listen<TerminalExitEvent>("terminal-exit", (ev) => {
      const { id, exitCode } = ev.payload;
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === id ? { ...tab, status: "exited", exitCode } : tab
        )
      );
      const inst = instancesRef.current.get(id);
      if (inst) {
        inst.term.writeln(
          `\r\n\x1b[90m[${tRef.current("terminal.exited", { code: exitCode })}]\x1b[0m`
        );
      }
    });

    return () => {
      void unlistenOut.then((fn) => fn());
      void unlistenExit.then((fn) => fn());
    };
  }, []);

  // Cleanup all PTY instances on unmount
  useEffect(() => {
    return () => {
      for (const [id, inst] of instancesRef.current.entries()) {
        inst.resizeObserver.disconnect();
        inst.term.dispose();
        void api.terminalClose(id).catch(() => {});
      }
      instancesRef.current.clear();
    };
  }, []);

  // Vertical top-border drag resize (dock mode only)
  useEffect(() => {
    if (!dragging || embedded || !onChangeHeight) return;
    const onMove = (e: MouseEvent) => {
      const dy = dragStartRef.current.y - e.clientY;
      const next = Math.round(
        Math.max(140, Math.min(600, dragStartRef.current.h + dy))
      );
      onChangeHeight(next);
    };
    const onUp = () => {
      setDragging(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [dragging, embedded, onChangeHeight]);

  if (embedded) {
    return (
      <section className="terminal-pane flex h-full min-h-0 w-full flex-1 flex-col">
        {activeTab && (
          <div className="terminal-pane-bar flex h-8 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/70 px-3 select-none">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  activeTab.status === "running"
                    ? "bg-emerald-400"
                    : activeTab.status === "starting"
                    ? "animate-pulse bg-amber-400"
                    : "bg-zinc-500"
                }`}
              />
              <span
                title={activeTab.cwd}
                className="truncate font-mono text-micro text-zinc-400"
              >
                {activeTab.cwd}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Tooltip content={t("terminal.clear")}>
                <button
                  type="button"
                  onClick={() => {
                    instancesRef.current.get(activeTab.id)?.term.clear();
                    instancesRef.current.get(activeTab.id)?.term.focus();
                  }}
                  className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <Eraser className="h-3 w-3" />
                </button>
              </Tooltip>
              <Tooltip content={t("terminal.restart")}>
                <button
                  type="button"
                  onClick={() => void restartTab(activeTab)}
                  className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <RotateCcw className="h-3 w-3" />
                </button>
              </Tooltip>
            </div>
          </div>
        )}
        <div className="relative min-h-0 flex-1 overflow-hidden px-2 py-1.5">
          {tabs.map((tab) => {
            const visible =
              tab.sessionKey === sessionKey && tab.id === activeId;
            return (
              <div
                key={tab.id}
                ref={(el) => {
                  if (el) {
                    containersRef.current.set(tab.id, el);
                    mountXterm(tab.id, el);
                  }
                }}
                className={`h-full w-full ${visible ? "block" : "hidden"}`}
              />
            );
          })}
        </div>
      </section>
    );
  }

  const showCollapsedDock = !open && sessionTabs.length > 0;

  return (
    <>
      {/* Collapsed bottom expand strip when this session has hidden terminal(s) */}
      {showCollapsedDock && (
        <div
          onClick={onExpand}
          title={t("terminal.collapsedHint")}
          className="flex h-7 shrink-0 cursor-pointer items-center justify-between gap-2 border-t border-zinc-800/90 bg-zinc-900/80 px-3 text-caption text-zinc-400 select-none transition hover:bg-zinc-900 hover:text-zinc-200"
        >
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon className="h-3 w-3 shrink-0 text-indigo-400" />
            <span className="font-medium text-zinc-300">
              {t("terminal.title")}
            </span>
            {sessionRunningCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-micro font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                {t("terminal.runningBadge", { count: sessionRunningCount })}
              </span>
            )}
            {activeTab && (
              <span className="truncate font-mono text-micro text-zinc-500">
                {resolveTabDisplayName(activeTab)}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1 text-indigo-400">
            <span className="text-micro font-medium">
              {t("terminal.expandPanel")}
            </span>
            <ChevronUp className="h-3.5 w-3.5" />
          </div>
        </div>
      )}

      {/* Expanded terminal panel (kept mounted with hidden class so all sessions' PTYs stay alive) */}
      <section
        style={{ height }}
        className={`terminal-pane relative shrink-0 flex-col border-t border-zinc-800/90 ${
          open ? "flex" : "hidden"
        }`}
      >
        {/* Top vertical resize handle */}
        <div
          role="separator"
          aria-orientation="horizontal"
          title={t("terminal.resizeTooltip")}
          onMouseDown={(e) => {
            e.preventDefault();
            dragStartRef.current = { y: e.clientY, h: height };
            setDragging(true);
          }}
          onDoubleClick={() => onChangeHeight?.(240)}
          className="group absolute -top-1 right-0 left-0 z-20 h-2 cursor-row-resize"
        >
          <div
            className={`mx-auto mt-1 h-[2px] w-full transition-colors ${
              dragging
                ? "bg-indigo-500"
                : "bg-transparent group-hover:bg-indigo-500/60"
            }`}
          />
        </div>

        {/* Terminal tab bar (scoped to current session) */}
        <div className="terminal-pane-bar flex h-8 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 px-2.5 select-none">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            <div className="mr-1 flex shrink-0 items-center gap-1 text-caption font-medium text-zinc-400">
              <TerminalIcon className="h-3 w-3 text-indigo-400" />
              <span>{t("terminal.title")}</span>
            </div>

            {sessionTabs.map((tab) => {
              const isActive = tab.id === activeId;
              const isEditing = editingTabId === tab.id;
              const displayName = resolveTabDisplayName(tab);
              return (
                <div
                  key={tab.id}
                  onClick={() =>
                    setActiveIdBySession((prev) => ({
                      ...prev,
                      [sessionKey]: tab.id,
                    }))
                  }
                  title={`${displayName} · ${tab.cwd} (${t("terminal.renameHint")})`}
                  className={`group flex h-6 max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-caption transition ${
                    isActive
                      ? "border-zinc-700 bg-zinc-800/90 text-zinc-100"
                      : "border-transparent text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      tab.status === "running"
                        ? "bg-emerald-400"
                        : tab.status === "starting"
                        ? "animate-pulse bg-amber-400"
                        : "bg-zinc-500"
                    }`}
                  />
                  {isEditing ? (
                    <input
                      type="text"
                      value={editingTabValue}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setEditingTabValue(e.target.value)}
                      onBlur={() => commitTabRename(tab.id)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitTabRename(tab.id);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingTabId(null);
                        }
                      }}
                      className="w-24 rounded bg-zinc-900 px-1 py-0 font-mono text-micro text-zinc-100 outline-none ring-1 ring-indigo-500/70"
                    />
                  ) : (
                    <span
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startTabRename(tab);
                      }}
                      className="truncate font-mono text-micro"
                    >
                      {displayName}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab);
                    }}
                    title={t("terminal.closeTab")}
                    className="rounded p-0.5 text-zinc-500 opacity-60 transition hover:bg-zinc-700 hover:text-zinc-100 hover:opacity-100"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              );
            })}

            <Tooltip content={t("terminal.newTab")} side="top">
              <button
                type="button"
                onClick={() => void createTab(sessionKey, workspacePath)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {activeTab && (
              <span
                title={activeTab.cwd}
                className="hidden max-w-[240px] truncate font-mono text-micro text-zinc-500 lg:inline"
              >
                {activeTab.cwd}
              </span>
            )}
            {activeTab && (
              <Tooltip content={t("terminal.clear")} side="top">
                <button
                  type="button"
                  onClick={() => {
                    instancesRef.current.get(activeTab.id)?.term.clear();
                    instancesRef.current.get(activeTab.id)?.term.focus();
                  }}
                  className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <Eraser className="h-3 w-3" />
                </button>
              </Tooltip>
            )}
            {activeTab && (
              <Tooltip content={t("terminal.restart")} side="top">
                <button
                  type="button"
                  onClick={() => void restartTab(activeTab)}
                  className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <RotateCcw className="h-3 w-3" />
                </button>
              </Tooltip>
            )}
            <Tooltip content={t("terminal.hidePanel")} side="top" shortcut="⌃`">
              <button
                type="button"
                onClick={onCollapse}
                className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
        </div>

        {/* Mounted xterm instances across all sessions (only active tab of active session is visible) */}
        <div className="relative min-h-0 flex-1 overflow-hidden px-2 py-1.5">
          {tabs.map((tab) => {
            const visible = tab.sessionKey === sessionKey && tab.id === activeId;
            return (
              <div
                key={tab.id}
                ref={(el) => {
                  if (el) {
                    containersRef.current.set(tab.id, el);
                    mountXterm(tab.id, el);
                  }
                }}
                className={`h-full w-full ${visible ? "block" : "hidden"}`}
              />
            );
          })}
        </div>
      </section>
    </>
  );
}
