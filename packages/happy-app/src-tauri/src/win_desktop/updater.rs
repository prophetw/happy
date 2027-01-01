use reqwest::redirect::Policy;
use reqwest::Client;
use ring::signature;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::config::ResolvedDesktopConfig;
use crate::security::validate_trusted_https_url;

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
    pub build_number: Option<u64>,
    pub desktop_version: Option<String>,
    pub zip: ReleaseZipMeta,
    pub installer: Option<ReleaseZipMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: String,
    pub latest_version: Option<String>,
    pub latest_build: Option<u64>,
    pub message: String,
    #[serde(skip)]
    installer: Option<ReleaseZipMeta>,
}

impl UpdateCheckResult {
    fn unavailable(status: &str, message: &str) -> Self {
        Self {
            status: status.into(),
            message: message.into(),
            latest_version: None,
            latest_build: None,
            installer: None,
        }
    }
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'))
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
    validate_trusted_https_url(
        &manifest.zip.url,
        trusted_origins,
        allow_loopback_http_for_test,
    )?;
    if manifest.zip.bytes == 0 || manifest.zip.bytes > 4 * 1024 * 1024 * 1024 {
        return Err("INVALID_ZIP_SIZE".to_string());
    }
    if !is_valid_sha256_hex(&manifest.zip.sha256) {
        return Err("INVALID_ZIP_SHA256".to_string());
    }
    Ok(())
}

// SHA, prerelease labels and the independent desktop shell version are not ordered.
fn version_key(label: &str, build: Option<u64>) -> Option<(u64, u64, u64, u64)> {
    let version = semver::Version::parse(label.trim()).ok()?;
    Some((
        version.major,
        version.minor,
        version.patch,
        build.filter(|n| *n > 0)?,
    ))
}

pub fn has_available_update(
    current_pkg: &str,
    current_build: Option<u64>,
    remote_pkg: &str,
    remote_build: Option<u64>,
) -> bool {
    match (
        version_key(current_pkg, current_build),
        version_key(remote_pkg, remote_build),
    ) {
        (Some(current), Some(remote)) => remote > current,
        _ => false,
    }
}

const KEY: &str = include_str!("update-ed25519.pub");
const BAD_SIGNATURE: &str = "更新清单签名无效，已拒绝升级。";

fn unhex<const N: usize>(s: &str) -> Option<[u8; N]> {
    if s.len() != 2 * N || !s.is_ascii() {
        return None;
    }
    let mut result = [0; N];
    for (i, v) in result.iter_mut().enumerate() {
        *v = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(result)
}

// Verify every field of the parsed object, then consume that same object.
// The builder emits compact UTF-8 JSON sorted recursively, excluding signature.
fn signed(mut value: serde_json::Value, public: &[u8]) -> bool {
    let Some(sig) = value
        .as_object_mut()
        .and_then(|o| o.remove("signature"))
        .and_then(|s| unhex::<64>(s.as_str()?))
    else {
        return false;
    };
    value.sort_all_objects();
    signature::UnparsedPublicKey::new(&signature::ED25519, public)
        .verify(value.to_string().as_bytes(), &sig)
        .is_ok()
}

fn client(cfg: &ResolvedDesktopConfig, timeout: u64) -> Result<Client, reqwest::Error> {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(timeout))
        .connect_timeout(Duration::from_secs(6))
        .redirect(Policy::none());
    if let Ok(pem) = fs::read(&cfg.ca_cert_path) {
        if let Ok(cert) = reqwest::Certificate::from_pem(&pem) {
            builder = builder.add_root_certificate(cert);
        }
    }
    builder.build()
}

