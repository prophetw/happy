use std::path::{Component, Path, PathBuf};
use url::Url;

pub const CONTROL_WINDOW_LABEL: &str = "control";
pub const MAIN_WINDOW_LABEL: &str = "main";
pub const PAIR_POPUP_WINDOW_LABEL: &str = "pair-popup";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavigationDecision {
    AllowInWebview,
    OpenInSystemBrowser,
    Block,
}

/// Normalize an origin string as `scheme://host[:port]` (rejecting credentials, query, hash, non-http(s)).
pub fn normalize_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty origin".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid url: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(format!("disallowed scheme: {scheme}"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("credentials are forbidden in URL".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "missing host".to_string())?;
    let mut origin = format!("{scheme}://{host}");
    if let Some(port) = parsed.port() {
        let is_default = (scheme == "https" && port == 443) || (scheme == "http" && port == 80);
        if !is_default {
            origin.push(':');
            origin.push_str(&port.to_string());
        }
    }
    Ok(origin.to_ascii_lowercase())
}

pub fn url_origin(url: &Url) -> Option<String> {
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let host = url.host_str()?;
    let mut origin = format!("{scheme}://{host}");
    if let Some(port) = url.port() {
        let is_default = (scheme == "https" && port == 443) || (scheme == "http" && port == 80);
        if !is_default {
            origin.push(':');
            origin.push_str(&port.to_string());
        }
    }
    Some(origin.to_ascii_lowercase())
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "[::1]"
}

/// Returns true iff the URL belongs strictly to Tauri's bundled local asset protocol.
pub fn is_bundled_tauri_url(url: &Url) -> bool {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if scheme == "tauri" && host == "localhost" {
        return true;
    }
    if (scheme == "http" || scheme == "https") && host == "tauri.localhost" {
        return true;
    }
    false
}

/// Double-guard enforced inside every privileged Tauri command handler.
pub fn ensure_trusted_control_webview(label: &str, url: &Url) -> Result<(), String> {
    if label != CONTROL_WINDOW_LABEL {
        return Err("FORBIDDEN_WINDOW".to_string());
    }
    if !is_bundled_tauri_url(url) {
        return Err("FORBIDDEN_ORIGIN".to_string());
    }
    Ok(())
}

/// Control window is strictly confined to bundled local assets.
pub fn evaluate_control_navigation(url: &Url) -> NavigationDecision {
    if is_bundled_tauri_url(url) || url.as_str() == "about:blank" {
        NavigationDecision::AllowInWebview
    } else {
        NavigationDecision::Block
    }
}

/// Main window navigation policy:
/// - Allow configured formalWebUrl origin (without credentials)
/// - Allow current instance's exact loopback launcher `http://127.0.0.1:<port>` (or `http://localhost:<port>`)
/// - Allow bundled `offline.html` fallback inside Tauri's asset origin (main still has ZERO Tauri capabilities)
/// - Open other clean `https://` URLs in system browser
/// - Unconditionally block dangerous schemes (`file:`, `javascript:`, `data:`, `smb:`, `ms-msdt:`, etc.) and credentials-in-URL
pub fn evaluate_main_navigation(
    url: &Url,
    allowed_formal_origin: Option<&str>,
    local_launcher_port: u16,
) -> NavigationDecision {
    if url.as_str() == "about:blank" {
        return NavigationDecision::AllowInWebview;
    }
    if is_bundled_tauri_url(url) {
        let path = url.path();
        if path == "/offline.html" || path == "/offline.css" {
            return NavigationDecision::AllowInWebview;
        }
        // Main window must NEVER load the privileged control UI directly
        return NavigationDecision::Block;
    }

    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return NavigationDecision::Block;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return NavigationDecision::Block;
    }

    let Some(target_origin) = url_origin(url) else {
        return NavigationDecision::Block;
    };

    // Exact loopback launcher origin for THIS instance only
    if scheme == "http" {
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let port = url.port_or_known_default().unwrap_or(0);
        if (host == "127.0.0.1" || host == "localhost") && port == local_launcher_port {
            return NavigationDecision::AllowInWebview;
        }
    }

    // Configured formal Happy Web origin
    if let Some(allowed) = allowed_formal_origin {
        if let Ok(norm_allowed) = normalize_origin(allowed) {
            if target_origin == norm_allowed {
                return NavigationDecision::AllowInWebview;
            }
        }
    }

    // External links: only clean HTTPS opens in system default browser; block plain HTTP external links
    if scheme == "https" {
        return NavigationDecision::OpenInSystemBrowser;
    }

    NavigationDecision::Block
}

