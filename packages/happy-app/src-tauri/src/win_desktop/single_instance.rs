use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceSignal {
    ShowMain,
    ShowControl,
    QuitDesktop,
}

pub fn mutex_name_for_hash(instance_hash: &str) -> String {
    format!("Local\\HappyDesktop_Mutex_{instance_hash}")
}

pub fn event_name_for_hash(instance_hash: &str, signal: InstanceSignal) -> String {
    let suffix = match signal {
        InstanceSignal::ShowMain => "Show",
        InstanceSignal::ShowControl => "Control",
        InstanceSignal::QuitDesktop => "Quit",
    };
    format!("Local\\HappyDesktop_{suffix}_{instance_hash}")
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForMultipleObjects, EVENT_MODIFY_STATE,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub struct SingleInstanceGuard {
        mutex: HANDLE,
        show_event: HANDLE,
        control_event: HANDLE,
        quit_event: HANDLE,
        stop_flag: Arc<AtomicBool>,
    }

    unsafe impl Send for SingleInstanceGuard {}
    unsafe impl Sync for SingleInstanceGuard {}

    impl SingleInstanceGuard {
        pub fn acquire(instance_hash: &str) -> Result<Option<Self>, String> {
            let m_wide = to_wide(&mutex_name_for_hash(instance_hash));
            let mutex = unsafe { CreateMutexW(None, false, PCWSTR(m_wide.as_ptr())) }
                .map_err(|e| format!("CreateMutexW failed: {e}"))?;
            let last_err = unsafe { GetLastError() };
            if last_err == ERROR_ALREADY_EXISTS {
                unsafe {
                    let _ = CloseHandle(mutex);
                }
                return Ok(None);
            }

            let show_w = to_wide(&event_name_for_hash(instance_hash, InstanceSignal::ShowMain));
            let ctrl_w = to_wide(&event_name_for_hash(instance_hash, InstanceSignal::ShowControl));
            let quit_w = to_wide(&event_name_for_hash(instance_hash, InstanceSignal::QuitDesktop));

            let show_event = unsafe { CreateEventW(None, false, false, PCWSTR(show_w.as_ptr())) }
                .map_err(|e| format!("CreateEventW(show) failed: {e}"))?;
            let control_event = unsafe { CreateEventW(None, false, false, PCWSTR(ctrl_w.as_ptr())) }
                .map_err(|e| format!("CreateEventW(control) failed: {e}"))?;
            let quit_event = unsafe { CreateEventW(None, false, false, PCWSTR(quit_w.as_ptr())) }
                .map_err(|e| format!("CreateEventW(quit) failed: {e}"))?;

            Ok(Some(Self {
                mutex,
                show_event,
                control_event,
                quit_event,
                stop_flag: Arc::new(AtomicBool::new(false)),
            }))
        }

        pub fn start_listener<F>(&self, callback: F)
        where
            F: Fn(InstanceSignal) + Send + 'static,
        {
            let h_show = self.show_event.0 as usize;
            let h_ctrl = self.control_event.0 as usize;
            let h_quit = self.quit_event.0 as usize;
            let stop = Arc::clone(&self.stop_flag);
            std::thread::spawn(move || {
                let handles = [
                    HANDLE(h_show as *mut core::ffi::c_void),
                    HANDLE(h_ctrl as *mut core::ffi::c_void),
                    HANDLE(h_quit as *mut core::ffi::c_void),
                ];
                while !stop.load(Ordering::Relaxed) {
                    let res = unsafe { WaitForMultipleObjects(&handles, false, 350) };
                    if res == WAIT_OBJECT_0 {
                        callback(InstanceSignal::ShowMain);
                    } else if res.0 == WAIT_OBJECT_0.0 + 1 {
                        callback(InstanceSignal::ShowControl);
                    } else if res.0 == WAIT_OBJECT_0.0 + 2 {
                        callback(InstanceSignal::QuitDesktop);
                        break;
                    }
                }
            });
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            self.stop_flag.store(true, Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(40));
            unsafe {
                let _ = CloseHandle(self.show_event);
                let _ = CloseHandle(self.control_event);
                let _ = CloseHandle(self.quit_event);
                let _ = CloseHandle(self.mutex);
            }
        }
    }

    pub fn signal_existing(instance_hash: &str, signal: InstanceSignal) -> bool {
        let name = to_wide(&event_name_for_hash(instance_hash, signal));
        match unsafe { OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(name.as_ptr())) } {
            Ok(handle) => {
                let ok = unsafe { SetEvent(handle) }.is_ok();
                unsafe {
                    let _ = CloseHandle(handle);
                }
                ok
            }
            Err(_) => false,
        }
    }

    /// Wait up to `timeout` for an existing desktop instance to release its mutex (used by `--quit-desktop`).
    pub fn wait_until_exited(instance_hash: &str, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if let Ok(Some(guard)) = SingleInstanceGuard::acquire(instance_hash) {
                drop(guard);
                return true;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        false
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub struct SingleInstanceGuard;
    impl SingleInstanceGuard {
        pub fn acquire(_instance_hash: &str) -> Result<Option<Self>, String> {
            Ok(Some(Self))
        }
        pub fn start_listener<F>(&self, _callback: F)
        where
            F: Fn(InstanceSignal) + Send + 'static,
        {
        }
    }
    pub fn signal_existing(_instance_hash: &str, _signal: InstanceSignal) -> bool {
        false
    }
    pub fn wait_until_exited(_instance_hash: &str, _timeout: Duration) -> bool {
        true
    }
}

pub use imp::{signal_existing, wait_until_exited, SingleInstanceGuard};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_ipc_keys_are_distinct_and_local_scoped() {
        assert_eq!(mutex_name_for_hash("0123456789abcdef"), "Local\\HappyDesktop_Mutex_0123456789abcdef");
        assert_eq!(
            event_name_for_hash("0123456789abcdef", InstanceSignal::ShowMain),
            "Local\\HappyDesktop_Show_0123456789abcdef"
        );
        assert_eq!(
            event_name_for_hash("0123456789abcdef", InstanceSignal::ShowControl),
            "Local\\HappyDesktop_Control_0123456789abcdef"
        );
        assert_eq!(
            event_name_for_hash("0123456789abcdef", InstanceSignal::QuitDesktop),
            "Local\\HappyDesktop_Quit_0123456789abcdef"
        );
    }

    #[cfg(windows)]
    #[test]
    fn single_instance_mutex_blocks_duplicate_and_allows_distinct_instances() {
        let hash_a = format!("testa{:08x}", std::process::id());
        let hash_b = format!("testb{:08x}", std::process::id());
        let guard_a = SingleInstanceGuard::acquire(&hash_a).unwrap();
        assert!(guard_a.is_some());
        let dup_a = SingleInstanceGuard::acquire(&hash_a).unwrap();
        assert!(dup_a.is_none());
        let guard_b = SingleInstanceGuard::acquire(&hash_b).unwrap();
        assert!(guard_b.is_some());
        assert!(signal_existing(&hash_a, InstanceSignal::ShowMain));
        drop(guard_a);
        drop(guard_b);
        let reacquired = SingleInstanceGuard::acquire(&hash_a).unwrap();
        assert!(reacquired.is_some());
    }
}