fn evaluate(
    cfg: &ResolvedDesktopConfig,
    test: bool,
    value: serde_json::Value,
    public: &[u8],
) -> UpdateCheckResult {
    let reject = UpdateCheckResult::unavailable;
    let Ok(manifest) = serde_json::from_value::<ReleaseManifest>(value.clone()) else {
        return reject("invalid_manifest", "无法读取更新清单。");
    };
    if validate_manifest(&manifest, &cfg.trusted_update_origins, test).is_err() {
        return reject("untrusted", "更新清单地址或文件信息不可信，已拒绝升级。");
    }
    let newer = has_available_update(
        &cfg.installed_package_version,
        cfg.installed_build_number,
        &manifest.version,
        manifest.build_number,
    );
    // The old public feed has no signature or installer. It can never enable an update.
    if (newer || manifest.installer.is_some() || value.get("signature").is_some())
        && !signed(value, public)
    {
        return reject("untrusted", BAD_SIGNATURE);
    }
    if !newer {
        return reject("up_to_date", "没有更高的可用构建，已保留当前版本。");
    }
    let Some(file) = manifest.installer else {
        return reject("untrusted", "缺少已签名的安装器。");
    };
    if validate_trusted_https_url(&file.url, &cfg.trusted_update_origins, test).is_err()
        || !file.url.ends_with(".exe")
        || !is_valid_sha256_hex(&file.sha256)
        || !(1..=1024 * 1024 * 1024).contains(&file.bytes)
    {
        return reject("untrusted", "安装器来源或文件信息无效。");
    }
    UpdateCheckResult {
        status: "update_available".into(),
        latest_version: Some(manifest.version),
        latest_build: manifest.build_number,
        message: format!(
            "已验证更新清单 · {:.1} MiB。更新将保留账号与工作目录，完成后自动重启。",
            file.bytes as f64 / 1048576.0
        ),
        installer: Some(file),
    }
}

pub async fn check_trusted_update(cfg: &ResolvedDesktopConfig, test: bool) -> UpdateCheckResult {
    let reject = UpdateCheckResult::unavailable;
    let Ok(url) =
        validate_trusted_https_url(&cfg.update_manifest_url, &cfg.trusted_update_origins, test)
    else {
        return reject("untrusted", "更新来源不可信。");
    };
    let offline = || reject("offline", "暂时无法连接更新服务，请稍后重试。");
    let Ok(http) = client(cfg, 8) else {
        return offline();
    };
    let Ok(mut response) = http.get(url).send().await else {
        return offline();
    };
    if response.status().as_u16() == 404 {
        return reject("not_published", "尚未发布更新。");
    }
    if !response.status().is_success() {
        return offline();
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 65536 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return reject("invalid_manifest", "更新清单超限或传输中断。"),
        }
    }
    let Ok(value) = serde_json::from_slice(&bytes) else {
        return reject("invalid_manifest", "更新清单格式无效。");
    };
    evaluate(
        cfg,
        test,
        value,
        &unhex::<32>(KEY.trim()).expect("invalid embedded update public key"),
    )
}

pub fn setup_path(cfg: &ResolvedDesktopConfig, build: u64) -> PathBuf {
    std::env::temp_dir().join(format!("HappyUpdate-{}-{build}.exe", cfg.instance_key_hash))
}

const BAD_HASH: &str = "安装器 SHA-256 或长度不匹配，已拒绝执行。";
const DOWNLOAD_ERROR: &str = "更新下载失败，请检查网络或可用磁盘空间后重试。";

fn verify_file(path: &Path, meta: &ReleaseZipMeta) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ: deny writes/deletion through CreateProcess.
    }
    let mut file = options.open(path).map_err(|_| BAD_HASH)?;
    let mut sha = Sha256::new();
    let size = io::copy(&mut file, &mut sha).map_err(|_| BAD_HASH)?;
    if size != meta.bytes || !format!("{:x}", sha.finalize()).eq_ignore_ascii_case(&meta.sha256) {
        return Err(BAD_HASH.into());
    }
    Ok(file)
}

