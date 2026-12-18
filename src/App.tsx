import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { api, SOURCE_META } from "./api";
import { I18nProvider, translate, type Locale } from "./i18n";
import { CliStatusModal } from "./components/CliStatusModal";
import { ConversationView } from "./components/ConversationView";
import { HandoffModal } from "./components/HandoffModal";
import { NewChatModal } from "./components/NewChatModal";
import { ResizeHandle } from "./components/ResizeHandle";
import { SessionList } from "./components/SessionList";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar, type ActiveTab } from "./components/Sidebar";
import {
  applyAppearance,
  loadSettings,
  resolveEffectiveTheme,
  saveSettings,
  type AppSettings,
} from "./settings";
import type {
  ActiveChatTurn,
  ChatStreamEvent,
  CliScanResult,
  CliSource,
  DetectedCli,
  ExecutionMode,
  HandoffDraft,
  ReasoningEffort,
  SessionDetail,
  SessionSummary,
  SyncReport,
  TokenStatsReport,
  WorkspaceStat,
} from "./types";

const StatsDashboard = lazy(() => import("./components/StatsDashboard"));

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [effectiveTheme, setEffectiveTheme] = useState<"dark" | "light">(() =>
    resolveEffectiveTheme(loadSettings().theme)
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () => loadSettings().defaultExecutionMode
  );
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [reasoningEffort, setReasoningEffort] =
    useState<ReasoningEffort>("default");

  const [activeTab, setActiveTab] = useState<ActiveTab>("sessions");
  const [clis, setClis] = useState<DetectedCli[]>([]);
  const [lastCliScan, setLastCliScan] = useState<number | null>(null);
  const [scanningClis, setScanningClis] = useState(false);

  const [workspaces, setWorkspaces] = useState<WorkspaceStat[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedSource, setSelectedSource] = useState<CliSource | null>(null);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [composeTarget, setComposeTarget] = useState<{
    source: CliSource;
    workspacePath: string;
  } | null>(null);

  const [turnsByKey, setTurnsByKey] = useState<Record<string, ActiveChatTurn>>(
    {}
  );

  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [showCliModal, setShowCliModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [handoffDraft, setHandoffDraft] = useState<HandoffDraft | null>(null);

  const [statsDays, setStatsDays] = useState<number | null>(1);
  const [stats, setStats] = useState<TokenStatsReport | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const sessionListDragStartRef = useRef(300);

  const allTurns = useMemo(() => Object.values(turnsByKey), [turnsByKey]);
  const runningTurns = useMemo(
    () => allTurns.filter((t) => t.status === "running"),
    [allTurns]
  );
  const draftTurns = useMemo(
    () =>
      allTurns
        .filter((t) => t.key.startsWith("draft:"))
        .sort((a, b) => b.startedAt - a.startedAt),
    [allTurns]
  );
  const runningSessionIds = useMemo(() => {
    const s = new Set<string>();
    for (const t of runningTurns) {
      if (t.targetSessionId) s.add(t.targetSessionId);
      if (t.resolvedSessionId) s.add(t.resolvedSessionId);
    }
    return s;
  }, [runningTurns]);

  const currentTurn = selectedKey ? turnsByKey[selectedKey] ?? null : null;

  const { mergedWorkspaces, customOnlyWorkspaces } = useMemo(() => {
    const byPath = new Map<string, WorkspaceStat>();
    for (const ws of workspaces) {
      byPath.set(ws.workspacePath, ws);
    }
    const customOnly = new Set<string>();
    for (const cp of settings.customProjects) {
      const visible =
        selectedSource === null ||
        cp.sources.length === 0 ||
        cp.sources.includes(selectedSource);
      if (!visible) continue;
      if (!byPath.has(cp.path)) {
        const displayName =
          cp.path.split("/").filter(Boolean).pop() ?? cp.path;
        byPath.set(cp.path, {
          workspacePath: cp.path,
          displayName,
          sessionCount: 0,
        });
        customOnly.add(cp.path);
      }
    }
    return {
      mergedWorkspaces: Array.from(byPath.values()),
      customOnlyWorkspaces: customOnly,
    };
  }, [workspaces, settings.customProjects, selectedSource]);

  const stateRef = useRef({
    selectedSource,
    selectedWorkspace,
    pinnedOnly,
    search,
    selectedKey,
    statsDays,
    activeTab,
    turnsByKey,
    settings,
  });
  stateRef.current = {
    selectedSource,
    selectedWorkspace,
    pinnedOnly,
    search,
    selectedKey,
    statsDays,
    activeTab,
    turnsByKey,
    settings,
  };

  useEffect(() => {
    applyAppearance(settings);
    setEffectiveTheme(resolveEffectiveTheme(settings.theme));
    saveSettings(settings);
    void api.setCloseToTray(settings.closeToTray).catch(() => {});

    if (settings.theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      const handler = () => {
        applyAppearance(settings);
        setEffectiveTheme(resolveEffectiveTheme(settings.theme));
      };
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
  }, [settings]);

  const refreshTraySummary = useCallback(
    async (runningCount: number, localeOverride?: Locale) => {
      try {
        const todayStats = await api.getTokenStats(1);
        await api.updateTrayStatus(
          runningCount,
          todayStats.totalTokens,
          todayStats.estimatedCostUsd,
          localeOverride ?? stateRef.current.settings.locale
        );
      } catch {
        // ignore if tray unavailable
      }
    },
    []
  );

  useEffect(() => {
    void refreshTraySummary(runningTurns.length, settings.locale);
  }, [runningTurns.length, sessions.length, settings.locale, refreshTraySummary]);

  const notify = useCallback((msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => {
      setStatusBanner((cur) => (cur === msg ? null : cur));
    }, 3500);
  }, []);

  const loadMetadata = useCallback(
    async (sourceFilter: CliSource | null, forceRefresh = false) => {
      setScanningClis(true);
      try {
        const [scan, ws] = await Promise.all([
          api.detectClis(forceRefresh),
          api.listWorkspaces(sourceFilter),
        ]);
        setClis(scan.clis);
        setLastCliScan(scan.scannedAt);
        setWorkspaces(ws);
      } finally {
        setScanningClis(false);
      }
    },
    []
  );

  const loadSessions = useCallback(
    async (
      source: CliSource | null,
      workspacePath: string | null,
      searchText: string,
      onlyPinned: boolean
    ) => {
      setLoadingList(true);
      try {
        const list = await api.listSessions({
          source,
          workspacePath,
          search: searchText || null,
          pinnedOnly: onlyPinned ? true : null,
          limit: 300,
        });
        setSessions(list);
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  const loadStats = useCallback(async (days: number | null) => {
    setLoadingStats(true);
    try {
      const report = await api.getTokenStats(days);
      setStats(report);
    } finally {
      setLoadingStats(false);
    }
  }, []);

  const runSync = useCallback(async () => {
    setSyncing(true);
    try {
      const report = await api.syncSessions();
      await Promise.all([
        loadMetadata(selectedSource, true),
        loadSessions(selectedSource, selectedWorkspace, search, pinnedOnly),
        activeTab === "analytics" ? loadStats(statsDays) : Promise.resolve(),
        refreshTraySummary(runningTurns.length),
      ]);
      notify(
        translate(stateRef.current.settings.locale, "app.syncDone", {
          files: report.scannedFiles,
          sessions: report.indexedSessions,
        })
      );
    } catch (e) {
      notify(
        translate(stateRef.current.settings.locale, "app.syncFail", {
          err: String(e),
        })
      );
    } finally {
      setSyncing(false);
    }
  }, [
    loadMetadata,
    loadSessions,
    loadStats,
    refreshTraySummary,
    runningTurns.length,
    selectedSource,
    selectedWorkspace,
    search,
    pinnedOnly,
    activeTab,
    statsDays,
    notify,
  ]);

  const startChatTurn = useCallback(
    async (params: {
      source: CliSource;
      nativeSessionId: string | null;
      targetSessionId: string | null;
      workspacePath: string | null;
      model: string | null;
      executionMode: ExecutionMode;
      reasoningEffort: ReasoningEffort;
      prompt: string;
    }) => {
      const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const turnKey = params.targetSessionId ?? `draft:${runId}`;

      setActiveTab("sessions");
      setComposeTarget(null);
      setSelectedKey(turnKey);
      if (!params.targetSessionId) {
        setDetail(null);
      }

      const newTurn: ActiveChatTurn = {
        key: turnKey,
        runId,
        source: params.source,
        targetSessionId: params.targetSessionId,
        workspacePath: params.workspacePath,
        model: params.model,
        executionMode: params.executionMode,
        reasoningEffort: params.reasoningEffort,
        prompt: params.prompt,
        startedAt: Date.now(),
        commandPreview: "",
        text: "",
        thinking: "",
        tools: [],
        stderr: [],
        status: "running",
        error: null,
        resolvedSessionId: params.targetSessionId,
      };

      setTurnsByKey((prev) => ({ ...prev, [turnKey]: newTurn }));

      try {
        await api.sendChatMessage({
          runId,
          source: params.source,
          nativeSessionId: params.nativeSessionId,
          workspacePath: params.workspacePath,
          model: params.model,
          executionMode: params.executionMode,
          reasoningEffort: params.reasoningEffort,
          prompt: params.prompt,
        });
      } catch (e) {
        setTurnsByKey((prev) => {
          const cur = prev[turnKey];
          if (!cur || cur.runId !== runId) return prev;
          return {
            ...prev,
            [turnKey]: { ...cur, status: "error", error: String(e) },
          };
        });
      }
    },
    []
  );

  const handleSendFollowUp = useCallback(
    (prompt: string) => {
      if (detail) {
        void startChatTurn({
          source: detail.summary.source,
          nativeSessionId: detail.summary.nativeId,
          targetSessionId: detail.summary.id,
          workspacePath: detail.summary.workspacePath,
          model: selectedModel.trim() || null,
          executionMode,
          reasoningEffort,
          prompt,
        });
        return;
      }
      if (currentTurn?.resolvedSessionId) {
        const nativeId = currentTurn.resolvedSessionId
          .split(":")
          .slice(1)
          .join(":");
        void startChatTurn({
          source: currentTurn.source,
          nativeSessionId: nativeId || null,
          targetSessionId: currentTurn.resolvedSessionId,
          workspacePath: currentTurn.workspacePath,
          model: selectedModel.trim() || null,
          executionMode,
          reasoningEffort,
          prompt,
        });
      }
    },
    [detail, currentTurn, selectedModel, executionMode, reasoningEffort, startChatTurn]
  );

  const handleStartComposedChat = useCallback(
    (prompt: string) => {
      if (!composeTarget) return;
      const target = composeTarget;
      setComposeTarget(null);
      void startChatTurn({
        source: target.source,
        nativeSessionId: null,
        targetSessionId: null,
        workspacePath: target.workspacePath,
        model: selectedModel.trim() || null,
        executionMode,
        reasoningEffort,
        prompt,
      });
    },
    [composeTarget, selectedModel, executionMode, reasoningEffort, startChatTurn]
  );

  const handleAddWorkspace = useCallback(async () => {
    try {
      const picked = await api.pickDirectory();
      if (!picked) return;
      const normalized = picked.replace(/\/+$/, "") || "/";
      const displayName =
        normalized.split("/").filter(Boolean).pop() ?? normalized;

      setSettings((prev) => {
        const existingIdx = prev.customProjects.findIndex(
          (p) => p.path === normalized
        );
        const nextList = [...prev.customProjects];
        if (existingIdx >= 0) {
          const cur = nextList[existingIdx];
          if (selectedSource === null) {
            nextList[existingIdx] = { ...cur, sources: [] };
          } else if (
            cur.sources.length > 0 &&
            !cur.sources.includes(selectedSource)
          ) {
            nextList[existingIdx] = {
              ...cur,
              sources: [...cur.sources, selectedSource],
            };
          }
        } else {
          nextList.push({
            path: normalized,
            sources: selectedSource ? [selectedSource] : [],
          });
        }
        return { ...prev, customProjects: nextList };
      });

      setActiveTab("sessions");
      setSelectedWorkspace(normalized);
      setComposeTarget(null);
      notify(
        translate(stateRef.current.settings.locale, "app.projectAdded", {
          name: displayName,
        })
      );
    } catch (e) {
      notify(
        translate(stateRef.current.settings.locale, "app.projectAddFail", {
          err: String(e),
        })
      );
    }
  }, [selectedSource, notify]);

  const handleRemoveWorkspace = useCallback(
    (workspacePath: string) => {
      setSettings((prev) => {
        const nextList = prev.customProjects
          .map((cp) => {
            if (cp.path !== workspacePath) return cp;
            if (selectedSource && cp.sources.length > 1) {
              return {
                ...cp,
                sources: cp.sources.filter((s) => s !== selectedSource),
              };
            }
            return null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        return { ...prev, customProjects: nextList };
      });
      setSelectedWorkspace((cur) => (cur === workspacePath ? null : cur));
      setComposeTarget((cur) =>
        cur?.workspacePath === workspacePath ? null : cur
      );
      notify(
        translate(stateRef.current.settings.locale, "app.projectRemoved")
      );
    },
    [selectedSource, notify]
  );

  const handleQuickNewChat = useCallback(() => {
    if (selectedSource && selectedWorkspace) {
      const cliEntry = clis.find((c) => c.source === selectedSource);
      if (cliEntry && !cliEntry.installed) {
        notify(
          translate(stateRef.current.settings.locale, "app.cliNotInstalled", {
            cli: cliEntry.displayName,
          })
        );
        setShowNewChatModal(true);
        return;
      }
      setActiveTab("sessions");
      setSelectedKey(null);
      setDetail(null);
      setSelectedModel("");
      setComposeTarget({
        source: selectedSource,
        workspacePath: selectedWorkspace,
      });
      return;
    }
    setShowNewChatModal(true);
  }, [selectedSource, selectedWorkspace, clis, notify]);

  const handleCancelTurn = useCallback(
    async (runId: string) => {
      try {
        await api.cancelChat(runId);
        notify(translate(stateRef.current.settings.locale, "app.stopping"));
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.stopFail", {
            err: String(e),
          })
        );
      }
    },
    [notify]
  );

  const handleDismissTurn = useCallback((turnKey: string) => {
    setTurnsByKey((prev) => {
      const next = { ...prev };
      delete next[turnKey];
      return next;
    });
    setSelectedKey((cur) => (cur === turnKey ? null : cur));
  }, []);

  const handleRetryTurn = useCallback(
    (turn: ActiveChatTurn) => {
      // Remove old errored turn first if it was a draft
      if (turn.key.startsWith("draft:")) {
        setTurnsByKey((prev) => {
          const next = { ...prev };
          delete next[turn.key];
          return next;
        });
      }
      const nativeId =
        turn.targetSessionId && detail?.summary.id === turn.targetSessionId
          ? detail.summary.nativeId
          : turn.targetSessionId
          ? turn.targetSessionId.split(":").slice(1).join(":")
          : null;

      void startChatTurn({
        source: turn.source,
        nativeSessionId: nativeId,
        targetSessionId: turn.targetSessionId,
        workspacePath: turn.workspacePath,
        model: turn.model,
        executionMode: turn.executionMode,
        reasoningEffort: turn.reasoningEffort,
        prompt: turn.prompt,
      });
    },
    [detail, startChatTurn]
  );

  const handleTogglePin = useCallback(
    async (sessionId: string) => {
      try {
        const pinned = await api.togglePinSession(sessionId);
        const cur = stateRef.current;
        void loadSessions(
          cur.selectedSource,
          cur.selectedWorkspace,
          cur.search,
          cur.pinnedOnly
        );
        setDetail((prev) =>
          prev && prev.summary.id === sessionId
            ? { ...prev, summary: { ...prev.summary, pinned } }
            : prev
        );
        notify(
          translate(
            stateRef.current.settings.locale,
            pinned ? "app.pinned" : "app.unpinned"
          )
        );
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.pinFail", {
            err: String(e),
          })
        );
      }
    },
    [loadSessions, notify]
  );

  const handleOpenHandoff = useCallback(
    async (sessionId: string) => {
      try {
        const draft = await api.buildHandoffPrompt(sessionId);
        setHandoffDraft(draft);
      } catch (e) {
        notify(
          translate(stateRef.current.settings.locale, "app.handoffFail", {
            err: String(e),
          })
        );
      }
    },
    [notify]
  );

  // Initial sync & auto CLI discovery on startup
  useEffect(() => {
    void (async () => {
      setSyncing(true);
      try {
        await api.syncSessions();
        await Promise.all([
          loadMetadata(null),
          loadSessions(null, null, "", false),
          refreshTraySummary(0),
        ]);
      } finally {
        setSyncing(false);
      }
    })();
  }, [loadMetadata, loadSessions, refreshTraySummary]);

  // Subscribe to real-time FSEvents, auto CLI updates, streaming chat, and Tray actions
  useEffect(() => {
    const unlistenSessions = listen<SyncReport>("sessions-updated", (event) => {
      const report = event.payload;
      const cur = stateRef.current;

      void loadSessions(
        cur.selectedSource,
        cur.selectedWorkspace,
        cur.search,
        cur.pinnedOnly
      );
      void api.listWorkspaces(cur.selectedSource).then(setWorkspaces);
      void api.detectClis(false).then((scan) => {
        setClis(scan.clis);
        setLastCliScan(scan.scannedAt);
      });
      void refreshTraySummary(
        Object.values(cur.turnsByKey).filter((t) => t.status === "running").length
      );

      if (cur.activeTab === "analytics") {
        void loadStats(cur.statsDays);
      }

      const completedToClean: { oldKey: string; sessionId: string }[] = [];
      for (const t of Object.values(cur.turnsByKey)) {
        if (
          t.status === "done" &&
          t.resolvedSessionId &&
          report.updatedSessionIds.includes(t.resolvedSessionId)
        ) {
          completedToClean.push({
            oldKey: t.key,
            sessionId: t.resolvedSessionId,
          });
        }
      }

      if (completedToClean.length > 0) {
        setTurnsByKey((prev) => {
          const next = { ...prev };
          for (const item of completedToClean) {
            delete next[item.oldKey];
          }
          return next;
        });

        for (const item of completedToClean) {
          if (cur.selectedKey === item.oldKey || cur.selectedKey === item.sessionId) {
            setSelectedKey(item.sessionId);
            void api.getSessionDetail(item.sessionId).then(setDetail);
          }
        }
        return;
      }

      if (
        cur.selectedKey &&
        !cur.selectedKey.startsWith("draft:") &&
        report.updatedSessionIds.includes(cur.selectedKey)
      ) {
        void api.getSessionDetail(cur.selectedKey).then(setDetail);
      }
    });

    const unlistenClis = listen<CliScanResult>("clis-updated", (event) => {
      const scan = event.payload;
      setClis(scan.clis);
      setLastCliScan(scan.scannedAt);
      const installed = scan.clis.filter((c) => c.installed).length;
      notify(
        translate(stateRef.current.settings.locale, "app.cliUpdated", {
          count: installed,
        })
      );
    });

    const unlistenTray = listen<string>("tray-action", (event) => {
      if (event.payload === "new-chat") {
        setShowNewChatModal(true);
      } else if (
        event.payload === "analytics" ||
        event.payload === "analytics-today"
      ) {
        if (event.payload === "analytics-today") {
          setStatsDays(1);
        }
        setActiveTab("analytics");
      }
    });

    const unlistenChat = listen<ChatStreamEvent>("chat-stream", (event) => {
      const ev = event.payload;
      const curSnapshot = stateRef.current;
      const matchedEntry = Object.entries(curSnapshot.turnsByKey).find(
        ([, t]) => t.runId === ev.runId
      );
      const origTurnKey = matchedEntry ? matchedEntry[0] : null;
      const origTurn = matchedEntry ? matchedEntry[1] : null;

      setTurnsByKey((prev) => {
        const entry = Object.entries(prev).find(
          ([, t]) => t.runId === ev.runId
        );
        if (!entry) return prev;
        const [k, t] = entry;
        let updated: ActiveChatTurn = t;

        switch (ev.type) {
          case "started":
            updated = { ...t, commandPreview: ev.commandPreview };
            break;
          case "session_resolved":
            updated = { ...t, resolvedSessionId: ev.sessionId };
            break;
          case "text_delta":
            updated = { ...t, text: t.text + ev.text };
            break;
          case "text_replace":
            updated = { ...t, text: ev.text };
            break;
          case "thinking_delta":
            updated = { ...t, thinking: t.thinking + ev.text };
            break;
          case "tool_activity":
            updated = {
              ...t,
              tools: [...t.tools, { name: ev.name, detail: ev.detail }],
            };
            break;
          case "stderr_line":
            updated = { ...t, stderr: [...t.stderr, ev.line] };
            break;
          case "completed": {
            const resolvedSid = ev.sessionId ?? t.resolvedSessionId;
            updated = {
              ...t,
              resolvedSessionId: resolvedSid,
              status: ev.error ? "error" : "done",
              error: ev.error,
            };
            break;
          }
        }
        return { ...prev, [k]: updated };
      });

      if (ev.type === "completed") {
        if (curSnapshot.settings.notifyOnComplete && origTurn) {
          const cliLabel = SOURCE_META[origTurn.source].label;
          const body = ev.error
            ? translate(curSnapshot.settings.locale, "app.notifyError", {
                cli: cliLabel,
                err: ev.error.slice(0, 80),
              })
            : translate(curSnapshot.settings.locale, "app.notifyDone", {
                cli: cliLabel,
                prompt: origTurn.prompt.slice(0, 48),
              });
          void api.sendNotification("CliOrbit", body).catch(() => {});
        }

        if (!ev.error && ev.sessionId) {
          const sid = ev.sessionId;
          setTimeout(() => {
            void api
              .getSessionDetail(sid)
              .then((d) => {
                setTurnsByKey((prev) => {
                  const next = { ...prev };
                  for (const [k, t] of Object.entries(prev)) {
                    if (t.runId === ev.runId && t.status === "done") {
                      delete next[k];
                    }
                  }
                  return next;
                });
                const latest = stateRef.current;
                if (
                  latest.selectedKey === sid ||
                  (origTurnKey && latest.selectedKey === origTurnKey) ||
                  latest.selectedKey === `draft:${ev.runId}`
                ) {
                  setSelectedKey(sid);
                  setDetail(d);
                }
              })
              .catch(() => {});
          }, 550);
        }
      }
    });

    return () => {
      void unlistenSessions.then((fn) => fn());
      void unlistenClis.then((fn) => fn());
      void unlistenTray.then((fn) => fn());
      void unlistenChat.then((fn) => fn());
    };
  }, [loadSessions, loadStats, notify, refreshTraySummary]);

  useEffect(() => {
    void api.listWorkspaces(selectedSource).then(setWorkspaces);
  }, [selectedSource]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadSessions(selectedSource, selectedWorkspace, search, pinnedOnly);
    }, 140);
    return () => clearTimeout(timer);
  }, [selectedSource, selectedWorkspace, search, pinnedOnly, loadSessions]);

  useEffect(() => {
    if (activeTab === "analytics") {
      void loadStats(statsDays);
    }
  }, [activeTab, statsDays, loadStats]);

  useEffect(() => {
    setSelectedModel("");
    if (!selectedKey || selectedKey.startsWith("draft:")) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .getSessionDetail(selectedKey)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        console.error("Failed to load session detail:", err);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedKey]);

  const totalSessions = clis.reduce((acc, c) => acc + c.sessionCount, 0);

  return (
    <I18nProvider
      locale={settings.locale}
      onChangeLocale={(loc) =>
        setSettings((prev) => ({ ...prev, locale: loc }))
      }
    >
      <div className="relative flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <Sidebar
        activeTab={activeTab}
        clis={clis}
        workspaces={mergedWorkspaces}
        customOnlyWorkspaces={customOnlyWorkspaces}
        selectedSource={selectedSource}
        selectedWorkspace={selectedWorkspace}
        pinnedOnly={pinnedOnly}
        syncing={syncing}
        runningCount={runningTurns.length}
        totalSessions={totalSessions}
        onChangeTab={setActiveTab}
        onSelectSource={(src) => {
          setSelectedSource(src);
          setComposeTarget(null);
        }}
        onSelectWorkspace={(ws) => {
          setSelectedWorkspace(ws);
          setComposeTarget(null);
        }}
        onAddWorkspace={() => void handleAddWorkspace()}
        onRemoveWorkspace={handleRemoveWorkspace}
        onTogglePinnedOnly={setPinnedOnly}
        onSync={runSync}
        onOpenCliModal={() => setShowCliModal(true)}
        onOpenNewChat={() => setShowNewChatModal(true)}
        onOpenSettings={() => setShowSettingsModal(true)}
      />

      {activeTab === "sessions" ? (
        <>
          <SessionList
            width={settings.sessionListWidth}
            sessions={sessions}
            draftTurns={draftTurns}
            runningSessionIds={runningSessionIds}
            selectedKey={selectedKey}
            selectedSource={selectedSource}
            selectedWorkspace={selectedWorkspace}
            isComposingNew={composeTarget !== null}
            search={search}
            loading={loadingList}
            onSearchChange={setSearch}
            onSelect={(key) => {
              setComposeTarget(null);
              setSelectedKey(key);
            }}
            onQuickNewChat={handleQuickNewChat}
            onTogglePin={(id) => void handleTogglePin(id)}
            onDismissTurn={handleDismissTurn}
          />

          <ResizeHandle
            title={translate(settings.locale, "layout.resizeTooltip")}
            onDragStart={() => {
              sessionListDragStartRef.current = settings.sessionListWidth;
            }}
            onDragMove={(dx) => {
              const next = Math.round(
                Math.max(
                  200,
                  Math.min(540, sessionListDragStartRef.current + dx)
                )
              );
              setSettings((prev) =>
                prev.sessionListWidth === next
                  ? prev
                  : { ...prev, sessionListWidth: next }
              );
            }}
            onReset={() =>
              setSettings((prev) => ({ ...prev, sessionListWidth: 300 }))
            }
          />

          <ConversationView
            detail={detail}
            activeTurn={currentTurn}
            composeTarget={composeTarget}
            loading={loadingDetail}
            selectedModel={selectedModel}
            executionMode={executionMode}
            reasoningEffort={reasoningEffort}
            terminalApp={settings.terminalApp}
            promptTemplates={settings.promptTemplates}
            drawerWidth={settings.drawerWidth}
            drawerPreviewWidth={settings.drawerPreviewWidth}
            drawerTreeWidth={settings.drawerTreeWidth}
            onChangeDrawerWidth={(w) =>
              setSettings((prev) =>
                prev.drawerWidth === w ? prev : { ...prev, drawerWidth: w }
              )
            }
            onChangeDrawerPreviewWidth={(w) =>
              setSettings((prev) =>
                prev.drawerPreviewWidth === w
                  ? prev
                  : { ...prev, drawerPreviewWidth: w }
              )
            }
            onChangeDrawerTreeWidth={(w) =>
              setSettings((prev) =>
                prev.drawerTreeWidth === w
                  ? prev
                  : { ...prev, drawerTreeWidth: w }
              )
            }
            onChangeModel={setSelectedModel}
            onChangeMode={setExecutionMode}
            onChangeEffort={setReasoningEffort}
            onSendFollowUp={handleSendFollowUp}
            onStartComposedChat={handleStartComposedChat}
            onCancelTurn={(id) => void handleCancelTurn(id)}
            onRetryTurn={handleRetryTurn}
            onDismissTurn={handleDismissTurn}
            onTogglePin={(id) => void handleTogglePin(id)}
            onOpenNewChat={() => setShowNewChatModal(true)}
            onOpenHandoff={(sid) => void handleOpenHandoff(sid)}
            onNotify={notify}
          />
        </>
      ) : (
        <Suspense
          fallback={
            <main className="flex flex-1 items-center justify-center bg-zinc-950 text-xs text-zinc-500">
              {translate(settings.locale, "app.loadingStats")}
            </main>
          }
        >
          <StatsDashboard
            stats={stats}
            days={statsDays}
            loading={loadingStats}
            effectiveTheme={effectiveTheme}
            onChangeDays={setStatsDays}
          />
        </Suspense>
      )}

      {showCliModal && (
        <CliStatusModal
          clis={clis}
          scannedAt={lastCliScan}
          scanning={scanningClis}
          onRescan={() => void loadMetadata(selectedSource, true)}
          onClose={() => setShowCliModal(false)}
        />
      )}

      {showNewChatModal && (
        <NewChatModal
          clis={clis}
          workspaces={mergedWorkspaces}
          defaultSource={selectedSource}
          defaultWorkspace={selectedWorkspace}
          defaultExecutionMode={settings.defaultExecutionMode}
          onStart={({
            source,
            workspacePath,
            model,
            executionMode: mode,
            reasoningEffort: effort,
            prompt,
          }) => {
            setShowNewChatModal(false);
            void startChatTurn({
              source,
              nativeSessionId: null,
              targetSessionId: null,
              workspacePath: workspacePath || null,
              model,
              executionMode: mode,
              reasoningEffort: effort,
              prompt,
            });
          }}
          onClose={() => setShowNewChatModal(false)}
        />
      )}

      {handoffDraft && (
        <HandoffModal
          draft={handoffDraft}
          clis={clis}
          defaultExecutionMode={settings.defaultExecutionMode}
          onConfirm={({
            targetSource,
            workspacePath,
            model,
            executionMode: mode,
            reasoningEffort: effort,
            prompt,
          }) => {
            setHandoffDraft(null);
            void startChatTurn({
              source: targetSource,
              nativeSessionId: null,
              targetSessionId: null,
              workspacePath,
              model,
              executionMode: mode,
              reasoningEffort: effort,
              prompt,
            });
            notify(
              translate(stateRef.current.settings.locale, "app.handoffSent", {
                cli: SOURCE_META[targetSource].label,
              })
            );
          }}
          onClose={() => setHandoffDraft(null)}
        />
      )}

      {showSettingsModal && (
        <SettingsModal
          settings={settings}
          onChange={(next) => {
            setSettings(next);
            setExecutionMode(next.defaultExecutionMode);
          }}
          onClose={() => setShowSettingsModal(false)}
          onNotify={notify}
        />
      )}

      {statusBanner && (
        <div className="fixed right-4 bottom-4 z-40 rounded-lg border border-zinc-700 bg-zinc-900/95 px-3.5 py-2 text-xs text-zinc-200 shadow-xl">
          {statusBanner}
        </div>
      )}
      </div>
    </I18nProvider>
  );
}
