use serde::Serialize;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use tauri::image::Image;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(not(target_os = "macos"))]
use tauri::PhysicalPosition;
use tauri::utils::config::WindowEffectsConfig;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::window::Effect;
#[cfg(target_os = "macos")]
use tauri::window::EffectState;
#[cfg(target_os = "macos")]
use tauri::LogicalPosition;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, Rect, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

pub const TRAY_ID: &str = "cli-orbit-tray";
pub const POPOVER_LABEL: &str = "tray-popover";
const POPOVER_WIDTH: f64 = 316.0;
const POPOVER_INITIAL_HEIGHT: f64 = 326.0;

static LAST_BLUR_HIDE_MS: AtomicI64 = AtomicI64::new(0);
static LAST_TRAY_RECT: Mutex<Option<Rect>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayDataPayload {
    pub running_count: usize,
    pub today_tokens: u64,
    pub today_cost_usd: f64,
    pub locale: String,
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .show_menu_on_left_click(false)
        .tooltip("CliOrbit")
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left | MouseButton::Right,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                toggle_popover(tray.app_handle(), rect);
            }
        });

    #[cfg(target_os = "macos")]
    {
        if let Ok(icon) = Image::from_bytes(include_bytes!("../icons/tray-icon.png")) {
            builder = builder.icon_templated(icon);
        } else if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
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
        let tip = if running_count > 0 {
            if locale == "en" {
                format!("CliOrbit — {running_count} running")
            } else {
                format!("CliOrbit — {running_count} 个任务运行中")
            }
        } else {
            "CliOrbit".to_string()
        };
        let _ = tray.set_tooltip(Some(tip));
    }

    if let Some(pop) = app.get_webview_window(POPOVER_LABEL) {
        if pop.is_visible().unwrap_or(false) {
            let _ = app.emit_to(
                POPOVER_LABEL,
                "tray-data-updated",
                TrayDataPayload {
                    running_count,
                    today_tokens,
                    today_cost_usd,
                    locale: locale.to_string(),
                },
            );
        }
    }
}

pub fn handle_tray_action(app: &AppHandle, action: &str) {
    hide_popover(app);
    match action {
        "show" => {
            show_main_window(app);
        }
        "new-chat" => {
            show_main_window(app);
            let _ = app.emit("tray-action", "new-chat");
        }
        "analytics-today" => {
            show_main_window(app);
            let _ = app.emit("tray-action", "analytics-today");
        }
        "quit" => {
            if let Some(state) = app.try_state::<crate::AppState>() {
                state.chat_manager.cancel_all();
                state.terminal_manager.close_all();
                state.updater_manager.cancel_background_update();
            }
            app.exit(0);
        }
        _ => {}
    }
}

pub fn hide_popover(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(POPOVER_LABEL) {
        let _ = win.hide();
    }
}

pub fn resize_popover(app: &AppHandle, height: f64) {
    let clamped = height.clamp(180.0, 500.0);
    if let Some(win) = app.get_webview_window(POPOVER_LABEL) {
        let _ = win.set_size(LogicalSize::new(POPOVER_WIDTH, clamped));
        if let Ok(guard) = LAST_TRAY_RECT.lock() {
            if let Some(rect) = *guard {
                position_popover_near_tray(&win, rect, clamped);
            }
        }
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        crate::apply_main_window_effects(&win);
        let _ = win.set_focus();
    }
}

