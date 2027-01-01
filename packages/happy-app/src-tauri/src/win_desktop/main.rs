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
use tauri::menu::{Menu, MenuItem};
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
    restart_service_safe, save_project_directory, stop_service_safe,
    Connection, ServiceActionResult, ServiceStatusSnapshot,
};
use single_instance::{signal_existing, wait_until_exited, InstanceSignal, SingleInstanceGuard};
use updater::{check_trusted_update, UpdateCheckResult};

const TRAY_ID: &str = "happy-desktop-tray";

struct DesktopState {
    install_dir: PathBuf,
    fallback_instance: Option<String>,
    allow_insecure_test_manifest: bool,
    quitting: AtomicBool,
    _instance_guard: Mutex<Option<SingleInstanceGuard>>,
    tray_status: Mutex<Option<MenuItem<tauri::Wry>>>,
    last_update: Mutex<Option<UpdateCheckResult>>,
    upgrading: tokio::sync::Mutex<()>,
    status: tokio::sync::Mutex<Option<ServiceStatusSnapshot>>,
    schedule_changed: tokio::sync::Notify,
    restarting: AtomicBool,
}

impl DesktopState {
    fn update_config(&self) -> ResolvedDesktopConfig {
        let mut cfg = self.resolved_config();
        if self.allow_insecure_test_manifest {
            let origin = "http://127.0.0.1:28694";
            cfg.trusted_update_origins = vec![origin.into()];
            cfg.update_manifest_url = format!("{origin}/release.json");
        }
        cfg
    }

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
    .title(format!("Happy 设置与诊断 ({})", cfg.instance_name))
    .inner_size(640.0, 616.0)
    .min_inner_size(490.0, 500.0)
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
    let setup = target_url.as_deref() == Some(cfg.setup_url.as_str());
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
        .inner_size(if setup { 720.0 } else { 1360.0 }, if setup { 650.0 } else { 860.0 })
        .min_inner_size(520.0, 500.0)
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
    let status_summary = match snap.connection {
        Connection::Unpaired => "未配对",
        Connection::Online => "已在线",
        Connection::Connecting if snap.restarting => "正在连接",
        Connection::Connecting if !snap.launcher_running => "服务未连接",
        Connection::Connecting if !snap.hosted_dot_error.is_empty() && snap.hosted_dot_error != "local_connecting" => "连接异常",
        Connection::Connecting => "正在连接",
    };
    let status_line = format!(
        "{} · {} · {} 个任务进行中",
        snap.config.instance_name, status_summary, snap.active_tasks.active_count
    );
    if let Ok(guard) = state.tray_status.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(&status_line);
        }
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = format!("Happy Desktop ({}) - {status_summary}", snap.config.instance_name);
        let _ = tray.set_tooltip(Some(&tip));
    }
}

// One serialized read feeds both surfaces. An idle tick never writes the same
// menu text again, and an older response cannot overwrite a recovered Dot.
async fn refresh_status(app: &AppHandle, st: &DesktopState, live: bool) -> ServiceStatusSnapshot {
    let mut previous = st.status.lock().await;
    let mut snap = collect_full_status(&st.install_dir, st.fallback_instance.as_deref(), live).await;
    snap.restarting = st.restarting.load(Ordering::SeqCst);
    if snap.restarting {
        snap.connection = Connection::Connecting;
    }
    let old = previous.as_ref();
    if !live {
        if let Some(last) = old.filter(|s| s.config.formal_web_url == snap.config.formal_web_url) {
            snap.remote_status_text.clone_from(&last.remote_status_text);
        }
    }
    if old != Some(&snap) {
        if old.map(|s| (s.connection, s.restarting)) != Some((snap.connection, snap.restarting)) {
            append_desktop_log(&st.install_dir, "INFO",
                &format!("Desktop state {:?}, restarting={}", snap.connection, snap.restarting));
        }
        if !old.is_some_and(|s| s.connection == snap.connection && s.restarting == snap.restarting
            && s.active_tasks.active_count == snap.active_tasks.active_count
            && s.launcher_running == snap.launcher_running && s.hosted_dot_error == snap.hosted_dot_error) {
            update_tray_display(app, st, &snap);
        }
        let _ = app.emit_to(CONTROL_WINDOW_LABEL, "desktop:status-updated", &snap);
        *previous = Some(snap.clone());
        st.schedule_changed.notify_one();
    }
    snap
}

