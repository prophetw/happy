use chrono::Utc;
use reqwest::redirect::Policy;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::time::Duration;

use crate::config::ResolvedDesktopConfig;
use crate::security::{redact_url_for_log, validate_trusted_https_url};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseZipMeta {
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub version: String,
    pub desktop_version: Option<String>,
    pub notes: Option<String>,
    pub zip: ReleaseZipMeta,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub checked_at: String,
    pub status: String, // "up_to_date" | "update_available" | "not_published" | "untrusted" | "offline" | "invalid_manifest"
    pub current_version: String,
    pub current_desktop_version: String,
    pub latest_version: Option<String>,
    pub latest_desktop_version: Option<String>,
    pub manifest_url: String,
    pub download_url: Option<String>,
    pub download_sha256: Option<String>,
    pub download_bytes: Option<u64>,
    pub notes: String,
    pub message: String,
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'))
}

pub fn is_valid_version_label(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty()
        && t.len() <= 96
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+' | b'_'))
}

pub fn validate_manifest(
    manifest: &ReleaseManifest,
    trusted_origins: &[String],
    allow_loopback_http_for_test: bool,
) -> Result<(), String> {
    if !is_valid_version_label(&manifest.version) {
        return Err("INVALID_VERSION_STRING".to_string());
    }
    if let Some(ref dv) = manifest.desktop_version {
        if !is_valid_version_label(dv) {
            return Err("INVALID_DESKTOP_VERSION_STRING".to_string());
        }
    }
    validate_trusted_https_url(&manifest.zip.url, trusted_origins, allow_loopback_http_for_test)?;
    if manifest.zip.bytes == 0 || manifest.zip.bytes > 4 * 1024 * 1024 * 1024 {
        return Err("INVALID_ZIP_SIZE".to_string());
    }
    if !is_valid_sha256_hex(&manifest.zip.sha256) {
        return Err("INVALID_ZIP_SHA256".to_string());
    }
    Ok(())
}

/// Decide whether remote version represents an available upgrade over current installed version.
pub fn has_available_update(
    current_pkg: &str,
    current_desktop: &str,
    remote_pkg: &str,
    remote_desktop: Option<&str>,
) -> bool {
    let cur = current_pkg.trim();
    let rem = remote_pkg.trim();
    if !rem.is_empty() && cur != "unknown" && cur != rem {
        return true;
    }
    if let Some(rd) = remote_desktop.map(str::trim).filter(|s| !s.is_empty()) {
        if rd != current_desktop.trim() {
            return true;
        }
    }
    false
}