/// Validate whether an external URL may be handed off to the OS default browser.
pub fn is_safe_external_browser_url(raw: &str, allow_local_launcher_port: Option<u16>) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("INVALID_URL_LENGTH".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("INVALID_URL_CONTROL_CHARS".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "INVALID_URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL_CREDENTIALS_FORBIDDEN".to_string());
    }
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            if let Some(port) = allow_local_launcher_port {
                let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
                if (host == "127.0.0.1" || host == "localhost")
                    && parsed.port_or_known_default() == Some(port)
                {
                    return Ok(parsed);
                }
            }
            Err("HTTP_EXTERNAL_URL_BLOCKED".to_string())
        }
        _ => Err("DISALLOWED_URL_SCHEME".to_string()),
    }
}

/// Validate a trusted update manifest or download URL against allowed HTTPS origins.
pub fn validate_trusted_https_url(
    raw: &str,
    trusted_origins: &[String],
    allow_loopback_http_for_test: bool,
) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "INVALID_TRUSTED_URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("CREDENTIALS_IN_URL_FORBIDDEN".to_string());
    }
    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or_default();
    if scheme == "http" {
        if !(allow_loopback_http_for_test && is_loopback_host(host)) {
            return Err("HTTPS_REQUIRED_FOR_UPDATE".to_string());
        }
    } else if scheme != "https" {
        return Err("INVALID_UPDATE_SCHEME".to_string());
    }
    let candidate_origin = url_origin(&parsed).ok_or_else(|| "INVALID_ORIGIN".to_string())?;
    let matched = trusted_origins.iter().any(|allowed| {
        normalize_origin(allowed)
            .map(|o| o == candidate_origin)
            .unwrap_or(false)
    });
    if !matched {
        return Err(format!("UNTRUSTED_UPDATE_ORIGIN:{candidate_origin}"));
    }
    Ok(parsed)
}

/// Strip query params, fragment, and credentials before logging or showing URLs.
pub fn redact_url_for_log(url: &Url) -> String {
    let mut out = format!("{}://", url.scheme());
    if let Some(host) = url.host_str() {
        out.push_str(host);
    }
    if let Some(port) = url.port() {
        let is_default =
            (url.scheme() == "https" && port == 443) || (url.scheme() == "http" && port == 80);
        if !is_default {
            out.push(':');
            out.push_str(&port.to_string());
        }
    }
    out.push_str(url.path());
    if url.query().is_some() {
        out.push_str("?[REDACTED]");
    }
    out
}

/// Redact common secret/token patterns before persisting anything to desktop logs.
pub fn redact_sensitive_text(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    for token in input.split_whitespace() {
        if !result.is_empty() {
            result.push(' ');
        }
        let lower = token.to_ascii_lowercase();
        if let Ok(u) = Url::parse(token.trim_matches(|c| c == '"' || c == '\'' || c == '(' || c == ')')) {
            if u.scheme() == "http" || u.scheme() == "https" {
                result.push_str(&redact_url_for_log(&u));
                continue;
            }
        }
        if lower.starts_with("sk-")
            || lower.starts_with("hsvc1.")
            || lower.starts_with("bearer")
            || lower.contains("token=")
            || lower.contains("secret=")
            || lower.contains("apikey=")
            || lower.contains("api_key=")
            || lower.contains("password=")
            || lower.contains("recovery=")
        {
            result.push_str("[REDACTED]");
        } else {
            result.push_str(token);
        }
    }
    result
}

/// Validate a locally selected project directory path.
pub fn validate_project_directory(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("目录路径不能为空".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("目录路径包含非法控制字符".to_string());
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err("暂不支持网络共享路径（UNC），请选择本机目录".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("请选择绝对路径目录".to_string());
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("目录路径不得包含相对跳转（..）".to_string());
        }
    }
    if !path.exists() {
        return Err("所选目录不存在".to_string());
    }
    let meta = std::fs::metadata(path).map_err(|_| "无法读取所选目录元数据".to_string())?;
    if !meta.is_dir() {
        return Err("所选路径不是有效文件夹".to_string());
    }
    // Reject bare drive root like C:\ to avoid exposing entire OS volume accidentally
    if path.parent().is_none() {
        return Err("为保障安全，不能将整个磁盘根目录设为授权工作目录，请选择具体子目录".to_string());
    }
    Ok(path.to_path_buf())
}

