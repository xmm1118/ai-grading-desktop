//! AI 接口 Key：只存在本机配置目录的 aikey.bin 里，不进考试文件、不写日志。
//! Windows 上用 DPAPI（CryptProtectData，绑定当前 Windows 用户）加密；其他系统（只用于开发测试）做 base64 混淆。
use base64::Engine;
use std::path::Path;

#[cfg(windows)]
fn protect(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // CRYPTPROTECT_UI_FORBIDDEN = 0x1
        let ok = if encrypt {
            CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0x1, &mut out)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0x1, &mut out)
        };
        if ok == 0 || out.pbData.is_null() {
            return Err("本机加密失败".into());
        }
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData as _);
        Ok(v)
    }
}

#[cfg(not(windows))]
fn protect(data: &[u8], _encrypt: bool) -> Result<Vec<u8>, String> {
    // 开发用：异或混淆（非 Windows 版本不对外发）
    Ok(data.iter().enumerate().map(|(i, b)| b ^ (0x5a ^ (i as u8).wrapping_mul(31))).collect())
}

pub fn save(path: &Path, key: &str) -> Result<(), String> {
    if key.is_empty() {
        let _ = std::fs::remove_file(path);
        return Ok(());
    }
    let enc = protect(key.as_bytes(), true)?;
    let s = base64::engine::general_purpose::STANDARD.encode(enc);
    crate::store::write_atomic(path, format!("v1:{}", s).as_bytes())
}

pub fn load(path: &Path) -> Option<String> {
    let s = std::fs::read_to_string(path).ok()?;
    let b = s.strip_prefix("v1:")?;
    let raw = base64::engine::general_purpose::STANDARD.decode(b.trim()).ok()?;
    let dec = protect(&raw, false).ok()?;
    String::from_utf8(dec).ok().filter(|k| !k.is_empty())
}
