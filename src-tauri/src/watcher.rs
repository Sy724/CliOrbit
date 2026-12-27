use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use session_hub_core::{
    clear_cli_version_cache, discover_all_clis, invalidate_path_cache, watchable_bin_dirs,
    CliAdapter, DetectedCli,
};
use session_hub_indexer::SessionIndex;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// Holds active filesystem watchers so they stay alive for the lifetime of the app.
pub struct WatcherGuard {
    _session_debouncer: Option<Debouncer<notify::RecommendedWatcher>>,
    _cli_debouncer: Option<Debouncer<notify::RecommendedWatcher>>,
}

pub fn start_watchers(
    app: AppHandle,
    index: Arc<SessionIndex>,
    adapters: Vec<Arc<dyn CliAdapter>>,
    last_clis: Arc<Mutex<Vec<DetectedCli>>>,
) -> WatcherGuard {
    let session_debouncer = start_session_watcher(app.clone(), index.clone(), adapters.clone());
    let cli_debouncer = start_cli_watcher(app, index, last_clis);
    WatcherGuard {
        _session_debouncer: session_debouncer,
        _cli_debouncer: cli_debouncer,
    }
}

fn start_session_watcher(
    app: AppHandle,
    index: Arc<SessionIndex>,
    adapters: Vec<Arc<dyn CliAdapter>>,
) -> Option<Debouncer<notify::RecommendedWatcher>> {
    let mut watch_roots: Vec<PathBuf> = Vec::new();
    for adapter in &adapters {
        let mut all_dirs = vec![adapter.data_dir()];
        all_dirs.extend(adapter.extra_data_dirs());
        for root in all_dirs {
            if root.exists() {
                // Prefer watching targeted subdirectories where session transcripts live
                // to avoid excessive noise from unrelated cache/telemetry files.
                let candidates = [
                    root.join("projects"),
                    root.join("sessions"),
                    root.join("brain"),
                ];
                let mut added_sub = false;
                for c in candidates {
                    if c.is_dir() {
                        watch_roots.push(c);
                        added_sub = true;
                    }
                }
                if !added_sub {
                    watch_roots.push(root);
                }
            }
        }
    }

    if watch_roots.is_empty() {
        return None;
    }

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();

    let mut debouncer = match new_debouncer(
        Duration::from_millis(750),
        move |res: DebounceEventResult| {
            if let Ok(events) = res {
                let relevant = events.iter().any(|ev| {
                    let ext = ev
                        .path
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("");
                    matches!(ext, "jsonl" | "json" | "sqlite" | "db" | "wal")
                });
                if relevant {
                    let _ = tx.send(());
                }
            }
        },
    ) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[watcher] failed to initialize session FSEvents watcher: {e}");
            return None;
        }
    };

    for root in watch_roots {
        if let Err(e) = debouncer.watcher().watch(&root, RecursiveMode::Recursive) {
            eprintln!("[watcher] failed to watch {}: {e}", root.display());
        }
    }

    tauri::async_runtime::spawn(async move {
        while rx.recv().await.is_some() {
            // Drain any burst signals queued while syncing
            while rx.try_recv().is_ok() {}

            let idx = index.clone();
            let adp = adapters.clone();
            if let Ok(Ok(report)) =
                tokio::task::spawn_blocking(move || idx.sync_all(&adp)).await
            {
                if report.indexed_sessions > 0 || report.removed_sessions > 0 {
                    let _ = app.emit("sessions-updated", &report);
                }
            }
        }
    });

    Some(debouncer)
}

fn start_cli_watcher(
    app: AppHandle,
    index: Arc<SessionIndex>,
    last_clis: Arc<Mutex<Vec<DetectedCli>>>,
) -> Option<Debouncer<notify::RecommendedWatcher>> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();

    let bin_dirs = watchable_bin_dirs();
    let tx_fs = tx.clone();
    let mut debouncer = new_debouncer(
        Duration::from_secs(2),
        move |res: DebounceEventResult| {
            if res.is_ok() {
                let _ = tx_fs.send(());
            }
        },
    )
    .ok();

    if let Some(ref mut d) = debouncer {
        for dir in &bin_dirs {
            let _ = d.watcher().watch(dir, RecursiveMode::NonRecursive);
        }
    }

    // Check infrequently whether new bin directories (e.g. nvm/Homebrew/pipx) appeared
    // instead of unconditionally invalidating PATH cache and re-running shell probes every 45s.
    let tx_timer = tx.clone();
    let mut known_bin_dirs: HashSet<PathBuf> = bin_dirs.into_iter().collect();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(600));
        interval.tick().await; // skip immediate first tick
        loop {
            interval.tick().await;
            let current: HashSet<PathBuf> = watchable_bin_dirs().into_iter().collect();
            if current != known_bin_dirs {
                known_bin_dirs = current;
                let _ = tx_timer.send(());
            }
        }
    });

    tauri::async_runtime::spawn(async move {
        while rx.recv().await.is_some() {
            while rx.try_recv().is_ok() {}

            invalidate_path_cache().await;
            clear_cli_version_cache();
            let counts = index.counts_by_source().unwrap_or_default();
            let scan = discover_all_clis(&counts).await;

            let changed = {
                let mut guard = last_clis.lock().expect("cli snapshot mutex poisoned");
                if *guard != scan.clis {
                    *guard = scan.clis.clone();
                    true
                } else {
                    false
                }
            };

            if changed {
                let _ = app.emit("clis-updated", &scan);
            }
        }
    });

    debouncer
}
