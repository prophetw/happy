use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::autostart::{get_autostart_status, AutoStartStatus};
use crate::config::{load_resolved_config, ResolvedDesktopConfig};
use crate::security::{is_safe_external_browser_url, redact_sensitive_text, validate_project_directory};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTasksSnapshot {
    pub active_count: usize,
    pub dot_in_flight_count: usize,
    pub daemon_session_count: usize,
    pub details: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatusSnapshot {
    pub checked_at: String,
    pub config: ResolvedDesktopConfig,
    pub autostart: AutoStartStatus,
    pub launcher_running: bool,
    pub launcher_pid: Option<u32>,
    pub launcher_port_conflict: bool,
    pub launcher_conflict_detail: String,
    pub configured: bool,
    pub paired: bool,
    pub worker_running: bool,
    pub worker_pid: Option<u32>,
    pub relay_connected: bool,
    pub remote_reachable: bool,
    pub remote_status_text: String,
    pub acl_ok: bool,
    pub diagnosis_code: String,
    pub diagnosis_severity: String,
    pub diagnosis_title: String,
    pub diagnosis_detail: String,
    pub hosted_dot_workspace_id: String,
    pub hosted_dot_error: String,
    pub active_tasks: ActiveTasksSnapshot,
    pub recommended_entry_url: String,
    pub recommended_entry_mode: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceActionResult {
    pub ok: bool,
    pub code: String,
    pub message: String,
    pub requires_confirmation: bool,
    pub active_tasks: Option<ActiveTasksSnapshot>,
}

pub fn append_desktop_log(install_dir: &Path, level: &str, message: &str) {
    let logs_dir = install_dir.join("logs");
    if fs::create_dir_all(&logs_dir).is_err() {
        return;
    }
    let log_file = logs_dir.join("desktop.log");
    // Bound log file size (~2 MiB simple rotation to desktop.log.1) to protect low disk watermarks
    if let Ok(meta) = fs::metadata(&log_file) {
        if meta.len() > 2 * 1024 * 1024 {
            let backup = logs_dir.join("desktop.log.1");
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&log_file, &backup);
        }
    }
    let clean = redact_sensitive_text(message);
    let line = format!("[{}] [{}] {}\n", Utc::now().to_rfc3339(), level, clean);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_file) {
        let _ = f.write_all(line.as_bytes());
    }
}

pub fn build_http_client(ca_cert_path: &str, timeout: Duration) -> Result<Client, String> {
    let mut builder = Client::builder()
        .timeout(timeout)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    let ca_trimmed = ca_cert_path.trim();
    if !ca_trimmed.is_empty() && Path::new(ca_trimmed).is_file() {
        if let Ok(pem) = fs::read(ca_trimmed) {
            if let Ok(cert) = reqwest::Certificate::from_pem(&pem) {
                builder = builder.add_root_certificate(cert);
            }
        }
    }
    builder.build().map_err(|e| format!("http client init failed: {e}"))
}

/// Build an HTTPS client that allows system proxy for remote reachability checks while keeping no-redirect/CA rules.
pub fn build_remote_probe_client(ca_cert_path: &str, timeout: Duration) -> Result<Client, String> {
    let mut builder = Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::limited(3));
    let ca_trimmed = ca_cert_path.trim();
    if !ca_trimmed.is_empty() && Path::new(ca_trimmed).is_file() {
        if let Ok(pem) = fs::read(ca_trimmed) {
            if let Ok(cert) = reqwest::Certificate::from_pem(&pem) {
                builder = builder.add_root_certificate(cert);
            }
        }
    }
    builder.build().map_err(|e| format!("remote client init failed: {e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthResp {
    ok: Option<bool>,
    instance_name: Option<String>,
    install_dir: Option<String>,
    pid: Option<u32>,
}

fn paths_match_case_insensitive(a: &str, b: &str) -> bool {
    let na = a.trim().trim_end_matches(['\\', '/']).to_ascii_lowercase();
    let nb = b.trim().trim_end_matches(['\\', '/']).to_ascii_lowercase();
    na == nb
}

#[derive(Debug, Clone)]
pub enum LauncherHealth {
    HealthyThisInstance { pid: Option<u32> },
    PortConflictOtherInstance { detail: String },
    NotRunning,
}

pub async fn check_launcher_health(cfg: &ResolvedDesktopConfig) -> LauncherHealth {
    let Ok(client) = build_http_client(&cfg.ca_cert_path, Duration::from_millis(1600)) else {
        return LauncherHealth::NotRunning;
    };
    let url = format!("{}/api/local/health", cfg.local_origin);
    match client
        .get(&url)
        .header("X-Happy-Local", "1")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(body) = resp.json::<HealthResp>().await {
                if body.ok == Some(true) {
                    let same_inst = body
                        .instance_name
                        .as_deref()
                        .map(|n| n == cfg.instance_name)
                        .unwrap_or(false);
                    let same_dir = body
                        .install_dir
                        .as_deref()
                        .map(|d| paths_match_case_insensitive(d, &cfg.install_dir))
                        .unwrap_or(true);
                    if same_inst && same_dir {
                        return LauncherHealth::HealthyThisInstance { pid: body.pid };
                    }
                    let other_name = body.instance_name.unwrap_or_else(|| "unknown".to_string());
                    let other_dir = body.install_dir.unwrap_or_else(|| "<unknown>".to_string());
                    return LauncherHealth::PortConflictOtherInstance {
                        detail: format!(
                            "端口 {} 正被另一个 Happy 实例（{} @ {}）占用",
                            cfg.port, other_name, other_dir
                        ),
                    };
                }
            }
            LauncherHealth::PortConflictOtherInstance {
                detail: format!("本地端口 {} 已被其他非兼容服务占用", cfg.port),
            }
        }
        Ok(resp) => LauncherHealth::PortConflictOtherInstance {
            detail: format!("本地端口 {} 返回 HTTP {}", cfg.port, resp.status().as_u16()),
        },
        Err(_) => LauncherHealth::NotRunning,
    }
}