fn ensure_popover_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    if let Some(win) = app.get_webview_window(POPOVER_LABEL) {
        return Ok(win);
    }

    let win_effects = {
        #[cfg(target_os = "macos")]
        {
            WindowEffectsConfig {
                effects: vec![Effect::LiquidGlassRegular, Effect::Popover],
                state: Some(EffectState::Active),
                radius: Some(16.0),
                color: None,
                interactive: false,
            }
        }
        #[cfg(target_os = "windows")]
        {
            WindowEffectsConfig {
                effects: vec![],
                state: None,
                radius: None,
                color: None,
                interactive: false,
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            WindowEffectsConfig {
                effects: vec![],
                state: None,
                radius: None,
                color: None,
                interactive: false,
            }
        }
    };

    let win = WebviewWindowBuilder::new(
        app,
        POPOVER_LABEL,
        WebviewUrl::App("index.html?view=tray".into()),
    )
    .title("CliOrbit Status")
    .inner_size(POPOVER_WIDTH, POPOVER_INITIAL_HEIGHT)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .closable(false)
    .decorations(false)
    .transparent(true)
    .background_color(tauri::window::Color(0, 0, 0, 0))
    .effects(win_effects)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .shadow(false)
    .build()?;

    let app_handle = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            LAST_BLUR_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::Relaxed);
            hide_popover(&app_handle);
        }
    });

    Ok(win)
}

fn toggle_popover(app: &AppHandle, rect: Rect) {
    let now_ms = chrono::Utc::now().timestamp_millis();
    // Avoid immediately reopening when the tray click itself just blurred & hid the popover
    let last_blur = LAST_BLUR_HIDE_MS.load(Ordering::Relaxed);
    if now_ms - last_blur < 220 {
        return;
    }

    let Ok(win) = ensure_popover_window(app) else {
        return;
    };

    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }

    if let Ok(mut guard) = LAST_TRAY_RECT.lock() {
        *guard = Some(rect);
    }
    let current_height = win
        .outer_size()
        .ok()
        .map(|s| s.height as f64 / win.scale_factor().unwrap_or(1.0))
        .unwrap_or(POPOVER_INITIAL_HEIGHT);
    position_popover_near_tray(&win, rect, current_height);

    let running_count = app
        .try_state::<crate::AppState>()
        .map(|s| s.chat_manager.active_count() + s.workflow_manager.active_count())
        .unwrap_or(0);
    let _ = app.emit_to(
        POPOVER_LABEL,
        "tray-data-updated",
        TrayDataPayload {
            running_count,
            today_tokens: 0,
            today_cost_usd: 0.0,
            locale: "zh".to_string(),
        },
    );

    let _ = win.show();
    let _ = win.set_focus();
}