async fn monitor_status(app: AppHandle) {
    let st = app.state::<DesktopState>();
    let mut attempts = 0;
    while !st.is_quitting() {
        let (seconds, watch) = {
            let status = st.status.lock().await;
            let Some(s) = status.as_ref() else { return };
            let recovering = s.restarting || (s.worker_running &&
                (!s.relay_connected || s.hosted_dot_error == "local_connecting" ||
                 (s.dot_enabled && s.hosted_dot_workspace_id.is_empty())));
            let watch = (s.connection == Connection::Online && s.dot_enabled).then(|| {
                (PathBuf::from(&s.config.state_dir).join("dot-status.json"), s.active_tasks.active_count)
            });
            (s.connection.poll_seconds(recovering, attempts), watch)
        };
        // Recalculate immediately when a command changes the snapshot, without
        // another HTTP request. Sleep after the last probe, avoiding catch-up bursts.
        tokio::select! {
            _ = st.schedule_changed.notified() => { attempts = 0; continue; }
            _ = tokio::time::sleep(Duration::from_secs(seconds)) => {}
            _ = async {
                if let Some((path, count)) = watch {
                    service::wait_for_task_change(&path, count).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
        let snap = refresh_status(&app, &st, false).await;
        if snap.connection == Connection::Connecting { attempts += 1; }
    }
}

async fn restart_and_refresh(app: &AppHandle, st: &DesktopState, force: bool) -> ServiceActionResult {
    st.restarting.store(true, Ordering::SeqCst);
    refresh_status(app, st, false).await;
    let result = restart_service_safe(&st.install_dir, st.fallback_instance.as_deref(), force).await;
    st.restarting.store(false, Ordering::SeqCst);
    refresh_status(app, st, false).await;
    result
}

// Opening the tray window or launching a second copy must also recover a stopped Worker.
fn open_happy(app: &AppHandle) {
    let app = app.clone();
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        show_and_focus_window(&app, MAIN_WINDOW_LABEL);
    }
    tauri::async_runtime::spawn(async move {
        let state = app.state::<DesktopState>();
        let instance = state.fallback_instance.as_deref();
        let result = ensure_launcher_started(&state.install_dir, instance).await;
        let snap = refresh_status(&app, &state, false).await;
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = ui.state::<DesktopState>();
            if result.ok && !snap.recommended_entry_url.is_empty() {
                if ui.get_webview_window(MAIN_WINDOW_LABEL).is_none() {
                    let _ = ensure_main_window(&ui, &state, Some(snap.recommended_entry_url), true);
                }
            } else {
                let _ = ensure_control_window(&ui, &state, true);
            }
        });
    });
}

// Reserved for the installer's per-instance maintenance signal.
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
        let instance = state.fallback_instance.as_deref();
        let mut res = stop_service_safe(&state.install_dir, instance, false, false).await;
        if res.requires_confirmation {
            // A newly opened control WebView may not have its event listeners yet.
            #[cfg(windows)]
            {
                use windows::core::{w, HSTRING};
                use windows::Win32::UI::WindowsAndMessaging::{
                    MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO,
                };
                let message = HSTRING::from(format!("{}\n\n仍要停止服务并退出 Happy 吗？", res.message));
                let answer = unsafe {
                    MessageBoxW(None, &message, w!("退出 Happy"), MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND)
                };
                if answer != IDYES { return; }
                res = stop_service_safe(&state.install_dir, instance, false, true).await;
            }
            #[cfg(not(windows))]
            return;
        }
        if !res.ok {
            let _ = ensure_control_window(&app_h, &state, true);
            let _ = app_h.emit_to(CONTROL_WINDOW_LABEL, "desktop:service-result", &res);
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
    Ok(refresh_status(&app, &state, live_probe.unwrap_or(false)).await)
}

#[tauri::command]
async fn start_local_service(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = ensure_launcher_started(&state.install_dir, state.fallback_instance.as_deref()).await;
    refresh_status(&app, &state, false).await;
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
    refresh_status(&app, &state, false).await;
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
    Ok(restart_and_refresh(&app, &state, force.unwrap_or(false)).await)
}