/// Inspect local state files and daemon HTTP `/list` to count active tasks accurately.
pub async fn detect_active_tasks(
    cfg: &ResolvedDesktopConfig,
    status_json: Option<&serde_json::Value>,
) -> ActiveTasksSnapshot {
    let mut dot_in_flight = 0usize;
    let mut daemon_sessions = 0usize;
    let mut details: Vec<String> = Vec::new();

    // 1. From launcher /api/local/status localHost.inFlightCount
    if let Some(st) = status_json {
        if let Some(n) = st
            .pointer("/localHost/inFlightCount")
            .and_then(|v| v.as_u64())
        {
            dot_in_flight = dot_in_flight.max(n as usize);
        }
    }

    // 2. Direct fallback read of <stateDir>/dot-status.json (works even if launcher is stopped)
    let state_dir = Path::new(&cfg.state_dir);
    let dot_status_path = state_dir.join("dot-status.json");
    if let Ok(raw) = fs::read_to_string(&dot_status_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let pid_alive = val
                .get("pid")
                .and_then(|v| v.as_u64())
                .map(|p| is_pid_alive(p as u32))
                .unwrap_or(false);
            if pid_alive {
                if let Some(obj) = val.get("executions").and_then(|v| v.as_object()) {
                    dot_in_flight = dot_in_flight.max(obj.len());
                }
            }
        }
    }
    if dot_in_flight > 0 {
        details.push(format!("本机 Dot 正在执行 {dot_in_flight} 个在途任务"));
    }

    // 3. Query local Happy daemon `/list` via daemon.state.json if alive
    let daemon_state_path = state_dir.join("happy").join("daemon.state.json");
    if let Ok(raw) = fs::read_to_string(&daemon_state_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let pid_ok = val
                .get("pid")
                .and_then(|v| v.as_u64())
                .map(|p| is_pid_alive(p as u32))
                .unwrap_or(false);
            let http_port = val
                .get("httpPort")
                .and_then(|v| v.as_u64())
                .filter(|p| *p >= 1024 && *p <= 65535);
            if pid_ok {
                if let Some(dport) = http_port {
                    if let Ok(client) = build_http_client(&cfg.ca_cert_path, Duration::from_millis(1200)) {
                        let url = format!("http://127.0.0.1:{dport}/list");
                        if let Ok(resp) = client.post(&url).send().await {
                            if resp.status().is_success() {
                                if let Ok(body) = resp.json::<serde_json::Value>().await {
                                    if let Some(arr) = body.get("children").and_then(|v| v.as_array()) {
                                        daemon_sessions = arr.len();
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if daemon_sessions > 0 {
        details.push(format!("本机 Worker 托管 {daemon_sessions} 个活动执行会话"));
    }

    let active_count = dot_in_flight.max(daemon_sessions);
    ActiveTasksSnapshot {
        active_count,
        dot_in_flight_count: dot_in_flight,
        daemon_session_count: daemon_sessions,
        details,
    }
}

#[cfg(windows)]
pub fn is_pid_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid == 0 {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut code: u32 = 0;
                let ok = GetExitCodeProcess(handle, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
                let _ = CloseHandle(handle);
                ok
            }
            Err(_) => false,
        }
    }
}

#[cfg(not(windows))]
pub fn is_pid_alive(_pid: u32) -> bool {
    false
}

/// Probe remote formal Web URL reachability cleanly (without exposing secrets or hanging offline).
pub async fn probe_formal_web_reachable(cfg: &ResolvedDesktopConfig) -> (bool, String) {
    if cfg.formal_web_url.is_empty() {
        return (false, "未配置正式 Happy Web 地址".to_string());
    }
    let Ok(client) = build_remote_probe_client(&cfg.ca_cert_path, Duration::from_millis(3200)) else {
        return (false, "无法初始化网络探测器".to_string());
    };
    match client.get(&cfg.formal_web_url).send().await {
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() || status.is_redirection() {
                (true, format!("正式站点在线（HTTP {}）", status.as_u16()))
            } else {
                (false, format!("正式站点返回异常状态 HTTP {}", status.as_u16()))
            }
        }
        Err(err) => {
            if err.is_timeout() {
                (false, "连接正式站点超时（当前可能离线或网络受限）".to_string())
            } else if err.is_connect() {
                (false, "无法连接到正式站点（网络离线或目标不可达）".to_string())
            } else {
                (false, "正式站点暂不可达（网络/TLS 异常）".to_string())
            }
        }
    }
}

pub async fn collect_full_status(
    install_dir: &Path,
    fallback_instance: Option<&str>,
    live_probe: bool,
) -> ServiceStatusSnapshot {
    let cfg = load_resolved_config(install_dir, fallback_instance);
    let autostart = get_autostart_status(&cfg.instance_name, install_dir);
    let health = check_launcher_health(&cfg).await;

    let (launcher_running, launcher_pid, launcher_port_conflict, launcher_conflict_detail) = match health {
        LauncherHealth::HealthyThisInstance { pid } => (true, pid, false, String::new()),
        LauncherHealth::PortConflictOtherInstance { detail } => (false, None, true, detail),
        LauncherHealth::NotRunning => (false, None, false, String::new()),
    };

    let mut status_json: Option<serde_json::Value> = None;
    if launcher_running {
        if let Ok(client) = build_http_client(&cfg.ca_cert_path, Duration::from_secs(if live_probe { 18 } else { 5 })) {
            let url = format!(
                "{}/api/local/status?probe={}",
                cfg.local_origin,
                if live_probe { "1" } else { "0" }
            );
            if let Ok(resp) = client.get(&url).header("X-Happy-Local", "1").send().await {
                if resp.status().is_success() {
                    status_json = resp.json::<serde_json::Value>().await.ok();
                }
            }
        }
    }

    let (remote_reachable, remote_status_text) = probe_formal_web_reachable(&cfg).await;
    let active_tasks = detect_active_tasks(&cfg, status_json.as_ref()).await;

    let configured = status_json
        .as_ref()
        .and_then(|v| v.get("configured"))
        .and_then(|v| v.as_bool())
        .unwrap_or(cfg.setup_completed);

    let paired = status_json
        .as_ref()
        .and_then(|v| v.pointer("/worker/status/paired"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let worker_running = status_json
        .as_ref()
        .and_then(|v| v.pointer("/worker/status/workerProcess/running"))
        .and_then(|v| v.as_bool())
        .unwrap_or_else(|| read_worker_pid_alive(&cfg).is_some());

    let worker_pid = status_json
        .as_ref()
        .and_then(|v| v.pointer("/worker/status/workerProcess/pid"))
        .and_then(|v| v.as_u64())
        .map(|p| p as u32)
        .or_else(|| read_worker_pid_alive(&cfg));

    let relay_connected = status_json
        .as_ref()
        .and_then(|v| v.pointer("/worker/status/relayConnection/connected"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let acl_ok = status_json
        .as_ref()
        .and_then(|v| v.pointer("/worker/status/aclStatus/ok"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let hosted_dot_workspace_id = status_json
        .as_ref()
        .and_then(|v| v.pointer("/localHost/workspaceId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let hosted_dot_error = status_json
        .as_ref()
        .and_then(|v| v.pointer("/localHost/error"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let (diagnosis_code, diagnosis_severity, diagnosis_title, diagnosis_detail) = if !cfg.config_exists {
        (
            "not_installed".to_string(),
            "error".to_string(),
            "未检测到 Happy 实例配置".to_string(),
            format!("目录 {} 缺少 config.json，请先运行安装程序或检查 --install-dir 参数。", cfg.install_dir),
        )
    } else if launcher_port_conflict {
        (
            "port_conflict".to_string(),
            "error".to_string(),
            "本地启动器端口冲突".to_string(),
            launcher_conflict_detail.clone(),
        )
    } else if !launcher_running {
        (
            "launcher_stopped".to_string(),
            "warn".to_string(),
            "本机启动器未运行".to_string(),
            "点击「启动本机服务」即可无黑框恢复运行，无需重新安装。".to_string(),
        )
    } else if let Some(diag) = status_json.as_ref().and_then(|v| v.get("stateDiagnosis")) {
        (
            diag.get("code").and_then(|v| v.as_str()).unwrap_or("unknown").to_string(),
            diag.get("severity").and_then(|v| v.as_str()).unwrap_or("warn").to_string(),
            diag.get("title").and_then(|v| v.as_str()).unwrap_or("状态未知").to_string(),
            diag.get("detail").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        )
    } else {
        (
            "running".to_string(),
            "ok".to_string(),
            "本机启动器运行中".to_string(),
            String::new(),
        )
    };

    let (recommended_entry_mode, recommended_entry_url) = if !cfg.config_exists || launcher_port_conflict {
        ("offline".to_string(), String::new())
    } else if configured {
        if remote_reachable && !cfg.formal_web_url.is_empty() {
            ("formal_web".to_string(), cfg.formal_web_url.clone())
        } else {
            ("offline".to_string(), String::new())
        }
    } else if launcher_running {
        ("setup".to_string(), cfg.setup_url.clone())
    } else {
        ("offline".to_string(), String::new())
    };

    ServiceStatusSnapshot {
        checked_at: Utc::now().to_rfc3339(),
        config: cfg,
        autostart,
        launcher_running,
        launcher_pid,
        launcher_port_conflict,
        launcher_conflict_detail,
        configured,
        paired,
        worker_running,
        worker_pid,
        relay_connected,
        remote_reachable,
        remote_status_text,
        acl_ok,
        diagnosis_code,
        diagnosis_severity,
        diagnosis_title,
        diagnosis_detail,
        hosted_dot_workspace_id,
        hosted_dot_error,
        active_tasks,
        recommended_entry_url,
        recommended_entry_mode,
    }
}

fn read_worker_pid_alive(cfg: &ResolvedDesktopConfig) -> Option<u32> {
    let pid_file = Path::new(&cfg.state_dir).join("worker.pid");
    let raw = fs::read_to_string(pid_file).ok()?;
    let pid = raw.trim().parse::<u32>().ok()?;
    if is_pid_alive(pid) {
        Some(pid)
    } else {
        None
    }
}

/// Run an existing Happy PowerShell lifecycle script hidden (zero console flash).
/// Strictly allowlisted to script filenames directly under `<InstallDir>\scripts\`.
fn run_instance_script(install_dir: &Path, script_name: &str, extra_args: &[&str]) -> Result<String, String> {
    if !matches!(script_name, "start.ps1" | "stop.ps1" | "restart.ps1" | "repair.ps1" | "status.ps1") {
        return Err("DISALLOWED_SCRIPT".to_string());
    }
    let script_path = install_dir.join("scripts").join(script_name);
    if !script_path.is_file() {
        return Err(format!("找不到实例脚本: {}", script_path.display()));
    }
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]);
    cmd.arg(&script_path);
    cmd.arg("-InstallDir");
    cmd.arg(install_dir);
    for a in extra_args {
        cmd.arg(a);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("执行 {script_name} 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let combined = if stderr.is_empty() {
        stdout
    } else if stdout.is_empty() {
        stderr
    } else {
        format!("{stdout} | {stderr}")
    };
    let clean = redact_sensitive_text(&combined);
    if out.status.success() {
        Ok(clean)
    } else {
        Err(if clean.is_empty() {
            format!("{script_name} 退出码 {:?}", out.status.code())
        } else {
            clean.chars().take(600).collect()
        })
    }
}

/// Idempotent startup helper:
/// - If THIS instance's launcher is already healthy, does NOTHING (never duplicate-starts Worker!).
/// - Otherwise invokes existing `scripts/start.ps1` without `-OpenBrowser` / `-StartWorker`,
///   so explicit `workerDesired == "stopped"` in `launcher-state.json` is strictly respected.
pub async fn ensure_launcher_started(install_dir: &Path, fallback_instance: Option<&str>) -> ServiceActionResult {
    let cfg = load_resolved_config(install_dir, fallback_instance);
    if !cfg.config_exists {
        return ServiceActionResult {
            ok: false,
            code: "CONFIG_MISSING".to_string(),
            message: "当前实例尚未完成安装（缺少 config.json）。".to_string(),
            requires_confirmation: false,
            active_tasks: None,
        };
    }
    match check_launcher_health(&cfg).await {
        LauncherHealth::HealthyThisInstance { pid } => {
            append_desktop_log(
                install_dir,
                "INFO",
                &format!("Launcher already healthy (pid={pid:?}); skipping duplicate start"),
            );
            return ServiceActionResult {
                ok: true,
                code: "ALREADY_RUNNING".to_string(),
                message: "本机服务已在运行，已直接复用（未重复启动 Worker）。".to_string(),
                requires_confirmation: false,
                active_tasks: None,
            };
        }
        LauncherHealth::PortConflictOtherInstance { detail } => {
            append_desktop_log(install_dir, "WARN", &format!("Launcher port conflict: {detail}"));
            return ServiceActionResult {
                ok: false,
                code: "PORT_CONFLICT".to_string(),
                message: detail,
                requires_confirmation: false,
                active_tasks: None,
            };
        }
        LauncherHealth::NotRunning => {}
    }

    let dir = install_dir.to_path_buf();
    let res = tokio::task::spawn_blocking(move || run_instance_script(&dir, "start.ps1", &[]))
        .await
        .map_err(|e| format!("task join error: {e}"))
        .and_then(|r| r);

    match res {
        Ok(msg) => {
            append_desktop_log(install_dir, "INFO", &format!("start.ps1 succeeded: {msg}"));
            ServiceActionResult {
                ok: true,
                code: "STARTED".to_string(),
                message: if msg.is_empty() {
                    "本机服务已启动。".to_string()
                } else {
                    msg
                },
                requires_confirmation: false,
                active_tasks: None,
            }
        }
        Err(err) => {
            append_desktop_log(install_dir, "ERROR", &format!("start.ps1 failed: {err}"));
            ServiceActionResult {
                ok: false,
                code: "START_FAILED".to_string(),
                message: err,
                requires_confirmation: false,
                active_tasks: None,
            }
        }
    }
}

pub async fn start_service_explicit(
    install_dir: &Path,
    fallback_instance: Option<&str>,
    start_worker: bool,
) -> ServiceActionResult {
    let cfg = load_resolved_config(install_dir, fallback_instance);
    if !cfg.config_exists {
        return ServiceActionResult {
            ok: false,
            code: "CONFIG_MISSING".to_string(),
            message: "缺少 config.json，无法启动服务。".to_string(),
            requires_confirmation: false,
            active_tasks: None,
        };
    }

    // If launcher is already running and user explicitly asks to start Worker, call existing local API directly (idempotent)
    if start_worker {
        if let LauncherHealth::HealthyThisInstance { .. } = check_launcher_health(&cfg).await {
            if let Ok(client) = build_http_client(&cfg.ca_cert_path, Duration::from_secs(25)) {
                let url = format!("{}/api/local/worker/start", cfg.local_origin);
                match client
                    .post(&url)
                    .header("Origin", &cfg.local_origin)
                    .header("X-Happy-Local", "1")
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        let out = resp
                            .json::<serde_json::Value>()
                            .await
                            .ok()
                            .and_then(|v| v.get("output").and_then(|x| x.as_str()).map(|s| s.to_string()))
                            .unwrap_or_else(|| "Worker 已就绪".to_string());
                        append_desktop_log(install_dir, "INFO", &format!("worker/start ok: {out}"));
                        return ServiceActionResult {
                            ok: true,
                            code: "WORKER_STARTED".to_string(),
                            message: format!("本机 Worker 启动成功：{out}"),
                            requires_confirmation: false,
                            active_tasks: None,
                        };
                    }
                    Ok(resp) => {
                        let err_text = resp.text().await.unwrap_or_default();
                        let clean = redact_sensitive_text(&err_text);
                        return ServiceActionResult {
                            ok: false,
                            code: "WORKER_START_FAILED".to_string(),
                            message: format!("启动 Worker 失败：{clean}"),
                            requires_confirmation: false,
                            active_tasks: None,
                        };
                    }
                    Err(e) => {
                        return ServiceActionResult {
                            ok: false,
                            code: "WORKER_START_FAILED".to_string(),
                            message: format!("调用本机启动器失败：{e}"),
                            requires_confirmation: false,
                            active_tasks: None,
                        };
                    }
                }
            }
        }
    }

    let dir = install_dir.to_path_buf();
    let res = tokio::task::spawn_blocking(move || {
        if start_worker {
            run_instance_script(&dir, "start.ps1", &["-StartWorker"])
        } else {
            run_instance_script(&dir, "start.ps1", &[])
        }
    })
    .await
    .map_err(|e| format!("task join error: {e}"))
    .and_then(|r| r);

    match res {
        Ok(msg) => {
            append_desktop_log(install_dir, "INFO", &format!("explicit start ok: {msg}"));
            ServiceActionResult {
                ok: true,
                code: "STARTED".to_string(),
                message: if msg.is_empty() {
                    "本机服务已启动。".to_string()
                } else {
                    msg
                },
                requires_confirmation: false,
                active_tasks: None,
            }
        }
        Err(err) => {
            append_desktop_log(install_dir, "ERROR", &format!("explicit start failed: {err}"));
            ServiceActionResult {
                ok: false,
                code: "START_FAILED".to_string(),
                message: err,
                requires_confirmation: false,
                active_tasks: None,
            }
        }
    }
}

pub async fn stop_service_safe(
    install_dir: &Path,
    fallback_instance: Option<&str>,
    worker_only: bool,
    force_despite_active_tasks: bool,
) -> ServiceActionResult {
    let cfg = load_resolved_config(install_dir, fallback_instance);
    let active = detect_active_tasks(&cfg, None).await;
    if active.active_count > 0 && !force_despite_active_tasks {
        append_desktop_log(
            install_dir,
            "WARN",
            &format!(
                "Blocked unconfirmed stop because {} active task(s) are running",
                active.active_count
            ),
        );
        return ServiceActionResult {
            ok: false,
            code: "ACTIVE_TASKS_RUNNING".to_string(),
            message: format!(
                "检测到 {} 个进行中的任务（{}）。已暂停停止本机服务以保护在途任务；请待完成或明确二次确认后再停止。",
                active.active_count,
                active.details.join("；")
            ),
            requires_confirmation: true,
            active_tasks: Some(active),
        };
    }

    let dir = install_dir.to_path_buf();
    let res = tokio::task::spawn_blocking(move || {
        if worker_only {
            run_instance_script(&dir, "stop.ps1", &["-WorkerOnly"])
        } else {
            run_instance_script(&dir, "stop.ps1", &[])
        }
    })
    .await
    .map_err(|e| format!("task join error: {e}"))
    .and_then(|r| r);

    match res {
        Ok(msg) => {
            append_desktop_log(install_dir, "INFO", &format!("stop.ps1 succeeded: {msg}"));
            ServiceActionResult {
                ok: true,
                code: "STOPPED".to_string(),
                message: if worker_only {
                    "已优雅停止本机 Worker（已记录显式停止状态）。".to_string()
                } else {
                    "已优雅停止本机启动器与 Worker（已记录显式停止状态）。".to_string()
                },
                requires_confirmation: false,
                active_tasks: Some(active),
            }
        }
        Err(err) => {
            append_desktop_log(install_dir, "ERROR", &format!("stop.ps1 failed: {err}"));
            ServiceActionResult {
                ok: false,
                code: "STOP_FAILED".to_string(),
                message: err,
                requires_confirmation: false,
                active_tasks: Some(active),
            }
        }
    }
}

pub async fn restart_service_safe(
    install_dir: &Path,
    fallback_instance: Option<&str>,
    force_despite_active_tasks: bool,
) -> ServiceActionResult {
    let cfg = load_resolved_config(install_dir, fallback_instance);
    let active = detect_active_tasks(&cfg, None).await;
    if active.active_count > 0 && !force_despite_active_tasks {
        return ServiceActionResult {
            ok: false,
            code: "ACTIVE_TASKS_RUNNING".to_string(),
            message: format!(
                "检测到 {} 个进行中的任务（{}）。重启可能短时中断连接，请确认后继续。",
                active.active_count,
                active.details.join("；")
            ),
            requires_confirmation: true,
            active_tasks: Some(active),
        };
    }

    let dir = install_dir.to_path_buf();
    let res = tokio::task::spawn_blocking(move || run_instance_script(&dir, "restart.ps1", &[]))
        .await
        .map_err(|e| format!("task join error: {e}"))
        .and_then(|r| r);

    match res {
        Ok(msg) => {
            append_desktop_log(install_dir, "INFO", &format!("restart.ps1 succeeded: {msg}"));
            ServiceActionResult {
                ok: true,
                code: "RESTARTED".to_string(),
                message: if msg.is_empty() {
                    "本机服务已完成平滑重启。".to_string()
                } else {
                    msg
                },
                requires_confirmation: false,
                active_tasks: Some(active),
            }
        }
        Err(err) => {
            append_desktop_log(install_dir, "ERROR", &format!("restart.ps1 failed: {err}"));
            ServiceActionResult {
                ok: false,
                code: "RESTART_FAILED".to_string(),
                message: err,
                requires_confirmation: false,
                active_tasks: Some(active),
            }
        }
    }
}

pub async fn repair_permissions_safe(install_dir: &Path) -> ServiceActionResult {
    let dir = install_dir.to_path_buf();
    let res = tokio::task::spawn_blocking(move || run_instance_script(&dir, "repair.ps1", &["-Json"]))
        .await
        .map_err(|e| format!("task join error: {e}"))
        .and_then(|r| r);

    match res {
        Ok(_msg) => {
            append_desktop_log(install_dir, "INFO", "repair.ps1 succeeded");
            ServiceActionResult {
                ok: true,
                code: "REPAIRED".to_string(),
                message: "私有状态目录权限已原地校验并修复（保留原身份、配对与数据）。".to_string(),
                requires_confirmation: false,
                active_tasks: None,
            }
        }
        Err(err) => {
            append_desktop_log(install_dir, "ERROR", &format!("repair.ps1 failed: {err}"));
            ServiceActionResult {
                ok: false,
                code: "REPAIR_FAILED".to_string(),
                message: err,
                requires_confirmation: false,
                active_tasks: None,
            }
        }
    }
}

/// Persist validated local directory via existing launcher API (when running) or atomic config.json update (when stopped).
pub async fn save_project_directory(
    install_dir: &Path,
    fallback_instance: Option<&str>,
    raw_dir: &str,
) -> Result<String, String> {
    let validated = validate_project_directory(raw_dir)?;
    let norm_str = crate::config::canonicalize_best_effort(&validated)
        .to_string_lossy()
        .to_string();

    let cfg = load_resolved_config(install_dir, fallback_instance);
    if let LauncherHealth::HealthyThisInstance { .. } = check_launcher_health(&cfg).await {
        let client = build_http_client(&cfg.ca_cert_path, Duration::from_secs(18))?;
        let url = format!("{}/api/local/config", cfg.local_origin);
        let resp = client
            .post(&url)
            .header("Origin", &cfg.local_origin)
            .header("X-Happy-Local", "1")
            .json(&serde_json::json!({ "windowsProjectDir": norm_str }))
            .send()
            .await
            .map_err(|e| format!("无法通知本机启动器保存目录: {e}"))?;
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(format!("保存目录失败: {}", redact_sensitive_text(&txt)));
        }
        append_desktop_log(install_dir, "INFO", &format!("Updated windowsProjectDir via launcher API -> {norm_str}"));
        return Ok(norm_str);
    }

    // Fallback: atomic update of config.json when launcher is stopped
    let cfg_path = install_dir.join("config.json");
    if !cfg_path.is_file() {
        return Err("当前实例缺少 config.json，请先完成安装。".to_string());
    }
    let raw = fs::read_to_string(&cfg_path).map_err(|e| format!("读取 config.json 失败: {e}"))?;
    let mut obj: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 config.json 失败: {e}"))?;
    if let Some(map) = obj.as_object_mut() {
        map.insert("windowsProjectDir".to_string(), serde_json::Value::String(norm_str.clone()));
    } else {
        return Err("config.json 格式无效".to_string());
    }
    let tmp = install_dir.join(format!("config.json.{}.tmp", std::process::id()));
    let serialized = serde_json::to_string_pretty(&obj).map_err(|e| format!("序列化失败: {e}"))? + "\n";
    fs::write(&tmp, serialized).map_err(|e| format!("写入临时配置失败: {e}"))?;
    fs::rename(&tmp, &cfg_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("替换 config.json 失败: {e}")
    })?;
    append_desktop_log(install_dir, "INFO", &format!("Updated windowsProjectDir directly in config.json -> {norm_str}"));
    Ok(norm_str)
}

/// Native Win32 Folder Picker (`IFileOpenDialog` with `FOS_PICKFOLDERS`), zero PowerShell/shell dependencies.
#[cfg(windows)]
pub fn pick_local_directory_native(initial_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    unsafe {
        let hr_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let need_uninit = hr_init.is_ok();

        let result = (|| -> Result<Option<PathBuf>, String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL)
                .map_err(|e| format!("无法打开系统目录选择器: {e}"))?;
            let opts = dialog
                .GetOptions()
                .map_err(|e| format!("读取目录选择器选项失败: {e}"))?;
            dialog
                .SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .map_err(|e| format!("设置目录选择器选项失败: {e}"))?;

            let title: Vec<u16> = OsStr::new("选择 Happy 授权工作目录")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let _ = dialog.SetTitle(PCWSTR(title.as_ptr()));

            if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty() && Path::new(s).is_dir()) {
                let wide: Vec<u16> = OsStr::new(dir)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(wide.as_ptr()), None) {
                    let _ = dialog.SetFolder(&folder_item);
                }
            }

            if let Err(err) = dialog.Show(Some(HWND::default())) {
                if err.code() == windows::core::HRESULT::from_win32(ERROR_CANCELLED.0) {
                    return Ok(None);
                }
                return Err(format!("目录选择对话框异常: {err}"));
            }

            let item = dialog
                .GetResult()
                .map_err(|e| format!("获取所选目录失败: {e}"))?;
            let pwstr = item
                .GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(|e| format!("解析所选目录路径失败: {e}"))?;
            let path_str = pwstr
                .to_string()
                .map_err(|e| format!("解码目录路径失败: {e}"))?;
            CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            let _ = item.cast::<IShellItem>();
            Ok(Some(PathBuf::from(path_str)))
        })();

        if need_uninit {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
pub fn pick_local_directory_native(_initial_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
    Err("仅支持 Windows 平台原生目录选择".to_string())
}

/// Safely open a verified HTTPS (or exact instance loopback HTTP) URL in the OS default browser.
pub fn open_url_in_system_browser(raw: &str, allow_local_launcher_port: Option<u16>) -> Result<(), String> {
    let parsed = is_safe_external_browser_url(raw, allow_local_launcher_port)?;
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide: Vec<u16> = OsStr::new(parsed.as_str())
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ret = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if (ret.0 as isize) <= 32 {
            return Err("无法调用系统默认浏览器打开链接".to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = parsed;
        Ok(())
    }
}

/// Strictly restricted Explorer reveal for `<InstallDir>\logs` only (never accepts arbitrary paths from JS!).
pub fn open_instance_logs_dir(install_dir: &Path) -> Result<String, String> {
    let logs_dir = install_dir.join("logs");
    fs::create_dir_all(&logs_dir).map_err(|e| format!("无法访问日志目录: {e}"))?;
    let canon = crate::config::canonicalize_best_effort(&logs_dir);
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide: Vec<u16> = OsStr::new(canon.as_os_str())
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ret = unsafe {
            ShellExecuteW(
                None,
                w!("explore"),
                PCWSTR(wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if (ret.0 as isize) <= 32 {
            return Err("无法在资源管理器中打开日志目录".to_string());
        }
    }
    Ok(canon.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_http_once_server(responses: Vec<(&'static str, String)>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for (status, body) in responses {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                }
            }
        });
        port
    }

    #[tokio::test]
    async fn blocks_unconfirmed_stop_when_active_tasks_present_and_allows_confirmed_stop() {
        let dir = std::env::temp_dir().join(format!("happy-desktop-svc-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("scripts")).unwrap();
        fs::create_dir_all(dir.join("state").join("happy")).unwrap();

        let marker = dir.join("stop-called.txt");
        let stop_script = format!(
            "param([string]$InstallDir='', [switch]$WorkerOnly)\nSet-Content -Path '{}' -Value 'STOPPED'\nWrite-Output 'STOPPED'\n",
            marker.to_string_lossy().replace('\'', "''")
        );
        fs::write(dir.join("scripts").join("stop.ps1"), stop_script).unwrap();

        let cfg_json = serde_json::json!({
            "runtimeMode": "windows",
            "instanceName": "unit-active",
            "port": 29876,
            "windowsStateDir": dir.join("state").to_string_lossy().to_string(),
        });
        fs::write(dir.join("config.json"), cfg_json.to_string()).unwrap();

        // Simulate live Hosted Dot in-flight task using current test process PID (alive!)
        let dot_status = serde_json::json!({
            "pid": std::process::id(),
            "executions": { "dot-run-1": "running" }
        });
        fs::write(dir.join("state").join("dot-status.json"), dot_status.to_string()).unwrap();

        let blocked = stop_service_safe(&dir, None, false, false).await;
        assert!(!blocked.ok);
        assert_eq!(blocked.code, "ACTIVE_TASKS_RUNNING");
        assert!(blocked.requires_confirmation);
        assert_eq!(blocked.active_tasks.as_ref().unwrap().active_count, 1);
        assert!(!marker.exists(), "stop.ps1 must NOT run while active tasks are unconfirmed");

        #[cfg(windows)]
        {
            let forced = stop_service_safe(&dir, None, false, true).await;
            assert!(forced.ok, "forced stop failed: {}", forced.message);
            assert!(marker.exists(), "stop.ps1 should run after explicit user confirmation");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ensure_launcher_started_skips_duplicate_start_when_already_healthy() {
        let dir = std::env::temp_dir().join(format!("happy-desktop-nodup-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("scripts")).unwrap();
        let marker = dir.join("start-called.txt");
        fs::write(
            dir.join("scripts").join("start.ps1"),
            format!("Set-Content -Path '{}' -Value 'STARTED'\n", marker.to_string_lossy().replace('\'', "''")),
        )
        .unwrap();

        let health_body = serde_json::json!({
            "ok": true,
            "instanceName": "unit-nodup",
            "installDir": dir.to_string_lossy().to_string(),
            "pid": std::process::id(),
        })
        .to_string();
        let port = spawn_http_once_server(vec![("200 OK", health_body)]).await;

        let cfg_json = serde_json::json!({
            "runtimeMode": "windows",
            "instanceName": "unit-nodup",
            "port": port,
        });
        fs::write(dir.join("config.json"), cfg_json.to_string()).unwrap();

        let res = ensure_launcher_started(&dir, None).await;
        assert!(res.ok);
        assert_eq!(res.code, "ALREADY_RUNNING");
        assert!(!marker.exists(), "start.ps1 must NOT be invoked when launcher is already running");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn save_project_directory_persists_valid_dir_and_rejects_invalid() {
        let dir = std::env::temp_dir().join(format!("happy-desktop-dir-test-{}", std::process::id()));
        let proj = dir.join("my-project");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&proj).unwrap();
        fs::write(
            dir.join("config.json"),
            serde_json::json!({
                "runtimeMode": "windows",
                "instanceName": "unit-dir",
                "port": 29877,
                "windowsProjectDir": ""
            })
            .to_string(),
        )
        .unwrap();

        let saved = save_project_directory(&dir, None, &proj.to_string_lossy()).await.unwrap();
        let updated: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
        assert_eq!(updated["windowsProjectDir"].as_str(), Some(saved.as_str()));
        assert!(save_project_directory(&dir, None, r"\\server\share\bad").await.is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
