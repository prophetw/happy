// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod config;
mod security;
mod service;
mod single_instance;
mod updater;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Webview, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use url::Url;

use autostart::{get_autostart_status, set_autostart, AutoStartStatus};
use config::{discover_install_dir, load_resolved_config, CliOptions, ResolvedDesktopConfig};
use security::{
    ensure_trusted_control_webview, evaluate_control_navigation, evaluate_main_navigation,
    redact_url_for_log, NavigationDecision, CONTROL_WINDOW_LABEL, MAIN_WINDOW_LABEL,
    PAIR_POPUP_WINDOW_LABEL,
};
use service::{
    append_desktop_log, collect_full_status, ensure_launcher_started, open_instance_logs_dir,
    open_url_in_system_browser, pick_local_directory_native, repair_permissions_safe,
    restart_service_safe, save_project_directory, start_service_explicit, stop_service_safe,
    ServiceActionResult, ServiceStatusSnapshot,
};
use single_instance::{signal_existing, wait_until_exited, InstanceSignal, SingleInstanceGuard};
use updater::{check_trusted_update, UpdateCheckResult};

const TRAY_ID: &str = "happy-desktop-tray";

struct TrayHandles {
    status_item: MenuItem<tauri::Wry>,
    tasks_item: MenuItem<tauri::Wry>,
    update_item: MenuItem<tauri::Wry>,
}

struct DesktopState {
    install_dir: PathBuf,
    fallback_instance: Option<String>,
    allow_insecure_test_manifest: bool,
    quitting: AtomicBool,
    _instance_guard: Mutex<Option<SingleInstanceGuard>>,
    tray_handles: Mutex<Option<TrayHandles>>,
    last_update: Mutex<Option<UpdateCheckResult>>,
    last_status: Mutex<Option<ServiceStatusSnapshot>>,
}