// Only the bundled control window can request removal. The helper outlives
// this executable and asks the instance listener to close it after preflight.
#[tauri::command]
async fn uninstall_local_client(
    webview: Webview,
    state: State<'_, DesktopState>,
    confirmed: bool,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let root = &state.install_dir;
    let script = root.join("scripts").join("uninstall.ps1");
    if !confirmed || !script.is_file() || state.resolved_config().runtime_mode != "windows" {
        return Err("请确认原生实例和安装目录，缺少卸载脚本时请原目录重装。".into());
    }
    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.current_dir(std::env::temp_dir())
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(script).args(["-Confirmed", "-ShowResult"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x00000010); // CREATE_NEW_CONSOLE
    }
    cmd.spawn().map_err(|e| format!("无法打开卸载窗口，请双击卸载命令。{e}"))?;
    Ok(())
}

#[tauri::command]
async fn repair_local_acl(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<ServiceActionResult, String> {
    require_trusted_control(&webview)?;
    let res = repair_permissions_safe(&state.install_dir).await;
    refresh_status(&app, &state, false).await;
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
    state: State<'_, DesktopState>,
) -> Result<UpdateCheckResult, String> {
    require_trusted_control(&webview)?;
    let cfg = state.update_config();
    let res = check_trusted_update(&cfg, state.allow_insecure_test_manifest).await;
    if let Ok(mut guard) = state.last_update.lock() {
        *guard = Some(res.clone());
    }
    append_desktop_log(
        &state.install_dir,
        "INFO",
        &format!("Trusted update check completed: status={} latest={:?}", res.status, res.latest_version),
    );
    Ok(res)
}

#[tauri::command]
async fn install_update(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
    build: u64,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let _guard = state.upgrading.try_lock().map_err(|_| "正在更新，请稍候。")?;
    let cfg = state.update_config();
    let update = state.last_update.lock().ok().and_then(|item| item.clone())
        .filter(|u| u.status == "update_available" && u.latest_build == Some(build))
        .ok_or("版本信息已变更，请重新检查更新。")?;
    let snap = refresh_status(&app, &state, false).await;
    if snap.restarting || snap.active_tasks.needs_confirmation() {
        return Err("请等待服务就绪、任务结束且执行会话休眠后再更新。".into());
    }
    let result = updater::install(&cfg, update, state.allow_insecure_test_manifest, |message| {
        let _ = app.emit_to(CONTROL_WINDOW_LABEL, "desktop:update-progress", message);
    }).await;
    if let Err(message) = &result {
        append_desktop_log(&state.install_dir, "WARN", &format!("Update rejected: {message}"));
    }
    result
}

#[tauri::command]
async fn open_main_entry(
    webview: Webview,
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<(), String> {
    require_trusted_control(&webview)?;
    let snap = refresh_status(&app, &state, false).await;
    if snap.recommended_entry_url.is_empty() {
        return Err("请先恢复本机服务。".into());
    }
    if snap.recommended_entry_mode == "formal_web" {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            if window.url().ok().is_some_and(|u| Some(u.origin().ascii_serialization()) == snap.config.formal_web_origin) {
                show_and_focus_window(&app, MAIN_WINDOW_LABEL);
                hide_window(&app, CONTROL_WINDOW_LABEL);
                return Ok(());
            }
        }
        let (reachable, message) = service::probe_formal_web_reachable(&snap.config).await;
        if !reachable { return Err(message); }
    }
    ensure_main_window(&app, &state, Some(snap.recommended_entry_url), true)?;
    hide_window(&app, CONTROL_WINDOW_LABEL);
    Ok(())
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
    if !res.ok {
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
        tray_status: Mutex::new(None),
        last_update: Mutex::new(None),
        upgrading: tokio::sync::Mutex::new(()),
        status: tokio::sync::Mutex::new(None),
        schedule_changed: tokio::sync::Notify::new(),
        restarting: AtomicBool::new(!no_auto_start_service),
    };

    let app = tauri::Builder::default()
        .manage(desktop_state)
        .invoke_handler(tauri::generate_handler![
            get_desktop_status,
            start_local_service,
            stop_local_service,
            restart_local_service,
            uninstall_local_client,
            repair_local_acl,
            select_and_save_project_dir,
            save_project_dir_manual,
            set_autostart_enabled,
            check_for_updates,
            install_update,
            open_main_entry,
            open_logs_directory,
            hide_to_tray,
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
            let open_main = MenuItem::with_id(app, "open_main", "打开 Happy", true, None::<&str>)?;
            let open_control = MenuItem::with_id(app, "open_control", "设置与诊断…", true, None::<&str>)?;
            let restart_svc = MenuItem::with_id(app, "restart_service", "重启服务", true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
            let quit_stop = MenuItem::with_id(app, "quit_and_stop", "退出 Happy", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&status_item, &open_main, &open_control, &restart_svc, &update_item, &quit_stop],
            )?;
            if let Ok(mut item) = state.tray_status.lock() {
                *item = Some(status_item);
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
                        open_happy(tray.app_handle());
                    }
                })
                .on_menu_event(|app_h, event| match event.id().as_ref() {
                    "open_main" => open_happy(app_h),
                    "open_control" => {
                        let st = app_h.state::<DesktopState>();
                        let _ = ensure_control_window(app_h, &st, true);
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let s = ah.state::<DesktopState>();
                            refresh_status(&ah, &s, false).await;
                        });
                    }
                    "restart_service" => {
                        let st = app_h.state::<DesktopState>();
                        let _ = ensure_control_window(app_h, &st, true);
                        let ah = app_h.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<DesktopState>();
                            if st.restarting.load(Ordering::SeqCst) { return; }
                            let res = restart_and_refresh(&ah, &st, false).await;
                            if res.requires_confirmation {
                                let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:confirm-action",
                                    serde_json::json!({ "action": "restart_service", "message": res.message }));
                            } else {
                                let _ = ah.emit_to(CONTROL_WINDOW_LABEL, "desktop:service-result", &res);
                            }
                        });
                    }
                    "check_update" => {
                        let st = app_h.state::<DesktopState>();
                        let _ = ensure_control_window(app_h, &st, true);
                        let _ = app_h.emit_to(CONTROL_WINDOW_LABEL, "desktop:trigger-update-check", ());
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
                            InstanceSignal::ShowMain => open_happy(&app_c),
                            InstanceSignal::ShowControl => {
                                let st = app_c.state::<DesktopState>();
                                let _ = ensure_control_window(&app_c, &st, true);
                                let ah = app_c.clone();
                                tauri::async_runtime::spawn(async move {
                                    let s = ah.state::<DesktopState>();
                                    refresh_status(&ah, &s, false).await;
                                });
                            }
                            InstanceSignal::QuitDesktop => {
                                trigger_quit_shell_only(&app_c);
                            }
                        });
                    });
                }
            }

            // Show progress on paired cold starts. The launcher still checks the identity.
            let profile = std::path::Path::new(&cfg.state_dir);
            let show_progress = !start_hidden && (open_control_initial ||
                (profile.join("owner.json").is_file() && profile.join("happy/access.key").is_file()));
            if show_progress {
                ensure_control_window(&handle, &state, true)?;
            }

            if let Some(number) = cfg.installed_build_number {
                let path = updater::setup_path(&cfg, number);
                if path.is_file() {
                    tauri::async_runtime::spawn(async move {
                        // Inno may still hold the file while starting the replacement desktop.
                        for _ in 0..30 {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                            if std::fs::remove_file(&path).is_ok() { break; }
                        }
                    });
                }
            }
            let boot_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                let st = boot_app.state::<DesktopState>();
                let start_failed = !no_auto_start_service &&
                    !ensure_launcher_started(&st.install_dir, st.fallback_instance.as_deref()).await.ok;
                st.restarting.store(false, Ordering::SeqCst);
                let snap = refresh_status(&boot_app, &st, false).await;
                let app_ui = boot_app.clone();
                let _ = boot_app.run_on_main_thread(move || {
                    if start_hidden || show_progress { return; }
                    let st_ui = app_ui.state::<DesktopState>();
                    if !start_failed && snap.recommended_entry_mode == "setup" {
                        // Pairing remains in the zero-privilege WebView.
                        let _ = ensure_main_window(&app_ui, &st_ui, Some(snap.recommended_entry_url), true);
                    } else {
                        let _ = ensure_control_window(&app_ui, &st_ui, true);
                    }
                });
                monitor_status(boot_app.clone()).await;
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