pub async fn install<F: Fn(&str)>(
    cfg: &ResolvedDesktopConfig,
    update: UpdateCheckResult,
    test: bool,
    progress: F,
) -> Result<(), String> {
    let meta = update.installer.ok_or(BAD_SIGNATURE)?;
    let build = update.latest_build.ok_or(BAD_SIGNATURE)?;
    let version = update.latest_version.ok_or(BAD_SIGNATURE)?;
    if cfg.runtime_mode != "windows"
        || !has_available_update(
            &cfg.installed_package_version,
            cfg.installed_build_number,
            &version,
            Some(build),
        )
    {
        return Err("当前安装无需升级。".into());
    }
    let url = validate_trusted_https_url(&meta.url, &cfg.trusted_update_origins, test)?;
    let mut resp = client(cfg, 600)
        .map_err(|_| DOWNLOAD_ERROR)?
        .get(url)
        .send()
        .await
        .map_err(|_| DOWNLOAD_ERROR)?;
    if resp.status().as_u16() != 200 || resp.content_length().is_some_and(|n| n != meta.bytes) {
        return Err(BAD_HASH.into());
    }
    let path = setup_path(cfg, build);
    let dest = fs::File::create_new(&path).map_err(|_| "无法创建更新文件，请检查临时目录。")?;
    let result = async {
        let mut file = io::BufWriter::new(dest);
        let mut size = 0;
        let mut last = 0;
        while let Some(chunk) = resp.chunk().await.map_err(|_| DOWNLOAD_ERROR)? {
            size += chunk.len() as u64;
            if size > meta.bytes {
                return Err(BAD_HASH.to_string());
            }
            file.write_all(&chunk).map_err(|_| DOWNLOAD_ERROR)?;
            let pct = size * 100 / meta.bytes;
            if pct >= last + 5 {
                progress(&format!("正在下载更新 · {pct}%"));
                last = pct;
            }
        }
        file.flush().map_err(|_| DOWNLOAD_ERROR)?;
        drop(file);
        progress("正在校验安装器 SHA-256…");
        let lock = verify_file(&path, &meta)?;
        crate::service::append_desktop_log(
            Path::new(&cfg.install_dir),
            "INFO",
            &format!("Update verified: Ed25519 + SHA-256, build={build} bytes={size}"),
        );
        progress("校验通过，正在安装。Happy 将自动重启…");
        let mut child = std::process::Command::new(&path)
            .args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"])
            .arg(format!("/DIR={}", cfg.install_dir))
            .current_dir(std::env::temp_dir())
            .spawn()
            .map_err(|_| "无法启动安装器。")?;
        drop(lock);
        // On success setup closes this instance via the existing maintenance signal.
        while child
            .try_wait()
            .map_err(|_| "无法获取安装状态。")?
            .is_none()
        {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        Err("升级未完成。请等待任务结束并检查文件占用后重试。".to_string())
    }
    .await;
    let _ = fs::remove_file(path);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest(zip_url: &str, sha: &str) -> ReleaseManifest {
        ReleaseManifest {
            version: "0.5.0-win-native+abcdef123456".to_string(),
            build_number: Some(2),
            desktop_version: Some("0.1.0".to_string()),
            installer: None,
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
    fn signed_updates_bind_version_source_and_hash() {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let pair = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let public = pair.public_key().as_ref();
        let mut cfg = crate::config::load_resolved_config(&std::env::temp_dir(), Some("signed"));
        cfg.installed_package_version = "0.5.0".into();
        cfg.installed_build_number = Some(1);
        cfg.trusted_update_origins = vec!["https://example.org".into()];
        let mut value = serde_json::json!({"version":"0.5.0","buildNumber":2,
            "zip":{"url":"https://example.org/test.zip","sha256":"a".repeat(64),"bytes":10},
            "installer":{"url":"https://example.org/setup.exe","sha256":"b".repeat(64),"bytes":20}});
        value.sort_all_objects();
        let signature = pair.sign(value.to_string().as_bytes());
        value["signature"] = signature
            .as_ref()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>()
            .into();
        assert_eq!(
            evaluate(&cfg, false, value.clone(), public).status,
            "update_available"
        );
        for path in [
            "/installer/url",
            "/installer/sha256",
            "/version",
            "/signature",
        ] {
            let mut bad = value.clone();
            *bad.pointer_mut(path).unwrap() = "tampered".into();
            assert!(evaluate(&cfg, false, bad, public).installer.is_none());
        }
        value["buildNumber"] = 42.into();
        assert_eq!(evaluate(&cfg, false, value, public).status, "untrusted");
    }

    #[test]
    fn downloaded_executable_must_match_signed_size_and_hash() {
        let path = std::env::temp_dir().join(format!("happy-check-{}", std::process::id()));
        fs::write(&path, b"good").unwrap();
        let mut meta = ReleaseZipMeta {
            url: String::new(),
            bytes: 4,
            sha256: format!("{:x}", Sha256::digest(b"good")),
        };
        assert!(verify_file(&path, &meta).is_ok());
        meta.bytes = 5;
        assert!(verify_file(&path, &meta).is_err());
        meta.bytes = 4;
        fs::write(&path, b"evil").unwrap();
        assert!(verify_file(&path, &meta).is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn detects_version_upgrade_accurately() {
        let current = "0.9.0-win-native+ffffffffffff";
        let other = "0.9.0-win-native+000000000000";
        assert!(has_available_update(current, Some(9), other, Some(10)));
        assert!(has_available_update(current, Some(99), "0.10.0", Some(1)));
        assert!(!has_available_update(current, Some(9), "0.8.99", Some(100)));
        for build in [None, Some(0), Some(8), Some(9)] {
            assert!(!has_available_update(current, Some(9), other, build));
        }
        assert!(!has_available_update(current, Some(9), "1.0.0", None));
        assert!(!has_available_update(current, None, other, Some(10)));
        assert!(!has_available_update("unknown", Some(2), other, Some(10)));
        assert!(!has_available_update(current, Some(9), "1.2", Some(10)));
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
                                "buildNumber": 11,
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
                                "desktopVersion": "9.0.0",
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

        let dir =
            std::env::temp_dir().join(format!("happy-desktop-upd-test-{}", std::process::id()));
        let mut cfg = crate::config::load_resolved_config(&dir, Some("upd"));
        cfg.installed_package_version = "0.5.0-win-native+3634416a67a0".to_string();
        cfg.installed_build_number = Some(10);
        cfg.desktop_shell_version = "0.1.0".to_string();
        cfg.trusted_update_origins = vec![origin.clone()];

        // 1. Plain HTTP without test flag MUST be rejected as untrusted
        cfg.update_manifest_url = format!("{origin}/new.json");
        let rejected_http = check_trusted_update(&cfg, false).await;
        assert_eq!(rejected_http.status, "untrusted");

        // 2. Test transport must not bypass signature verification.
        let upd = check_trusted_update(&cfg, true).await;
        assert_eq!(upd.status, "untrusted");
        assert!(upd.installer.is_none());

        // 3. Up to date
        cfg.update_manifest_url = format!("{origin}/same.json");
        let same = check_trusted_update(&cfg, true).await;
        assert_eq!(same.status, "up_to_date");
        assert!(same.installer.is_none());

        // 4. Tampered download URL pointing to foreign origin MUST be blocked
        cfg.update_manifest_url = format!("{origin}/tampered.json");
        let tampered = check_trusted_update(&cfg, true).await;
        assert_eq!(tampered.status, "untrusted");
        assert!(tampered.installer.is_none());

        // 5. Missing manifest (404) degrades gracefully
        cfg.update_manifest_url = format!("{origin}/missing.json");
        let missing = check_trusted_update(&cfg, true).await;
        assert_eq!(missing.status, "not_published");
    }
}
