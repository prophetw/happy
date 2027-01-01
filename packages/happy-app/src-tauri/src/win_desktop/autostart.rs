use serde::Serialize;
use std::path::Path;

use crate::security::sanitize_instance_name;

pub const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoStartStatus {
    pub enabled: bool,
    pub registry_value_name: String,
    pub command: String,
    pub supported: bool,
}

pub fn registry_value_name(instance_name: &str) -> String {
    format!("HappyDesktop_{}", sanitize_instance_name(instance_name))
}

pub fn build_autostart_command(exe_path: &Path, install_dir: &Path) -> String {
    let exe = exe_path.to_string_lossy().replace('"', "");
    let dir = install_dir.to_string_lossy().replace('"', "");
    format!("\"{exe}\" --install-dir \"{dir}\" --start-hidden")
}

#[cfg(windows)]
pub fn get_autostart_status(instance_name: &str, install_dir: &Path) -> AutoStartStatus {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let value_name = registry_value_name(instance_name);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let existing = hkcu
        .open_subkey(RUN_SUBKEY)
        .ok()
        .and_then(|key| key.get_value::<String, _>(&value_name).ok());
    let expected_dir = install_dir.to_string_lossy().to_ascii_lowercase();
    let enabled = existing
        .as_deref()
        .map(|cmd| !cmd.trim().is_empty() && cmd.to_ascii_lowercase().contains(&format!("--install-dir \"{expected_dir}\"")))
        .unwrap_or(false);
    AutoStartStatus {
        enabled,
        registry_value_name: value_name,
        command: existing.unwrap_or_default(),
        supported: true,
    }
}

#[cfg(windows)]
pub fn set_autostart(instance_name: &str, install_dir: &Path, enabled: bool) -> Result<AutoStartStatus, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let value_name = registry_value_name(instance_name);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(RUN_SUBKEY)
        .map_err(|e| format!("无法打开用户启动项注册表键: {e}"))?;

    let current = get_autostart_status(instance_name, install_dir);
    if !current.command.is_empty() && !current.enabled {
        return Err("同名启动项属于其他安装，已保留。请使用不同实例名。".into());
    }
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("无法解析当前可执行文件路径: {e}"))?;
        let exe_clean = crate::config::canonicalize_best_effort(&exe);
        let dir_clean = crate::config::canonicalize_best_effort(install_dir);
        let cmd = build_autostart_command(&exe_clean, &dir_clean);
        key.set_value(&value_name, &cmd)
            .map_err(|e| format!("写入用户开机自启项失败: {e}"))?;
    } else {
        match key.delete_value(&value_name) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("删除用户开机自启项失败: {err}")),
        }
    }

    Ok(get_autostart_status(instance_name, install_dir))
}

#[cfg(not(windows))]
pub fn get_autostart_status(instance_name: &str, _install_dir: &Path) -> AutoStartStatus {
    AutoStartStatus {
        enabled: false,
        registry_value_name: registry_value_name(instance_name),
        command: String::new(),
        supported: false,
    }
}

#[cfg(not(windows))]
pub fn set_autostart(instance_name: &str, install_dir: &Path, _enabled: bool) -> Result<AutoStartStatus, String> {
    Ok(get_autostart_status(instance_name, install_dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn formats_safe_per_instance_registry_entry() {
        assert_eq!(registry_value_name("default"), "HappyDesktop_default");
        assert_eq!(registry_value_name("qa/test 1"), "HappyDesktop_qa_test_1");
        let cmd = build_autostart_command(
            &PathBuf::from(r"C:\Users\Prophet\AppData\Local\HappyClientWorker\default\HappyDesktop.exe"),
            &PathBuf::from(r"C:\Users\Prophet\AppData\Local\HappyClientWorker\default"),
        );
        assert_eq!(
            cmd,
            r#""C:\Users\Prophet\AppData\Local\HappyClientWorker\default\HappyDesktop.exe" --install-dir "C:\Users\Prophet\AppData\Local\HappyClientWorker\default" --start-hidden"#
        );
    }

    #[cfg(windows)]
    #[test]
    fn toggles_isolated_hkcu_run_entry_and_cleans_up() {
        let inst = format!("unit_test_{}", std::process::id());
        let dir = std::env::temp_dir().join(format!("happy-desktop-auto-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let before = get_autostart_status(&inst, &dir);
        assert!(!before.enabled);

        let on = set_autostart(&inst, &dir, true).unwrap();
        assert!(on.enabled);
        assert!(on.command.contains("--start-hidden"));
        assert!(on.command.contains("--install-dir"));

        let off = set_autostart(&inst, &dir, false).unwrap();
        assert!(!off.enabled);
        assert!(off.command.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
