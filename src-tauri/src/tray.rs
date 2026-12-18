use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

pub const TRAY_ID: &str = "cli-orbit-tray";

pub fn setup_tray(
    app: &AppHandle,
    initial_today_tokens: u64,
    initial_today_cost: f64,
) -> tauri::Result<()> {
    let menu = build_tray_menu(app, 0, initial_today_tokens, initial_today_cost, "zh")?;
    let title = format_tray_title(0, initial_today_tokens, initial_today_cost);

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .title(title)
        .show_menu_on_left_click(false)
        .tooltip("CliOrbit — 本地 AI CLI 统一中枢")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => {
                show_main_window(app);
            }
            "tray-new-chat" => {
                show_main_window(app);
                let _ = app.emit("tray-action", "new-chat");
            }
            "tray-analytics" => {
                show_main_window(app);
                let _ = app.emit("tray-action", "analytics-today");
            }
            "tray-quit" => {
                if let Some(state) = app.try_state::<crate::AppState>() {
                    state.chat_manager.cancel_all();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

pub fn update_tray_status(
    app: &AppHandle,
    running_count: usize,
    today_tokens: u64,
    today_cost_usd: f64,
    locale: &str,
) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let title = format_tray_title(running_count, today_tokens, today_cost_usd);
        let _ = tray.set_title(Some(title));
        let tip = if locale == "en" {
            "CliOrbit — Unified Local AI CLI Hub"
        } else {
            "CliOrbit — 本地 AI CLI 统一中枢"
        };
        let _ = tray.set_tooltip(Some(tip));

        if let Ok(menu) =
            build_tray_menu(app, running_count, today_tokens, today_cost_usd, locale)
        {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn format_tray_title(running_count: usize, today_tokens: u64, today_cost_usd: f64) -> String {
    let quota = format!("{} · ${:.2}", format_short_tokens(today_tokens), today_cost_usd);
    if running_count > 0 {
        format!(" ●{running_count} | {quota}")
    } else {
        format!(" {quota}")
    }
}

fn build_tray_menu(
    app: &AppHandle,
    running_count: usize,
    today_tokens: u64,
    today_cost_usd: f64,
    locale: &str,
) -> tauri::Result<Menu<tauri::Wry>> {
    let is_en = locale == "en";
    let status_text = if is_en {
        format!(
            "Today: {} tok (~${:.2})",
            format_short_tokens(today_tokens),
            today_cost_usd
        )
    } else {
        format!(
            "今日消耗: {} tok (~${:.2})",
            format_short_tokens(today_tokens),
            today_cost_usd
        )
    };
    let running_text = if is_en {
        format!("Running tasks: {running_count}")
    } else {
        format!("并行运行任务: {running_count}")
    };
    let status_item = MenuItem::with_id(app, "tray-status", status_text, false, None::<&str>)?;
    let running_item = MenuItem::with_id(app, "tray-running", running_text, false, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let show_item = MenuItem::with_id(
        app,
        "tray-show",
        if is_en { "Open CliOrbit" } else { "打开 CliOrbit" },
        true,
        None::<&str>,
    )?;
    let new_chat_item = MenuItem::with_id(
        app,
        "tray-new-chat",
        if is_en { "New CLI Chat" } else { "新建 CLI 对话" },
        true,
        None::<&str>,
    )?;
    let analytics_item = MenuItem::with_id(
        app,
        "tray-analytics",
        if is_en {
            "Today's Token Analytics"
        } else {
            "查看今日 Token 统计"
        },
        true,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        "tray-quit",
        if is_en { "Quit CliOrbit" } else { "退出 CliOrbit" },
        true,
        None::<&str>,
    )?;

    Menu::with_items(
        app,
        &[
            &status_item,
            &running_item,
            &sep1,
            &show_item,
            &new_chat_item,
            &analytics_item,
            &sep2,
            &quit_item,
        ],
    )
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn format_short_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.2}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}
