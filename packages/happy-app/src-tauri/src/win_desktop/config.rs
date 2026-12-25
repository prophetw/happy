use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

use crate::security::{normalize_origin, sanitize_instance_name};

pub const DESKTOP_SHELL_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Default)]
pub struct CliOptions {
    pub install_dir: Option<PathBuf>,
    pub instance_name: Option<String>,
    pub start_hidden: bool,
    pub open_control: bool,
    pub no_auto_start_service: bool,
    pub quit_desktop: bool,
    pub disable_autostart: bool,
    pub print_resolved_config: bool,
    pub allow_insecure_test_manifest: bool,
}

impl CliOptions {
    pub fn parse_from_args<I, S>(args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut opts = Self::default();
        let mut iter = args.into_iter().skip(1);
        while let Some(arg) = iter.next() {
            match arg.as_ref() {
                "--install-dir" => {
                    if let Some(val) = iter.next() {
                        opts.install_dir = Some(PathBuf::from(val.as_ref()));
                    }
                }
                "--instance" => {
                    if let Some(val) = iter.next() {
                        opts.instance_name = Some(val.as_ref().to_string());
                    }
                }
                "--start-hidden" | "--background" => {
                    opts.start_hidden = true;
                }
                "--open-control" => {
                    opts.open_control = true;
                }
                "--no-auto-start-service" => {
                    opts.no_auto_start_service = true;
                }
                "--quit-desktop" => {
                    opts.quit_desktop = true;
                }
                "--disable-autostart" => {
                    opts.disable_autostart = true;
                }
                "--print-resolved-config" => {
                    opts.print_resolved_config = true;
                }
                "--allow-insecure-test-manifest" => {
                    opts.allow_insecure_test_manifest = true;
                }
                _ => {}
            }
        }
        opts
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RawInstanceConfig {
    pub runtime_mode: Option<String>,
    pub instance_name: Option<String>,
    pub port: Option<u16>,
    pub remote_origin: Option<String>,
    pub formal_web_url: Option<String>,
    pub relay_path: Option<String>,
    #[serde(rename = "relayURL")]
    pub relay_url: Option<String>,
    pub setup_completed: Option<bool>,
    pub ca_cert_path: Option<String>,
    pub windows_state_dir: Option<String>,
    pub windows_project_dir: Option<String>,
    pub wsl_distro: Option<String>,
    pub wsl_runtime_dir: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateDefaults {
    pub manifest_url: Option<String>,
    pub trusted_origins: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RawPackageDefaults {
    pub default_remote_origin: Option<String>,
    pub default_formal_web_url: Option<String>,
    pub default_relay_url: Option<String>,
    pub release_manifest_url: Option<String>,
    pub desktop_update: Option<DesktopUpdateDefaults>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LauncherIntent {
    pub worker_desired: String,
    pub updated_at: String,
    pub updated_by: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDesktopConfig {
    pub install_dir: String,
    pub install_dir_exists: bool,
    pub config_exists: bool,
    pub instance_name: String,
    pub safe_instance_name: String,
    pub instance_key_hash: String,
    pub runtime_mode: String,
    pub port: u16,
    pub local_origin: String,
    pub setup_url: String,
    pub console_url: String,
    pub formal_web_url: String,
    pub formal_web_origin: Option<String>,
    pub remote_origin: String,
    pub relay_url: String,
    pub windows_project_dir: String,
    pub state_dir: String,
    pub webview_data_dir: String,
    pub logs_dir: String,
    pub ca_cert_path: String,
    pub installed_package_version: String,
    pub desktop_shell_version: String,
    pub update_manifest_url: String,
    pub trusted_update_origins: Vec<String>,
    pub setup_completed: bool,
    pub launcher_intent: LauncherIntent,
}

fn looks_like_install_dir(dir: &Path) -> bool {
    dir.join("config.json").is_file()
        || dir.join("defaults.json").is_file()
        || dir.join("scripts").join("start.ps1").is_file()
}

pub fn discover_install_dir(opts: &CliOptions) -> PathBuf {
    if let Some(ref explicit) = opts.install_dir {
        return canonicalize_best_effort(explicit);
    }
    if let Ok(env_dir) = std::env::var("HAPPY_DESKTOP_INSTALL_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return canonicalize_best_effort(Path::new(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            if looks_like_install_dir(exe_dir) {
                return canonicalize_best_effort(exe_dir);
            }
            if let Some(parent) = exe_dir.parent() {
                if looks_like_install_dir(parent) {
                    return canonicalize_best_effort(parent);
                }
            }
        }
    }
    let inst = sanitize_instance_name(opts.instance_name.as_deref().unwrap_or("default"));
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local_app_data)
            .join("HappyClientWorker")
            .join(inst);
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("HappyClientWorker")
        .join(inst)
}

pub fn canonicalize_best_effort(p: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(p) {
        // Strip Windows \\?\ extended-length prefix for user-facing paths & script compatibility
        let s = canon.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        return canon;
    }
    p.to_path_buf()
}

pub fn compute_instance_key_hash(install_dir: &Path) -> String {
    let norm = install_dir
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

pub fn read_launcher_intent(install_dir: &Path) -> LauncherIntent {
    let p = install_dir.join("launcher-state.json");
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let desired = v
                .get("workerDesired")
                .and_then(|x| x.as_str())
                .filter(|s| matches!(*s, "running" | "stopped" | "auto"))
                .unwrap_or("auto")
                .to_string();
            return LauncherIntent {
                worker_desired: desired,
                updated_at: v
                    .get("updatedAt")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                updated_by: v
                    .get("updatedBy")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            };
        }
    }
    LauncherIntent {
        worker_desired: "auto".to_string(),
        updated_at: String::new(),
        updated_by: String::new(),
    }
}

pub fn read_installed_version(install_dir: &Path) -> String {
    let p = install_dir.join("VERSION");
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Some(first) = raw.lines().next() {
            let trimmed = first.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "unknown".to_string()
}

fn normalize_formal_web_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    let origin = normalize_origin(trimmed).ok()?;
    let clean_path = parsed.path().trim_end_matches('/');
    Some(format!("{origin}{clean_path}/"))
}

pub fn load_resolved_config(install_dir: &Path, fallback_instance: Option<&str>) -> ResolvedDesktopConfig {
    let config_path = install_dir.join("config.json");
    let defaults_path = install_dir.join("defaults.json");
    let config_exists = config_path.is_file();

    let raw_cfg: RawInstanceConfig = fs::read_to_string(&config_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let raw_defaults: RawPackageDefaults = fs::read_to_string(&defaults_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    let instance_name = raw_cfg
        .instance_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| fallback_instance.map(|s| s.to_string()))
        .or_else(|| {
            install_dir
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| "default".to_string());
    let safe_instance_name = sanitize_instance_name(&instance_name);

    let runtime_mode = match raw_cfg.runtime_mode.as_deref() {
        Some("wsl2") => "wsl2".to_string(),
        Some("windows") => "windows".to_string(),
        _ => {
            if raw_cfg.wsl_distro.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
                && raw_cfg.wsl_runtime_dir.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
            {
                "wsl2".to_string()
            } else {
                "windows".to_string()
            }
        }
    };

    let port = raw_cfg
        .port
        .filter(|p| *p >= 1024)
        .unwrap_or(18765);
    let local_origin = format!("http://127.0.0.1:{port}");
    let setup_url = format!("{local_origin}/setup");
    let console_url = format!("{local_origin}/client-setup");

    let remote_origin = raw_cfg
        .remote_origin
        .as_deref()
        .and_then(|s| normalize_origin(s).ok())
        .or_else(|| {
            raw_defaults
                .default_remote_origin
                .as_deref()
                .and_then(|s| normalize_origin(s).ok())
        })
        .unwrap_or_default();

    let formal_web_url = raw_cfg
        .formal_web_url
        .as_deref()
        .and_then(normalize_formal_web_url)
        .or_else(|| {
            raw_defaults
                .default_formal_web_url
                .as_deref()
                .and_then(normalize_formal_web_url)
        })
        .or_else(|| {
            if !remote_origin.is_empty() {
                normalize_formal_web_url(&format!("{remote_origin}/happy/"))
            } else {
                None
            }
        })
        .unwrap_or_default();

    let formal_web_origin = normalize_origin(&formal_web_url).ok();

    let relay_url = raw_cfg
        .relay_url
        .filter(|s| !s.trim().is_empty())
        .or(raw_defaults.default_relay_url)
        .unwrap_or_else(|| {
            if !remote_origin.is_empty() {
                let rp = raw_cfg.relay_path.as_deref().unwrap_or("/home-relay");
                format!("{remote_origin}{rp}")
            } else {
                String::new()
            }
        });

    let state_dir = raw_cfg
        .windows_state_dir
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| install_dir.join("state"));

    let mut trusted_update_origins: Vec<String> = Vec::new();
    if let Some(ref o) = formal_web_origin {
        trusted_update_origins.push(o.clone());
    }
    if !remote_origin.is_empty() && !trusted_update_origins.contains(&remote_origin) {
        trusted_update_origins.push(remote_origin.clone());
    }
    if let Some(ref upd) = raw_defaults.desktop_update {
        if let Some(ref extra) = upd.trusted_origins {
            for item in extra {
                if let Ok(norm) = normalize_origin(item) {
                    if !trusted_update_origins.contains(&norm) {
                        trusted_update_origins.push(norm);
                    }
                }
            }
        }
    }

    let update_manifest_url = raw_defaults
        .desktop_update
        .as_ref()
        .and_then(|u| u.manifest_url.clone())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| raw_defaults.release_manifest_url.filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| {
            if let Some(ref o) = formal_web_origin {
                format!("{o}/happy/assets/windows/release.json")
            } else {
                String::new()
            }
        });

    ResolvedDesktopConfig {
        install_dir: install_dir.to_string_lossy().to_string(),
        install_dir_exists: install_dir.is_dir(),
        config_exists,
        instance_name,
        safe_instance_name,
        instance_key_hash: compute_instance_key_hash(install_dir),
        runtime_mode,
        port,
        local_origin,
        setup_url,
        console_url,
        formal_web_url,
        formal_web_origin,
        remote_origin,
        relay_url,
        windows_project_dir: raw_cfg.windows_project_dir.unwrap_or_default(),
        state_dir: state_dir.to_string_lossy().to_string(),
        webview_data_dir: install_dir
            .join("desktop-webview")
            .to_string_lossy()
            .to_string(),
        logs_dir: install_dir.join("logs").to_string_lossy().to_string(),
        ca_cert_path: raw_cfg.ca_cert_path.unwrap_or_default(),
        installed_package_version: read_installed_version(install_dir),
        desktop_shell_version: DESKTOP_SHELL_VERSION.to_string(),
        update_manifest_url,
        trusted_update_origins,
        setup_completed: raw_cfg.setup_completed.unwrap_or(false),
        launcher_intent: read_launcher_intent(install_dir),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_flags_cleanly() {
        let opts = CliOptions::parse_from_args([
            "HappyDesktop.exe",
            "--install-dir",
            r"C:\Temp\happy-qa",
            "--instance",
            "qa1",
            "--start-hidden",
            "--no-auto-start-service",
        ]);
        assert_eq!(opts.install_dir, Some(PathBuf::from(r"C:\Temp\happy-qa")));
        assert_eq!(opts.instance_name.as_deref(), Some("qa1"));
        assert!(opts.start_hidden);
        assert!(opts.no_auto_start_service);
        assert!(!opts.quit_desktop);
    }

    #[test]
    fn instance_hash_is_stable_and_case_insensitive() {
        let h1 = compute_instance_key_hash(Path::new(r"C:\Users\Prophet\AppData\Local\HappyClientWorker\default"));
        let h2 = compute_instance_key_hash(Path::new(r"c:\users\prophet\appdata\local\happyclientworker\default\"));
        let h3 = compute_instance_key_hash(Path::new(r"C:\Users\Prophet\AppData\Local\HappyClientWorker\qa-test"));
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);
        assert_eq!(h1.len(), 16);
    }

    #[test]
    fn loads_config_and_defaults_without_leaking_secrets() {
        let dir = std::env::temp_dir().join(format!("happy-desktop-cfg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("config.json"),
            r#"{
              "runtimeMode": "windows",
              "instanceName": "qa-inst",
              "port": 19765,
              "remoteOrigin": "https://szsp.suitbim.com.cn:7100",
              "formalWebUrl": "https://szsp.suitbim.com.cn:7100/happy/",
              "windowsProjectDir": "D:\\work"
            }"#,
        )
        .unwrap();
        fs::write(dir.join("VERSION"), "0.5.0-win-native+3634416a67a0\nHappy abc\n").unwrap();
        fs::write(
            dir.join("launcher-state.json"),
            r#"{"workerDesired":"stopped","updatedAt":"2026-12-25T00:00:00Z","updatedBy":"stop.ps1"}"#,
        )
        .unwrap();

        let cfg = load_resolved_config(&dir, None);
        assert_eq!(cfg.instance_name, "qa-inst");
        assert_eq!(cfg.port, 19765);
        assert_eq!(cfg.formal_web_url, "https://szsp.suitbim.com.cn:7100/happy/");
        assert_eq!(cfg.formal_web_origin.as_deref(), Some("https://szsp.suitbim.com.cn:7100"));
        assert_eq!(cfg.installed_package_version, "0.5.0-win-native+3634416a67a0");
        assert_eq!(cfg.launcher_intent.worker_desired, "stopped");
        assert_eq!(
            cfg.update_manifest_url,
            "https://szsp.suitbim.com.cn:7100/happy/assets/windows/release.json"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