pub async fn check_trusted_update(
    cfg: &ResolvedDesktopConfig,
    allow_loopback_http_for_test: bool,
) -> UpdateCheckResult {
    let checked_at = Utc::now().to_rfc3339();
    if cfg.update_manifest_url.trim().is_empty() {
        return UpdateCheckResult {
            checked_at,
            status: "untrusted".to_string(),
            current_version: cfg.installed_package_version.clone(),
            current_desktop_version: cfg.desktop_shell_version.clone(),
            latest_version: None,
            latest_desktop_version: None,
            manifest_url: String::new(),
            download_url: None,
            download_sha256: None,
            download_bytes: None,
            notes: String::new(),
            message: "尚未配置正式站点或版本清单地址，无法执行受信任版本检查。".to_string(),
        };
    }

    let validated_url = match validate_trusted_https_url(
        &cfg.update_manifest_url,
        &cfg.trusted_update_origins,
        allow_loopback_http_for_test,
    ) {
        Ok(u) => u,
        Err(code) => {
            return UpdateCheckResult {
                checked_at,
                status: "untrusted".to_string(),
                current_version: cfg.installed_package_version.clone(),
                current_desktop_version: cfg.desktop_shell_version.clone(),
                latest_version: None,
                latest_desktop_version: None,
                manifest_url: cfg.update_manifest_url.clone(),
                download_url: None,
                download_sha256: None,
                download_bytes: None,
                notes: String::new(),
                message: format!("已拦截不受信任的更新清单来源（{code}）。仅接受受信 HTTPS 同源清单。"),
            };
        }
    };

    let trusted_for_redirect = cfg.trusted_update_origins.clone();
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(Policy::custom(move |attempt| {
            if attempt.previous().len() >= 3 {
                return attempt.error("too many redirects");
            }
            if validate_trusted_https_url(
                attempt.url().as_str(),
                &trusted_for_redirect,
                allow_loopback_http_for_test,
            )
            .is_ok()
            {
                attempt.follow()
            } else {
                attempt.error("untrusted redirect origin")
            }
        }));
    let ca_trimmed = cfg.ca_cert_path.trim();
    if !ca_trimmed.is_empty() && Path::new(ca_trimmed).is_file() {
        if let Ok(pem) = fs::read(ca_trimmed) {
            if let Ok(cert) = reqwest::Certificate::from_pem(&pem) {
                builder = builder.add_root_certificate(cert);
            }
        }
    }
    let client = match builder.build() {
        Ok(c) => c,
        Err(_) => {
            return UpdateCheckResult {
                checked_at,
                status: "offline".to_string(),
                current_version: cfg.installed_package_version.clone(),
                current_desktop_version: cfg.desktop_shell_version.clone(),
                latest_version: None,
                latest_desktop_version: None,
                manifest_url: redact_url_for_log(&validated_url),
                download_url: None,
                download_sha256: None,
                download_bytes: None,
                notes: String::new(),
                message: "无法初始化安全更新客户端。".to_string(),
            };
        }
    };

    let safe_manifest_label = redact_url_for_log(&validated_url);
    let resp = match client
        .get(validated_url.clone())
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let msg = if err.to_string().contains("untrusted redirect origin") {
                "已拦截跨源更新重定向，拒绝非受信来源。".to_string()
            } else {
                "无法连接版本清单（当前离线或网络受限），已保留当前版本继续运行。".to_string()
            };
            let status = if err.to_string().contains("untrusted redirect origin") {
                "untrusted"
            } else {
                "offline"
            };
            return UpdateCheckResult {
                checked_at,
                status: status.to_string(),
                current_version: cfg.installed_package_version.clone(),
                current_desktop_version: cfg.desktop_shell_version.clone(),
                latest_version: None,
                latest_desktop_version: None,
                manifest_url: safe_manifest_label,
                download_url: None,
                download_sha256: None,
                download_bytes: None,
                notes: String::new(),
                message: msg,
            };
        }
    };

    if resp.status().as_u16() == 404 {
        return UpdateCheckResult {
            checked_at,
            status: "not_published".to_string(),
            current_version: cfg.installed_package_version.clone(),
            current_desktop_version: cfg.desktop_shell_version.clone(),
            latest_version: None,
            latest_desktop_version: None,
            manifest_url: safe_manifest_label,
            download_url: None,
            download_sha256: None,
            download_bytes: None,
            notes: String::new(),
            message: "正式站点暂未发布桌面版本清单（HTTP 404），日常网页 UI 会随正式站点自动更新。".to_string(),
        };
    }

    if !resp.status().is_success() {
        return UpdateCheckResult {
            checked_at,
            status: "offline".to_string(),
            current_version: cfg.installed_package_version.clone(),
            current_desktop_version: cfg.desktop_shell_version.clone(),
            latest_version: None,
            latest_desktop_version: None,
            manifest_url: safe_manifest_label,
            download_url: None,
            download_sha256: None,
            download_bytes: None,
            notes: String::new(),
            message: format!("检查更新失败（远端返回 HTTP {}）。", resp.status().as_u16()),
        };
    }

    // Bound manifest body to 64 KiB to prevent memory abuse
    let bytes = match resp.bytes().await {
        Ok(b) if b.len() <= 64 * 1024 => b,
        _ => {
            return UpdateCheckResult {
                checked_at,
                status: "invalid_manifest".to_string(),
                current_version: cfg.installed_package_version.clone(),
                current_desktop_version: cfg.desktop_shell_version.clone(),
                latest_version: None,
                latest_desktop_version: None,
                manifest_url: safe_manifest_label,
                download_url: None,
                download_sha256: None,
                download_bytes: None,
                notes: String::new(),
                message: "远端版本清单体量异常或读取失败，已拒绝解析。".to_string(),
            };
        }
    };

    let manifest: ReleaseManifest = match serde_json::from_slice(&bytes) {
        Ok(m) => m,
        Err(_) => {
            return UpdateCheckResult {
                checked_at,
                status: "invalid_manifest".to_string(),
                current_version: cfg.installed_package_version.clone(),
                current_desktop_version: cfg.desktop_shell_version.clone(),
                latest_version: None,
                latest_desktop_version: None,
                manifest_url: safe_manifest_label,
                download_url: None,
                download_sha256: None,
                download_bytes: None,
                notes: String::new(),
                message: "远端版本清单不是有效的 JSON 格式，已忽略。".to_string(),
            };
        }
    };

    if let Err(code) = validate_manifest(&manifest, &cfg.trusted_update_origins, allow_loopback_http_for_test) {
        return UpdateCheckResult {
            checked_at,
            status: "untrusted".to_string(),
            current_version: cfg.installed_package_version.clone(),
            current_desktop_version: cfg.desktop_shell_version.clone(),
            latest_version: None,
            latest_desktop_version: None,
            manifest_url: safe_manifest_label,
            download_url: None,
            download_sha256: None,
            download_bytes: None,
            notes: String::new(),
            message: format!("版本清单校验未通过（{code}），已拒绝提供下载链接。"),
        };
    }

    let update_available = has_available_update(
        &cfg.installed_package_version,
        &cfg.desktop_shell_version,
        &manifest.version,
        manifest.desktop_version.as_deref(),
    );

    let clean_notes = manifest
        .notes
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(500)
        .collect::<String>();

    UpdateCheckResult {
        checked_at,
        status: if update_available {
            "update_available".to_string()
        } else {
            "up_to_date".to_string()
        },
        current_version: cfg.installed_package_version.clone(),
        current_desktop_version: cfg.desktop_shell_version.clone(),
        latest_version: Some(manifest.version.clone()),
        latest_desktop_version: manifest.desktop_version.clone(),
        manifest_url: safe_manifest_label,
        download_url: Some(manifest.zip.url),
        download_sha256: Some(manifest.zip.sha256.to_ascii_lowercase()),
        download_bytes: Some(manifest.zip.bytes),
        notes: clean_notes,
        message: if update_available {
            format!(
                "发现受信新版本 {}（当前 {}）。建议先点「安全停服准备升级」，再从受信源下载并原目录覆盖安装以保留数据与账号。",
                manifest.version, cfg.installed_package_version
            )
        } else {
            format!("当前已是最新受信任版本（{}）。", manifest.version)
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest(zip_url: &str, sha: &str) -> ReleaseManifest {
        ReleaseManifest {
            version: "0.5.0-win-native+abcdef123456".to_string(),
            desktop_version: Some("0.1.0".to_string()),
            notes: Some("Security & stability fixes".to_string()),
            zip: ReleaseZipMeta {
                url: zip_url.to_string(),
                bytes: 253_200_856,
                sha256: sha.to_string(),
            },
        }
    }

    #[test]
    fn validates_trusted_manifest_and_rejects_tampered_download_origin_or_sha() {
        let origins = vec!["https://szsp.suitbim.com.cn:7100".to_string()];
        let good_sha = "3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818";

        let ok = sample_manifest(
            "https://szsp.suitbim.com.cn:7100/happy/assets/windows/happy-client-worker-0.5.0-win-native+abcdef123456-win-x64.zip",
            good_sha,
        );
        assert!(validate_manifest(&ok, &origins, false).is_ok());

        let bad_origin = sample_manifest("https://evil.example/pkg.zip", good_sha);
        assert!(validate_manifest(&bad_origin, &origins, false).is_err());

        let bad_sha = sample_manifest(
            "https://szsp.suitbim.com.cn:7100/happy/assets/windows/pkg.zip",
            "not-a-valid-sha",
        );
        assert!(validate_manifest(&bad_sha, &origins, false).is_err());
    }

    #[test]
    fn detects_version_upgrade_accurately() {
        assert!(!has_available_update(
            "0.5.0-win-native+3634416a67a0",
            "0.1.0",
            "0.5.0-win-native+3634416a67a0",
            Some("0.1.0")
        ));
        assert!(has_available_update(
            "0.5.0-win-native+3634416a67a0",
            "0.1.0",
            "0.5.0-win-native+999999999999",
            Some("0.1.0")
        ));
        assert!(has_available_update(
            "0.5.0-win-native+3634416a67a0",
            "0.1.0",
            "0.5.0-win-native+3634416a67a0",
            Some("0.2.0")
        ));
    }

    #[tokio::test]
    async fn live_manifest_check_handles_update_uptodate_404_and_untrusted_origin() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{port}");
        let origin_c = origin.clone();

        tokio::spawn(async move {
            for _ in 0..4 {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let (status, body) = if first_line.contains("/new.json") {
                        (
                            "200 OK",
                            serde_json::json!({
                                "version": "0.5.0-win-native+999999999999",
                                "desktopVersion": "0.2.0",
                                "notes": "Updated release",
                                "zip": {
                                    "url": format!("{origin_c}/happy/assets/windows/pkg.zip"),
                                    "bytes": 1024,
                                    "sha256": "3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818"
                                }
                            })
                            .to_string(),
                        )
                    } else if first_line.contains("/same.json") {
                        (
                            "200 OK",
                            serde_json::json!({
                                "version": "0.5.0-win-native+3634416a67a0",
                                "desktopVersion": "0.1.0",
                                "zip": {
                                    "url": format!("{origin_c}/happy/assets/windows/pkg.zip"),
                                    "bytes": 1024,
                                    "sha256": "3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818"
                                }
                            })
                            .to_string(),
                        )
                    } else if first_line.contains("/tampered.json") {
                        (
                            "200 OK",
                            serde_json::json!({
                                "version": "0.5.0-win-native+999999999999",
                                "zip": {
                                    "url": "https://evil.example/malicious.zip",
                                    "bytes": 1024,
                                    "sha256": "3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818"
                                }
                            })
                            .to_string(),
                        )
                    } else {
                        ("404 Not Found", "not found".to_string())
                    };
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

        let dir = std::env::temp_dir().join(format!("happy-desktop-upd-test-{}", std::process::id()));
        let mut cfg = crate::config::load_resolved_config(&dir, Some("upd"));
        cfg.installed_package_version = "0.5.0-win-native+3634416a67a0".to_string();
        cfg.desktop_shell_version = "0.1.0".to_string();
        cfg.trusted_update_origins = vec![origin.clone()];

        // 1. Plain HTTP without test flag MUST be rejected as untrusted
        cfg.update_manifest_url = format!("{origin}/new.json");
        let rejected_http = check_trusted_update(&cfg, false).await;
        assert_eq!(rejected_http.status, "untrusted");

        // 2. Valid update available (with test loopback flag)
        let upd = check_trusted_update(&cfg, true).await;
        assert_eq!(upd.status, "update_available");
        assert_eq!(upd.latest_version.as_deref(), Some("0.5.0-win-native+999999999999"));

        // 3. Up to date
        cfg.update_manifest_url = format!("{origin}/same.json");
        let same = check_trusted_update(&cfg, true).await;
        assert_eq!(same.status, "up_to_date");

        // 4. Tampered download URL pointing to foreign origin MUST be blocked
        cfg.update_manifest_url = format!("{origin}/tampered.json");
        let tampered = check_trusted_update(&cfg, true).await;
        assert_eq!(tampered.status, "untrusted");
        assert!(tampered.download_url.is_none());

        // 5. Missing manifest (404) degrades gracefully
        cfg.update_manifest_url = format!("{origin}/missing.json");
        let missing = check_trusted_update(&cfg, true).await;
        assert_eq!(missing.status, "not_published");
    }
}