impl DesktopState {
    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn resolved_config(&self) -> ResolvedDesktopConfig {
        load_resolved_config(&self.install_dir, self.fallback_instance.as_deref())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryPickResult {
    cancelled: bool,
    selected_path: Option<String>,
}

fn require_trusted_control(webview: &Webview) -> Result<(), String> {
    let url = webview.url().map_err(|_| "INVALID_WEBVIEW_URL".to_string())?;
    ensure_trusted_control_webview(webview.label(), &url)
}

fn show_and_focus_window(app: &AppHandle, label: &str) {
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn hide_window(app: &AppHandle, label: &str) {
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.hide();
    }
}

fn ensure_control_window(app: &AppHandle, state: &DesktopState, show: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(CONTROL_WINDOW_LABEL) {
        if show {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
        return Ok(());
    }
    let cfg = state.resolved_config();
    let webview_dir = PathBuf::from(&cfg.webview_data_dir);
    let _ = std::fs::create_dir_all(&webview_dir);
    let install_dir = state.install_dir.clone();

    let builder = WebviewWindowBuilder::new(
        app,
        CONTROL_WINDOW_LABEL,
        WebviewUrl::App(PathBuf::from("control.html")),
    )
    .title(format!("Happy 本机状态与设置 ({})", cfg.instance_name))
    .inner_size(880.0, 860.0)
    .min_inner_size(640.0, 560.0)
    .resizable(true)
    .visible(show)
    .data_directory(webview_dir)
    .on_navigation(move |nav_url| {
        let allowed = evaluate_control_navigation(nav_url) == NavigationDecision::AllowInWebview;
        if !allowed {
            append_desktop_log(
                &install_dir,
                "WARN",
                &format!("Blocked non-local navigation in control window: {}", redact_url_for_log(nav_url)),
            );
        }
        allowed
    })
    .on_new_window(|_, _| NewWindowResponse::Deny);

    let win = builder
        .build()
        .map_err(|e| format!("无法创建本机控制窗口: {e}"))?;
    if show {
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

fn open_pair_popup_window(app: &AppHandle, cfg: &ResolvedDesktopConfig, url: Url) {
    if let Some(existing) = app.get_webview_window(PAIR_POPUP_WINDOW_LABEL) {
        let _ = existing.navigate(url);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return;
    }
    let formal_origin = cfg.formal_web_origin.clone();
    let local_port = cfg.port;
    let install_dir = PathBuf::from(&cfg.install_dir);
    let webview_dir = PathBuf::from(&cfg.webview_data_dir);
    let _ = std::fs::create_dir_all(&webview_dir);

    let _ = WebviewWindowBuilder::new(app, PAIR_POPUP_WINDOW_LABEL, WebviewUrl::External(url))
        .title(format!("Happy 账号确认 ({})", cfg.instance_name))
        .inner_size(980.0, 720.0)
        .min_inner_size(640.0, 480.0)
        .resizable(true)
        .data_directory(webview_dir)
        .on_navigation(move |nav_url| match evaluate_main_navigation(nav_url, formal_origin.as_deref(), local_port) {
            NavigationDecision::AllowInWebview => true,
            NavigationDecision::OpenInSystemBrowser => {
                let _ = open_url_in_system_browser(nav_url.as_str(), None);
                false
            }
            NavigationDecision::Block => {
                append_desktop_log(
                    &install_dir,
                    "WARN",
                    &format!("Blocked popup navigation: {}", redact_url_for_log(nav_url)),
                );
                false
            }
        })
        .on_new_window(|url, _| {
            let _ = open_url_in_system_browser(url.as_str(), None);
            NewWindowResponse::Deny
        })
        .build();
}

fn ensure_main_window(
    app: &AppHandle,
    state: &DesktopState,
    target_url: Option<String>,
    show: bool,
) -> Result<(), String> {
    let cfg = state.resolved_config();
    let webview_url = match target_url.as_deref() {
        Some(raw) if !raw.is_empty() => match Url::parse(raw) {
            Ok(parsed)
                if evaluate_main_navigation(&parsed, cfg.formal_web_origin.as_deref(), cfg.port)
                    == NavigationDecision::AllowInWebview =>
            {
                WebviewUrl::External(parsed)
            }
            _ => WebviewUrl::App(PathBuf::from("offline.html")),
        },
        _ => WebviewUrl::App(PathBuf::from("offline.html")),
    };

    if let Some(existing) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let WebviewUrl::External(ref u) = webview_url {
            let _ = existing.navigate(u.clone());
        } else if target_url.is_some() {
            if let Ok(offline_u) = Url::parse("http://tauri.localhost/offline.html") {
                let _ = existing.navigate(offline_u);
            }
        }
        if show {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
        }
        return Ok(());
    }

    let webview_dir = PathBuf::from(&cfg.webview_data_dir);
    let _ = std::fs::create_dir_all(&webview_dir);

    let nav_install_dir = state.install_dir.clone();
    let nav_fallback_inst = state.fallback_instance.clone();

    let popup_app = app.clone();
    let popup_install_dir = state.install_dir.clone();
    let popup_fallback_inst = state.fallback_instance.clone();

    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, webview_url)
        .title(format!("Happy ({})", cfg.instance_name))
        .inner_size(1360.0, 860.0)
        .min_inner_size(760.0, 520.0)
        .resizable(true)
        .visible(show)
        .data_directory(webview_dir)
        .on_navigation(move |nav_url| {
            let live_cfg = load_resolved_config(&nav_install_dir, nav_fallback_inst.as_deref());
            match evaluate_main_navigation(nav_url, live_cfg.formal_web_origin.as_deref(), live_cfg.port) {
                NavigationDecision::AllowInWebview => true,
                NavigationDecision::OpenInSystemBrowser => {
                    append_desktop_log(
                        &nav_install_dir,
                        "INFO",
                        &format!("Opening external HTTPS link in default browser: {}", redact_url_for_log(nav_url)),
                    );
                    let _ = open_url_in_system_browser(nav_url.as_str(), None);
                    false
                }
                NavigationDecision::Block => {
                    append_desktop_log(
                        &nav_install_dir,
                        "WARN",
                        &format!("Blocked disallowed navigation in main window: {}", redact_url_for_log(nav_url)),
                    );
                    false
                }
            }
        })
        .on_new_window(move |new_url, _| {
            let live_cfg = load_resolved_config(&popup_install_dir, popup_fallback_inst.as_deref());
            match evaluate_main_navigation(&new_url, live_cfg.formal_web_origin.as_deref(), live_cfg.port) {
                NavigationDecision::AllowInWebview => {
                    // Open same-origin formal Web popups (such as /setup pair confirmation) in a zero-privilege child window
                    // sharing the same WebView2 session, scheduled asynchronously to avoid WebView2 re-entrancy deadlocks.
                    let app_c = popup_app.clone();
                    let cfg_c = live_cfg.clone();
                    let u_c = new_url.clone();
                    let _ = popup_app.run_on_main_thread(move || {
                        open_pair_popup_window(&app_c, &cfg_c, u_c);
                    });
                }
                NavigationDecision::OpenInSystemBrowser => {
                    let _ = open_url_in_system_browser(new_url.as_str(), None);
                }
                NavigationDecision::Block => {
                    append_desktop_log(
                        &popup_install_dir,
                        "WARN",
                        &format!("Blocked disallowed new window URL: {}", redact_url_for_log(&new_url)),
                    );
                }
            }
            NewWindowResponse::Deny
        });

    let win = builder
        .build()
        .map_err(|e| format!("无法创建主窗口: {e}"))?;
    if show {
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(())
}

fn update_tray_display(app: &AppHandle, state: &DesktopState, snap: &ServiceStatusSnapshot) {
    let status_summary = if !snap.config.config_exists {
        "未安装实例"
    } else if snap.launcher_port_conflict {
        "端口冲突"
    } else if !snap.launcher_running {
        "服务已停止"
    } else if snap.worker_running && snap.relay_connected {
        "运行中 · 已在线"
    } else if snap.worker_running {
        "运行中 · 连接中"
    } else if snap.config.launcher_intent.worker_desired == "stopped" {
        "启动器运行 · Worker已手动停"
    } else if snap.paired {
        "启动器运行 · Worker未启动"
    } else {
        "待完成首次配对"
    };

    let task_summary = if snap.active_tasks.active_count > 0 {
        format!("活动任务：{} 个进行中（停服前将提示确认）", snap.active_tasks.active_count)
    } else {
        "活动任务：空闲（0 个进行中）".to_string()
    };

    let status_line = format!(
        "实例 {} · {} · {}",
        snap.config.instance_name,
        status_summary,
        if snap.remote_reachable { "站点在线" } else { "站点离线" }
    );

    if let Ok(guard) = state.tray_handles.lock() {
        if let Some(ref handles) = *guard {
            let _ = handles.status_item.set_text(&status_line);
            let _ = handles.tasks_item.set_text(&task_summary);
            if let Ok(upd_guard) = state.last_update.lock() {
                if let Some(ref upd) = *upd_guard {
                    if upd.status == "update_available" {
                        let ver = upd.latest_version.as_deref().unwrap_or("新版本");
                        let _ = handles.update_item.set_text(format!("发现新版本：{ver}（查看升级）"));
                    }
                }
            }
        }
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = format!("Happy Desktop ({}) - {status_summary}", snap.config.instance_name);
        let _ = tray.set_tooltip(Some(&tip));
    }
}

fn trigger_quit_shell_only(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    append_desktop_log(&state.install_dir, "INFO", "Quitting Desktop shell only (local services remain running)");
    state.quitting.store(true, Ordering::SeqCst);
    app.exit(0);
}

fn trigger_quit_and_stop(app: &AppHandle) {
    let app_h = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app_h.state::<DesktopState>();
        let res = stop_service_safe(&state.install_dir, state.fallback_instance.as_deref(), false, false).await;
        if res.requires_confirmation {
            let _ = app_h.run_on_main_thread({
                let app_c = app_h.clone();
                let res_c = res.clone();
                move || {
                    let st = app_c.state::<DesktopState>();
                    let _ = ensure_control_window(&app_c, &st, true);
                    let _ = app_c.emit_to(CONTROL_WINDOW_LABEL, "desktop:confirm-action", serde_json::json!({
                        "action": "quit_and_stop",
                        "message": res_c.message,
                        "activeTasks": res_c.active_tasks,
                    }));
                }
            });
            return;
        }
        append_desktop_log(&state.install_dir, "INFO", "Stopped local service and exiting Desktop shell");
        state.quitting.store(true, Ordering::SeqCst);
        app_h.exit(0);
    });
}

// ======================= Trusted Local-Only Commands =======================
// Every single command validates `require_trusted_control(&webview)` so remote webviews
// have ZERO path to invoke any privileged action, even on top of Tauri v2 capability isolation.

#[tauri::command]
async fn get_desktop_status(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    live_probe: Option<bool>,
) -> Result<ServiceStatusSnapshot, String> {
    require_trusted_control(&webview)?;
    let snap = collect_full_status(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        live_probe.unwrap_or(false),
    )
    .await;
    if let Ok(mut guard) = state.last_status.lock() {
        *guard = Some(snap.clone());
    }
    update_tray_display(&app, &state, &snap);
    Ok(snap)
}

#[tauri::command]
async fn start_local_service(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    start_worker: Option<bool>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = start_service_explicit(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        start_worker.unwrap_or(false),
    )
    .await;
    let snap = collect_full_status(&state.install_dir, state.fallback_instance.as_deref(), false).await;
    update_tray_display(&app, &state, &snap);
    Ok(res)
}

#[tauri::command]
async fn stop_local_service(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    worker_only: Option<bool>,
    force: Option<bool>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = stop_service_safe(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        worker_only.unwrap_or(false),
        force.unwrap_or(false),
    )
    .await;
    let snap = collect_full_status(&state.install_dir, state.fallback_instance.as_deref(), false).await;
    update_tray_display(&app, &state, &snap);
    Ok(res)
}

#[tauri::command]
async fn restart_local_service(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    force: Option<bool>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = restart_service_safe(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        force.unwrap_or(false),
    )
    .await;
    let snap = collect_full_status(&state.install_dir, state.fallback_instance.as_deref(), false).await;
    update_tray_display(&app, &state, &snap);
    Ok(res)
}

#[tauri::command]
async fn repair_local_acl(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = repair_permissions_safe(&state.install_dir).await;
    let snap = collect_full_status(&state.install_dir, state.fallback_instance.as_deref(), false).await;
    update_tray_display(&app, &state, &snap);
    Ok(res)
}

#[tauri::command]
async fn select_and_save_project_dir(
    webview: Webview,
    state: State<'_, DesktopState>,
) -> Result<DirectoryPickResult, String> {
    require_trusted_control(&webview)?;
    let cfg = state.resolved_config();
    let initial = if cfg.windows_project_dir.is_empty() {
        None
    } else {
        Some(cfg.windows_project_dir.clone())
    };
    let picked = tokio::task::spawn_blocking(move || pick_local_directory_native(initial.as_deref()))
        .await
        .map_err(|e| format!("目录选择器线程异常: {e}"))??;
    let Some(path) = picked else {
        return Ok(DirectoryPickResult {
            cancelled: true,
            selected_path: None,
        });
    };
    let saved = save_project_directory(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        &path.to_string_lossy(),
    )
    .await?;
    Ok(DirectoryPickResult {
        cancelled: false,
        selected_path: Some(saved),
    })
}

#[tauri::command]
async fn save_project_dir_manual(
    webview: Webview,
    state: State<'_, DesktopState>,
    path: String,
) -> Result<String, String> {
    require_trusted_control(&webview)?;
    save_project_directory(&state.install_dir, state.fallback_instance.as_deref(), &path).await
}

#[tauri::command]
async fn set_autostart_enabled(
    webview: Webview,
    state: State<'_, DesktopState>,
    enabled: bool,
) -> Result<AutoStartStatus, String> {
    require_trusted_control(&webview)?;
    let cfg = state.resolved_config();
    let status = set_autostart(&cfg.instance_name, &state.install_dir, enabled)?;
    append_desktop_log(
        &state.install_dir,
        "INFO",
        &format!("Autostart updated: enabled={} value={}", status.enabled, status.registry_value_name),
    );
    Ok(status)
}

#[tauri::command]
async fn check_for_updates(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<UpdateCheckResult, String> {
    require_trusted_control(&webview)?;
    let cfg = state.resolved_config();
    let res = check_trusted_update(&cfg, state.allow_insecure_test_manifest).await;
    if let Ok(mut guard) = state.last_update.lock() {
        *guard = Some(res.clone());
    }
    if let Ok(guard) = state.last_status.lock() {
        if let Some(ref snap) = *guard {
            update_tray_display(&app, &state, snap);
        }
    }
    append_desktop_log(
        &state.install_dir,
        "INFO",
        &format!("Trusted update check completed: status={} latest={:?}", res.status, res.latest_version),
    );
    Ok(res)
}

#[tauri::command]
async fn open_trusted_update_download(
    webview: Webview,
    state: State<'_, DesktopState>,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let dl_url = state
        .last_update
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|u| u.download_url.clone()))
        .ok_or_else(|| "尚未通过可信版本检查获取到下载链接".to_string())?;
    let cfg = state.resolved_config();
    let validated = security::validate_trusted_https_url(
        &dl_url,
        &cfg.trusted_update_origins,
        state.allow_insecure_test_manifest,
    )?;
    open_url_in_system_browser(
        validated.as_str(),
        if state.allow_insecure_test_manifest {
            validated.port_or_known_default()
        } else {
            None
        },
    )
}

#[tauri::command]
async fn open_main_entry(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    target: String,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let snap = collect_full_status(&state.install_dir, state.fallback_instance.as_deref(), false).await;
    let url = match target.as_str() {
        "formal" => {
            if snap.remote_reachable && !snap.config.formal_web_url.is_empty() {
                Some(snap.config.formal_web_url.clone())
            } else {
                None
            }
        }
        "setup" => {
            if snap.launcher_running {
                Some(snap.config.setup_url.clone())
            } else {
                None
            }
        }
        "console" => {
            if snap.launcher_running {
                Some(snap.config.console_url.clone())
            } else {
                None
            }
        }
        _ => {
            if snap.recommended_entry_url.is_empty() {
                None
            } else {
                Some(snap.recommended_entry_url.clone())
            }
        }
    };
    ensure_main_window(&app, &state, url, true)
}

#[tauri::command]
async fn open_in_browser(
    webview: Webview,
    state: State<'_, DesktopState>,
    target: String,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let cfg = state.resolved_config();
    match target.as_str() {
        "formal" => open_url_in_system_browser(&cfg.formal_web_url, None),
        "setup" => open_url_in_system_browser(&cfg.setup_url, Some(cfg.port)),
        "console" => open_url_in_system_browser(&cfg.console_url, Some(cfg.port)),
        _ => Err("UNSUPPORTED_TARGET".to_string()),
    }
}

#[tauri::command]
async fn open_logs_directory(
    webview: Webview,
    state: State<'_, DesktopState>,
) -> Result<String, String> {
    require_trusted_control(&webview)?;
    open_instance_logs_dir(&state.install_dir)
}

#[tauri::command]
async fn hide_to_tray(webview: Webview, app: AppHandle) -> Result<(), String> {
    require_trusted_control(&webview)?;
    hide_window(&app, MAIN_WINDOW_LABEL);
    hide_window(&app, CONTROL_WINDOW_LABEL);
    Ok(())
}

#[tauri::command]
async fn quit_desktop_only(webview: Webview, app: AppHandle) -> Result<(), String> {
    require_trusted_control(&webview)?;
    trigger_quit_shell_only(&app);
    Ok(())
}

#[tauri::command]
async fn quit_and_stop_service(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    force: Option<bool>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = stop_service_safe(
        &state.install_dir,
        state.fallback_instance.as_deref(),
        false,
        force.unwrap_or(false),
    )
    .await;
    if res.requires_confirmation {
        return Ok(res);
    }
    state.quitting.store(true, Ordering::SeqCst);
    let app_h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        app_h.exit(0);
    });
    Ok(res)
}