fn find_monitor_for_rect(
    win: &tauri::WebviewWindow,
    rect: Rect,
) -> Option<(Monitor, f64, f64, f64, f64)> {
    let monitors = win.available_monitors().ok()?;
    if monitors.is_empty() {
        return None;
    }

    // Extract raw coordinates (tray-icon always emits Physical coordinates on macOS & Windows)
    let raw_rx = match rect.position {
        tauri::Position::Physical(p) => p.x as f64,
        tauri::Position::Logical(p) => p.x,
    };
    let raw_ry = match rect.position {
        tauri::Position::Physical(p) => p.y as f64,
        tauri::Position::Logical(p) => p.y,
    };
    let raw_rw = match rect.size {
        tauri::Size::Physical(s) => s.width as f64,
        tauri::Size::Logical(s) => s.width,
    };
    let raw_rh = match rect.size {
        tauri::Size::Physical(s) => s.height as f64,
        tauri::Size::Logical(s) => s.height,
    };

    let raw_cx = raw_rx + raw_rw / 2.0;
    let raw_cy = raw_ry + raw_rh / 2.0;

    // 1. Direct match in physical virtual-screen coordinates (exact on Windows & same-DPI macOS)
    if let Some(m) = monitors.iter().find(|m| {
        let pos = m.position();
        let size = m.size();
        let x0 = pos.x as f64;
        let y0 = pos.y as f64;
        let x1 = x0 + size.width as f64;
        let y1 = y0 + size.height as f64;
        raw_cx >= x0 && raw_cx < x1 && raw_cy >= y0 && raw_cy < y1
    }) {
        let s = m.scale_factor();
        return Some((m.clone(), raw_rx / s, raw_ry / s, raw_rw / s, raw_rh / s));
    }

    // 2. Fallback for mixed-DPI setups (e.g. macOS Retina + non-Retina): test each monitor's scale
    //    and prefer a screen where the icon sits near the top menu bar height.
    let mut best: Option<(Monitor, f64, f64, f64, f64, f64)> = None;
    for m in &monitors {
        let s = m.scale_factor();
        let lx = raw_rx / s;
        let ly = raw_ry / s;
        let lw = raw_rw / s;
        let lh = raw_rh / s;
        let lcx = lx + lw / 2.0;
        let lcy = ly + lh / 2.0;

        let mx = m.position().x as f64 / s;
        let my = m.position().y as f64 / s;
        let mw = m.size().width as f64 / s;
        let mh = m.size().height as f64 / s;

        if lcx >= mx && lcx < mx + mw && lcy >= my && lcy < my + mh {
            let menu_bar_score = (ly - my).abs();
            if best.as_ref().map(|b| menu_bar_score < b.5).unwrap_or(true) {
                best = Some((m.clone(), lx, ly, lw, lh, menu_bar_score));
            }
        }
    }
    if let Some((m, lx, ly, lw, lh, _)) = best {
        return Some((m, lx, ly, lw, lh));
    }

    // 3. Last resort: nearest monitor center in physical space
    monitors
        .into_iter()
        .min_by(|a, b| {
            let da = {
                let ax = a.position().x as f64 + a.size().width as f64 / 2.0;
                let ay = a.position().y as f64 + a.size().height as f64 / 2.0;
                (raw_cx - ax).powi(2) + (raw_cy - ay).powi(2)
            };
            let db = {
                let bx = b.position().x as f64 + b.size().width as f64 / 2.0;
                let by = b.position().y as f64 + b.size().height as f64 / 2.0;
                (raw_cx - bx).powi(2) + (raw_cy - by).powi(2)
            };
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|m| {
            let s = m.scale_factor();
            (m, raw_rx / s, raw_ry / s, raw_rw / s, raw_rh / s)
        })
}

fn position_popover_near_tray(win: &tauri::WebviewWindow, rect: Rect, logical_height: f64) {
    // Always resolve the monitor from the clicked tray icon rect — never `win.current_monitor()`,
    // which returns the monitor where the hidden popover window was last located.
    let Some((monitor, rx_l, ry_l, rw_l, rh_l)) = find_monitor_for_rect(win, rect) else {
        return;
    };

    let scale = monitor.scale_factor();
    let mx_l = monitor.position().x as f64 / scale;
    let my_l = monitor.position().y as f64 / scale;
    let mw_l = monitor.size().width as f64 / scale;
    let mh_l = monitor.size().height as f64 / scale;

    let margin = 6.0;
    let edge = 8.0;

    let mut x_l = rx_l + rw_l / 2.0 - POPOVER_WIDTH / 2.0;
    let mut y_l = ry_l + rh_l + margin;

    let min_x = mx_l + edge;
    let max_x = mx_l + mw_l - POPOVER_WIDTH - edge;
    let min_y = my_l + edge;
    let max_y = my_l + mh_l - logical_height - edge;

    if max_x >= min_x {
        x_l = x_l.clamp(min_x, max_x);
    }
    // On Windows bottom taskbar, place popover above the tray icon if it would overflow below
    if y_l > max_y {
        let above = ry_l - logical_height - margin;
        y_l = above.max(min_y);
    }

    #[cfg(target_os = "macos")]
    {
        // Use LogicalPosition on macOS because tao's PhysicalPosition divides by the window's
        // *previous* monitor scale factor, which breaks placement across mixed-DPI displays.
        let _ = win.set_position(LogicalPosition::new(x_l, y_l));
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = win.set_position(PhysicalPosition::new(
            (x_l * scale).round() as i32,
            (y_l * scale).round() as i32,
        ));
    }
}
