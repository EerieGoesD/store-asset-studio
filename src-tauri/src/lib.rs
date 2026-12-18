use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::path::Path;
use tauri::{AppHandle, Manager};

mod licensing;

// The same words are in shell.js's paywall; the page shows this if it ever
// reaches the Rust side.
const TRIAL_OVER: &str = "Your free trial has ended. Buy Store Asset Studio to keep using it.";

// Saving writes many files in a row, so one yes from the store covers the
// next two minutes instead of asking again for every file.
async fn may_save(app: &AppHandle) -> Result<(), String> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static LAST_YES: Mutex<Option<Instant>> = Mutex::new(None);
    if let Some(at) = *LAST_YES.lock().unwrap() {
        if at.elapsed() < Duration::from_secs(120) {
            return Ok(());
        }
    }
    if licensing::has_access(app).await {
        *LAST_YES.lock().unwrap() = Some(Instant::now());
        Ok(())
    } else {
        Err(TRIAL_OVER.into())
    }
}

/// Write raw bytes (base64-encoded over the IPC bridge) to an absolute path the
/// user already chose via the native save dialog. Keeping the write in a custom
/// command avoids the fs-plugin path-scope machinery entirely.
#[tauri::command]
async fn write_file(app: AppHandle, path: String, data: String) -> Result<(), String> {
    may_save(&app).await?;
    let bytes = BASE64.decode(data.as_bytes()).map_err(|e| e.to_string())?;
    // Create parent directories so folder-mode writes (e.g. <dir>/Assets/x.png) succeed.
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(())
}

// ── Shell: version, theme, usage ──────────────────────────────────────────
#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

// True in `tauri dev`, false in every release build.
#[tauri::command]
fn dev_build() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let t = if theme == "light" {
        tauri::Theme::Light
    } else {
        tauri::Theme::Dark
    };
    window.set_theme(Some(t)).map_err(|e| e.to_string())
}

// What the app keeps on this computer, without the web view's own folders,
// which the system manages.
#[tauri::command]
fn cache_size(app: AppHandle) -> u64 {
    fn walk(p: &Path) -> u64 {
        let mut total = 0;
        if let Ok(rd) = std::fs::read_dir(p) {
            for e in rd.filter_map(|e| e.ok()) {
                let path = e.path();
                if path.is_dir() {
                    if path
                        .file_name()
                        .map_or(false, |n| n == "EBWebView" || n == "WebKit")
                    {
                        continue;
                    }
                    total += walk(&path);
                } else if let Ok(m) = e.metadata() {
                    total += m.len();
                }
            }
        }
        total
    }
    match app.path().app_local_data_dir() {
        Ok(dir) => walk(&dir),
        Err(_) => 0,
    }
}

#[tauri::command]
fn usage() -> (String, String) {
    read_usage()
}
/// What the app itself is costing the machine right now: share of the
/// processor since the last look, and share of the memory in use.
#[cfg(windows)]
fn read_usage() -> (String, String) {
    use std::sync::Mutex;
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::SystemInformation::{
        GetSystemInfo, GlobalMemoryStatusEx, MEMORYSTATUSEX, SYSTEM_INFO,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    static LAST: Mutex<Option<(u64, std::time::Instant)>> = Mutex::new(None);
    let hundred_ns = |time: FILETIME| {
        ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64
    };

    unsafe {
        let process = GetCurrentProcess();
        let (mut created, mut exited, mut kernel, mut user) = Default::default();
        let cpu = if GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user).is_ok() {
            let busy = hundred_ns(kernel) + hundred_ns(user);
            let now = std::time::Instant::now();
            let mut cores = SYSTEM_INFO::default();
            GetSystemInfo(&mut cores);
            let cores = cores.dwNumberOfProcessors.max(1) as f64;

            let mut last = LAST.lock().ok();
            let share = match last.as_ref().and_then(|slot| slot.as_ref()) {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(*was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(*was_busy) as f64 / 10_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            if let Some(slot) = last.as_mut() {
                **slot = Some((busy, now));
            }
            format!("{:.1}%", share)
        } else {
            "n/a".to_string()
        };

        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let mut total = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        let ram = if GetProcessMemoryInfo(process, &mut counters, size).is_ok()
            && GlobalMemoryStatusEx(&mut total).is_ok()
            && total.ullTotalPhys > 0
        {
            format!("{:.1}%", counters.WorkingSetSize as f64 / total.ullTotalPhys as f64 * 100.0)
        } else {
            "n/a".to_string()
        };

        (cpu, ram)
    }
}

#[cfg(target_os = "macos")]
fn read_usage() -> (String, String) {
    use std::sync::Mutex;
    use std::time::Instant;

    static LAST: Mutex<Option<(u64, Instant)>> = Mutex::new(None);

    unsafe {
        let mut info: libc::rusage_info_v2 = std::mem::zeroed();
        let ok = libc::proc_pid_rusage(
            std::process::id() as i32,
            libc::RUSAGE_INFO_V2,
            &mut info as *mut _ as *mut *mut libc::c_void,
        ) == 0;
        if !ok {
            return ("n/a".into(), "n/a".into());
        }

        let busy = info.ri_user_time + info.ri_system_time;
        let now = Instant::now();
        let cores = libc::sysconf(libc::_SC_NPROCESSORS_ONLN).max(1) as f64;

        let cpu = {
            let mut slot = LAST.lock().unwrap();
            let share = match *slot {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(was_busy) as f64 / 1_000_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            *slot = Some((busy, now));
            format!("{share:.1}%")
        };

        let mut total: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let got = libc::sysctlbyname(
            b"hw.memsize\0".as_ptr() as *const _,
            &mut total as *mut _ as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        ) == 0;
        let ram = if got && total > 0 {
            format!("{:.1}%", info.ri_phys_footprint as f64 / total as f64 * 100.0)
        } else {
            "n/a".to_string()
        };

        (cpu, ram)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn read_usage() -> (String, String) {
    ("n/a".to_string(), "n/a".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // The App Store purchase (Mac App Store build).
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_iap::init());
    builder
        .invoke_handler(tauri::generate_handler![
            write_file,
            app_version,
            dev_build,
            set_window_theme,
            cache_size,
            usage,
            licensing::iap_status,
            licensing::iap_price,
            licensing::iap_start_trial,
            licensing::iap_buy,
            licensing::iap_restore
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