fn main() {
    let opts = CliOptions::parse_from_args(std::env::args());
    let install_dir = discover_install_dir(&opts);
    let resolved = load_resolved_config(&install_dir, opts.instance_name.as_deref());

    // 1. Headless inspection helper (redacted, zero secrets)
    if opts.print_resolved_config {
        let autostart = get_autostart_status(&resolved.instance_name, &install_dir);
        let payload = serde_json::json!({
            "ok": true,
            "config": resolved,
            "autostart": autostart,
        });
        println!("{}", serde_json::to_string_pretty(&payload).unwrap_or_default());
        return;
    }

    // 2. Clean autostart removal helper for uninstall.ps1
    if opts.disable_autostart {
        match set_autostart(&resolved.instance_name, &install_dir, false) {
            Ok(_) => std::process::exit(0),
            Err(e) => {
                eprintln!("disable-autostart failed: {e}");
                std::process::exit(1);
            }
        }
    }

    // 3. Graceful desktop-shell-only exit helper for in-place upgrade (install.ps1)
    if opts.quit_desktop {
        let signaled = signal_existing(&resolved.instance_key_hash, InstanceSignal::QuitDesktop);
        if signaled {
            let _ = wait_until_exited(&resolved.instance_key_hash, Duration::from_secs(6));
        }
        std::process::exit(0);
    }

    // 4. Per-InstallDir Single Instance enforcement (isolates QA / multi-instance, prevents duplicate launch)
    let guard = match SingleInstanceGuard::acquire(&resolved.instance_key_hash) {
        Ok(Some(g)) => g,
        Ok(None) => {
            let sig = if opts.open_control {
                InstanceSignal::ShowControl
            } else {
                InstanceSignal::ShowMain
            };
            let _ = signal_existing(&resolved.instance_key_hash, sig);
            return;
        }
        Err(err) => {
            append_desktop_log(&install_dir, "ERROR", &format!("Single-instance guard error: {err}"));
            return;
        }
    };

    append_desktop_log(
        &install_dir,
        "INFO",
        &format!(
            "Starting Happy Desktop v{} (instance={}, port={}, hidden={}, noAutoStart={})",
            config::DESKTOP_SHELL_VERSION,
            resolved.instance_name,
            resolved.port,
            opts.start_hidden,
            opts.no_auto_start_service
        ),
    );

    let start_hidden = opts.start_hidden;
    let open_control_initial = opts.open_control;
    let no_auto_start_service = opts.no_auto_start_service;

    let desktop_state = DesktopState {
        install_dir: install_dir.clone(),
        fallback_instance: opts.instance_name.clone(),
        allow_insecure_test_manifest: opts.allow_insecure_test_manifest,
        quitting: AtomicBool::new(false),
        _instance_guard: Mutex::new(Some(guard)),
        tray_handles: Mutex::new(None),
        last_update: Mutex::new(None),
        last_status: Mutex::new(None),
    };

    let app = tauri::Builder::default()
        .manage(desktop_state)
        .invoke_handler(tauri::generate_handler![
            get_desktop_status,
            start_local_service,
            stop_local_service,
            restart_local_service,
            repair_local_acl,
            select_and_save_project_dir,
            save_project_dir_manual,
            set_autostart_enabled,
            check_for_updates,
            open_trusted_update_download,
            open_main_entry,
            open_in_browser,
            open_logs_directory,
            hide_to_tray,
            quit_desktop_only,
            quit_and_stop_service,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let state = app.state::<DesktopState>();
            let cfg = state.resolved_config();

            // Build System Tray
            let status_item = MenuItem::with_id(
                app,
                "tray_status",
                format!("实例 {} · 正在检测…", cfg.instance_name),
                false,
                None::<&str>,
            )?;
            let tasks_item = MenuItem::with_id(
                app,
                "tray_tasks",
                "活动任务：检测中…",
                false,
                None::<&str>,
            )?;
            let open_main = MenuItem::with_id(app, "open_main", "打开 Happy", true, None::<&str>)?;
            let open_control = MenuItem::with_id(app, "open_control", "本机状态与设置", true, None::<&str>)?;
            let hide_bg = MenuItem::with_id(app, "hide_background", "后台运行（隐藏窗口）", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let start_svc = MenuItem::with_id(app, "start_service", "启动本机服务", true, None::<&str>)?;
            let restart_svc = MenuItem::with_id(app, "restart_service", "重启本机服务", true, None::<&str>)?;
            let stop_svc = MenuItem::with_id(app, "stop_service", "停止本机服务", true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "check_update", "检查版本更新", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_shell = MenuItem::with_id(
                app,
                "quit_shell_only",
                "仅退出桌面窗口（保留本机服务）",
                true,
                None::<&str>,
            )?;
            let quit_stop = MenuItem::with_id(
                app,
                "quit_and_stop",
                "退出并停止本机服务",
                true,
                None::<&str>,
            )?;

            let menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &tasks_item,
                    &sep1,
                    &open_main,
                    &open_control,
                    &hide_bg,
                    &PredefinedMenuItem::separator(app)?,
                    &start_svc,
                    &restart_svc,
                    &stop_svc,
                    &update_item,
                    &sep2,
                    &quit_shell,
                    &quit_stop,
                ],
            )?;

            if let Ok(mut th) = state.tray_handles.lock() {
                *th = Some(TrayHandles {
                    status_item,
                    tasks_item,
                    update_item,
                });
            }

            let tray_icon = Image::from_bytes(include_bytes!("../../icons/32x32.png"))
                .or_else(|_| {
                    app.default_window_icon()
                        .cloned()
                        .ok_or_else(|| tauri::Error::AssetNotFound("icon".into()))
                })?;

            TrayIconBuilder::with_id(TRAY_ID)
                .icon(tray_icon)
                .tooltip(format!("Happy Desktop ({})", cfg.instance_name))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app_h = tray.app_handle();
                        let st = app_h.state::<DesktopState>();
                        if app_h.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
                            show_and_focus_window(app_h, MAIN_WINDOW_LABEL);
                        } else {
                            let snap_url = st
                                .last_status
                                .lock()
                                .ok()
                                .and_then(|g| g.as_ref().map(|s| s.recommended_entry_url.clone()))
                                .filter(|s| !s.is_empty());
                            let _ = ensure_main_window(app_h, &st, snap_url, true);
                        }
                    }
                })
                .on_menu_event(|app_h, event| match event.id().as_ref() {
                    "open_main" => {
                        let st = app_h.state::<DesktopState>();
                        if app_h.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
                            show_and_focus_window(app_h, MAIN_WINDOW_LABEL);
                        } else {
                            let snap_url = st
                                .last_status
                                .lock()
                                .ok()
                                .and_then(|g| g.as_ref().map(|s| s.recommended_entry_url.clone()))
                                .filter(|s| !s.is_empty());
                            let _ = ensure_main_window(app_h, &st, snap_url, true);
                        }
                    }
                    "open_control" => {
                        let st = app_h.state::<DesktopState>();
                        let _ = ensure_control_window(app_h, &st, true);
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let s = ah.state::<DesktopState>();
                            let snap = collect_full_status(&s.install_dir, s.fallback_instance.as_deref(), false).await;
                            update_tray_display(&ah, &s, &snap);
                            let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
                        });
                    }
                    "hide_background" => {
                        hide_window(app_h, MAIN_WINDOW_LABEL);
                        hide_window(app_h, CONTROL_WINDOW_LABEL);
                    }
                    "start_service" => {
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<DesktopState>();
                            let _ = start_service_explicit(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                            let snap = collect_full_status(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                            update_tray_display(&ah, &st, &snap);
                            let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
                        });
                    }
                    "restart_service" => {
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<DesktopState>();
                            let res = restart_service_safe(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                            if res.requires_confirmation {
                                let _ = ah.run_on_main_thread({
                                    let ac = ah.clone();
                                    let rc = res.clone();
                                    move || {
                                        let s = ac.state::<DesktopState>();
                                        let _ = ensure_control_window(&ac, &s, true);
                                        let _ = ac.emit_to(CONTROL_WINDOW_LABEL, "desktop:confirm-action", serde_json::json!({
                                            "action": "restart_service",
                                            "message": rc.message,
                                            "activeTasks": rc.active_tasks,
                                        }));
                                    }
                                });
                            } else {
                                let snap = collect_full_status(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                                update_tray_display(&ah, &st, &snap);
                                let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
                            }
                        });
                    }
                    "stop_service" => {
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<DesktopState>();
                            let res = stop_service_safe(&st.install_dir, st.fallback_instance.as_deref(), false, false).await;
                            if res.requires_confirmation {
                                let _ = ah.run_on_main_thread({
                                    let ac = ah.clone();
                                    let rc = res.clone();
                                    move || {
                                        let s = ac.state::<DesktopState>();
                                        let _ = ensure_control_window(&ac, &s, true);
                                        let _ = ac.emit_to(CONTROL_WINDOW_LABEL, "desktop:confirm-action", serde_json::json!({
                                            "action": "stop_service",
                                            "message": rc.message,
                                            "activeTasks": rc.active_tasks,
                                        }));
                                    }
                                });
                            } else {
                                let snap = collect_full_status(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                                update_tray_display(&ah, &st, &snap);
                                let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
                            }
                        });
                    }
                    "check_update" => {
                        let st = app_h.state::<DesktopState>();
                        let _ = ensure_control_window(app_h, &st, true);
                        let _ = app_h.emit_to(CONTROL_WINDOW_LABEL, "desktop:trigger-update-check", ());
                    }
                    "quit_shell_only" => {
                        trigger_quit_shell_only(app_h);
                    }
                    "quit_and_stop" => {
                        trigger_quit_and_stop(app_h);
                    }
                    _ => {}
                })
                .build(app)?;

            // Start single-instance listener for second-launch focus and `--quit-desktop`
            if let Ok(guard_lock) = state._instance_guard.lock() {
                if let Some(ref guard) = *guard_lock {
                    let sig_app = handle.clone();
                    guard.start_listener(move |signal| {
                        let app_c = sig_app.clone();
                        let _ = sig_app.run_on_main_thread(move || match signal {
                            InstanceSignal::ShowMain => {
                                let st = app_c.state::<DesktopState>();
                                if app_c.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
                                    show_and_focus_window(&app_c, MAIN_WINDOW_LABEL);
                                } else {
                                    let snap_url = st
                                        .last_status
                                        .lock()
                                        .ok()
                                        .and_then(|g| g.as_ref().map(|s| s.recommended_entry_url.clone()))
                                        .filter(|s| !s.is_empty());
                                    let _ = ensure_main_window(&app_c, &st, snap_url, true);
                                }
                            }
                            InstanceSignal::ShowControl => {
                                let st = app_c.state::<DesktopState>();
                                let _ = ensure_control_window(&app_c, &st, true);
                                let ah = app_c.clone();
                                tauri::async_runtime::spawn(async move {
                                    let s = ah.state::<DesktopState>();
                                    let snap = collect_full_status(&s.install_dir, s.fallback_instance.as_deref(), false).await;
                                    update_tray_display(&ah, &s, &snap);
                                    let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
                                });
                            }
                            InstanceSignal::QuitDesktop => {
                                trigger_quit_shell_only(&app_c);
                            }
                        });
                    });
                }
            }

            // Create hidden control window upfront if `--open-control` was passed, or bootstrap async startup
            if open_control_initial {
                ensure_control_window(&handle, &state, !start_hidden)?;
            }

            let boot_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                let st = boot_app.state::<DesktopState>();
                if !no_auto_start_service {
                    let _ = ensure_launcher_started(&st.install_dir, st.fallback_instance.as_deref()).await;
                }
                let snap = collect_full_status(&st.install_dir, st.fallback_instance.as_deref(), false).await;
                if let Ok(mut g) = st.last_status.lock() {
                    *g = Some(snap.clone());
                }
                update_tray_display(&boot_app, &st, &snap);

                let entry_url = if snap.recommended_entry_url.is_empty() {
                    None
                } else {
                    Some(snap.recommended_entry_url.clone())
                };
                let is_offline_or_unready = entry_url.is_none();

                let app_ui = boot_app.clone();
                let _ = boot_app.run_on_main_thread(move || {
                    let st_ui = app_ui.state::<DesktopState>();
                    if start_hidden {
                        // Lazy-create WebView2 windows when starting hidden in tray (autostart):
                        // keeps idle tray memory minimal (~7 MiB private RAM, 0 WebView2 processes)
                        // until the user clicks the tray icon or launches Happy.
                        return;
                    }
                    if !open_control_initial {
                        let _ = ensure_main_window(&app_ui, &st_ui, entry_url, true);
                        // When offline or service unready, also show the trusted local control window for 1-click recovery
                        if is_offline_or_unready {
                            let _ = ensure_control_window(&app_ui, &st_ui, true);
                        }
                    } else {
                        let _ = ensure_control_window(&app_ui, &st_ui, true);
                    }
                });

                // Lightweight non-intrusive background version check on startup (trusted HTTPS only)
                let cfg_upd = st.resolved_config();
                let upd = check_trusted_update(&cfg_upd, st.allow_insecure_test_manifest).await;
                if let Ok(mut g) = st.last_update.lock() {
                    *g = Some(upd);
                }
                update_tray_display(&boot_app, &st, &snap);

                // Periodic tray status refresh (lightweight local probe every 15s)
                let mut interval = tokio::time::interval(Duration::from_secs(15));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let st_loop = boot_app.state::<DesktopState>();
                    if st_loop.is_quitting() {
                        break;
                    }
                    let latest = collect_full_status(&st_loop.install_dir, st_loop.fallback_instance.as_deref(), false).await;
                    if let Ok(mut g) = st_loop.last_status.lock() {
                        *g = Some(latest.clone());
                    }
                    update_tray_display(&boot_app, &st_loop, &latest);
                    let _ = boot_app.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &latest);
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let label = window.label();
                if label == MAIN_WINDOW_LABEL {
                    let st = window.app_handle().state::<DesktopState>();
                    if !st.is_quitting() {
                        // Closing main window hides to system tray; never quits Desktop or stops local Worker
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                // Closing `control` window releases its WebView2 renderer memory cleanly;
                // RunEvent::ExitRequested keeps the tray app running in the background.
            }
        })
        .build(tauri::generate_context!("tauri.win-desktop.conf.json"))
        .expect("error while building Happy Windows Desktop");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            let st = app_handle.state::<DesktopState>();
            if !st.is_quitting() {
                api.prevent_exit();
            }
        }
    });
}