/// Sanitize instance name for Windows registry value names and identifiers.
pub fn sanitize_instance_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_navigation_enforces_strict_origin_allowlist() {
        let formal = Some("https://szsp.suitbim.com.cn:7100/happy/");
        assert_eq!(
            evaluate_main_navigation(&Url::parse("https://szsp.suitbim.com.cn:7100/happy/dots").unwrap(), formal, 18765),
            NavigationDecision::AllowInWebview
        );
        assert_eq!(
            evaluate_main_navigation(&Url::parse("http://127.0.0.1:18765/setup").unwrap(), formal, 18765),
            NavigationDecision::AllowInWebview
        );
        // Wrong localhost port must NOT be allowed
        assert_eq!(
            evaluate_main_navigation(&Url::parse("http://127.0.0.1:19999/client-setup").unwrap(), formal, 18765),
            NavigationDecision::Block
        );
        // External HTTPS opens in system browser instead of inside privileged/session webview
        assert_eq!(
            evaluate_main_navigation(&Url::parse("https://auth.openai.com/authorize").unwrap(), formal, 18765),
            NavigationDecision::OpenInSystemBrowser
        );
        // Plain HTTP external blocked
        assert_eq!(
            evaluate_main_navigation(&Url::parse("http://evil.example.com/phish").unwrap(), formal, 18765),
            NavigationDecision::Block
        );
        // Dangerous schemes blocked unconditionally
        for bad in [
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ms-msdt:/id",
            "https://user:pass@szsp.suitbim.com.cn:7100/happy/",
            "http://tauri.localhost/control.html",
        ] {
            assert_eq!(
                evaluate_main_navigation(&Url::parse(bad).unwrap(), formal, 18765),
                NavigationDecision::Block,
                "expected block for {bad}"
            );
        }
        // Static offline fallback allowed in main
        assert_eq!(
            evaluate_main_navigation(&Url::parse("http://tauri.localhost/offline.html").unwrap(), formal, 18765),
            NavigationDecision::AllowInWebview
        );
    }

    #[test]
    fn control_webview_guard_rejects_remote_and_main_window() {
        assert!(ensure_trusted_control_webview("control", &Url::parse("http://tauri.localhost/control.html").unwrap()).is_ok());
        assert!(ensure_trusted_control_webview("control", &Url::parse("tauri://localhost/control.html").unwrap()).is_ok());
        assert!(ensure_trusted_control_webview("main", &Url::parse("http://tauri.localhost/offline.html").unwrap()).is_err());
        assert!(ensure_trusted_control_webview("control", &Url::parse("https://szsp.suitbim.com.cn:7100/happy/").unwrap()).is_err());
        assert!(ensure_trusted_control_webview("control", &Url::parse("http://127.0.0.1:18765/client-setup").unwrap()).is_err());
    }

    #[test]
    fn trusted_update_url_rejects_foreign_origin_and_http() {
        let origins = vec!["https://szsp.suitbim.com.cn:7100".to_string()];
        assert!(validate_trusted_https_url(
            "https://szsp.suitbim.com.cn:7100/happy/assets/windows/release.json",
            &origins,
            false
        )
        .is_ok());
        assert!(validate_trusted_https_url(
            "https://attacker.example/release.json",
            &origins,
            false
        )
        .is_err());
        assert!(validate_trusted_https_url(
            "http://szsp.suitbim.com.cn:7100/happy/assets/windows/release.json",
            &origins,
            false
        )
        .is_err());
        assert!(validate_trusted_https_url(
            "https://user:pass@szsp.suitbim.com.cn:7100/happy/assets/windows/release.json",
            &origins,
            false
        )
        .is_err());
    }

    #[test]
    fn redacts_secrets_and_query_strings_from_logs() {
        let u = Url::parse("https://szsp.suitbim.com.cn:7100/happy/pair?token=secret123&code=abc#frag").unwrap();
        assert_eq!(redact_url_for_log(&u), "https://szsp.suitbim.com.cn:7100/happy/pair?[REDACTED]");

        let msg = "failed fetch https://example.com/a?api_key=xyz sk-1234567890abcdef hsvc1.secret token=abc";
        let redacted = redact_sensitive_text(msg);
        assert!(!redacted.contains("xyz"));
        assert!(!redacted.contains("sk-123456"));
        assert!(!redacted.contains("hsvc1."));
        assert!(!redacted.contains("token=abc"));
    }

    #[test]
    fn project_directory_validation_blocks_unc_and_traversal() {
        assert!(validate_project_directory("").is_err());
        assert!(validate_project_directory(r"\\server\share\dir").is_err());
        assert!(validate_project_directory("relative/dir").is_err());
        assert!(validate_project_directory(r"C:\foo\..\bar").is_err());
        #[cfg(windows)]
        assert!(validate_project_directory(r"C:\").is_err());
    }
}
