fn main() {
  #[cfg(feature = "windows-shell")]
  {
    println!("cargo:rerun-if-changed=tauri.win-desktop.conf.json");
    println!("cargo:rerun-if-changed=capabilities/win-desktop-local.json");
    println!("cargo:rerun-if-changed=win-shell-ui");
    if std::env::var_os("TAURI_CONFIG").is_none() {
      if let Ok(raw) = std::fs::read_to_string("tauri.win-desktop.conf.json") {
        std::env::set_var("TAURI_CONFIG", raw);
      }
    }
    let attrs = tauri_build::Attributes::new()
      .windows_attributes(tauri_build::WindowsAttributes::new().window_icon_path("icons/icon.ico"));
    tauri_build::try_build(attrs).expect("failed to run tauri-build for windows-shell");
  }
  #[cfg(not(feature = "windows-shell"))]
  {
    tauri_build::build();
  }
}
