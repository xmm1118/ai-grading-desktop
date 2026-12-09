//! Windows：用 ShellExecuteW 打开安装包 / 网页（v0.2.2）。
//! 以前用 cmd /C start 或 CreateProcess 启动安装包，有的电脑报 os error 740（ERROR_ELEVATION_REQUIRED）。
//! ShellExecuteW 的 "open" 会让系统自己判断要不要弹 UAC；如果仍然失败（740 / 拒绝访问），再用 "runas" 明确请求提升。
#![cfg(windows)]
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 返回 Ok(()) 或 Err(Windows 错误码)
fn shell(verb: &str, file: &str, params: &str, dir: Option<&str>) -> Result<(), u32> {
    let (v, f, p) = (wide(verb), wide(file), wide(params));
    let d = dir.map(wide);
    let r = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            v.as_ptr(),
            f.as_ptr(),
            if params.is_empty() { std::ptr::null() } else { p.as_ptr() },
            d.as_ref().map(|x| x.as_ptr()).unwrap_or(std::ptr::null()),
            SW_SHOWNORMAL,
        )
    } as isize;
    if r > 32 {
        return Ok(());
    }
    let e = unsafe { GetLastError() };
    Err(if e != 0 { e } else { r as u32 })
}

const ELEVATION_REQUIRED: u32 = 740;
const ACCESS_DENIED: u32 = 5;
const CANCELLED: u32 = 1223;

/// 打开安装包：先 "open"，740 / 拒绝访问时用 "runas" 重试
pub fn run_installer(path: &str, params: &str) -> Result<(), String> {
    let dir = std::path::Path::new(path).parent().map(|d| d.to_string_lossy().to_string());
    let first = shell("open", path, params, dir.as_deref());
    let r = match first {
        Err(e) if e == ELEVATION_REQUIRED || e == ACCESS_DENIED => shell("runas", path, params, dir.as_deref()),
        x => x,
    };
    r.map_err(|e| match e {
        CANCELLED => "安装需要管理员权限，这次没有允许（可以再点一次「下载并安装」，或用「手动下载」）".to_string(),
        _ => format!("打不开安装包：{} (os error {e})", std::io::Error::from_raw_os_error(e as i32)),
    })
}

/// 用默认浏览器打开网页
pub fn open_url(url: &str) -> Result<(), String> {
    shell("open", url, "", None).map_err(|e| format!("打不开网页 (os error {e})"))
}
