//! .doc（旧版 Word）→ .docx：本机有 LibreOffice 就用它（命令行无界面转换）；
//! 没有就试 Microsoft Word / WPS 文字（PowerShell 调 COM 另存为 docx）。都没有返回 NOT_FOUND，页面提示另存为 .docx。
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

#[cfg(windows)]
fn hide(c: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    c.creation_flags(0x0800_0000) // CREATE_NO_WINDOW：不弹黑框
}
#[cfg(not(windows))]
fn hide(c: &mut Command) -> &mut Command {
    c
}

fn run(mut c: Command, secs: u64) -> bool {
    hide(&mut c);
    let Ok(mut ch) = c.spawn() else { return false };
    let t0 = Instant::now();
    loop {
        match ch.try_wait() {
            Ok(Some(st)) => return st.success(),
            Ok(None) => {
                if t0.elapsed() > Duration::from_secs(secs) {
                    let _ = ch.kill();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(_) => return false,
        }
    }
}

fn soffice_candidates() -> Vec<PathBuf> {
    let mut v = vec![];
    if let Ok(p) = std::env::var("AIYJ_SOFFICE") {
        v.push(PathBuf::from(p));
    }
    #[cfg(windows)]
    for base in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Ok(pf) = std::env::var(base) {
            v.push(Path::new(&pf).join("LibreOffice").join("program").join("soffice.exe"));
        }
    }
    #[cfg(not(windows))]
    {
        v.push(PathBuf::from("/usr/bin/soffice"));
        v.push(PathBuf::from("/usr/bin/libreoffice"));
    }
    v
}

pub fn find_soffice() -> Option<PathBuf> {
    soffice_candidates().into_iter().find(|p| p.exists())
}

const PS: &str = r#"
param([string]$in, [string]$out)
$ErrorActionPreference = 'Stop'
foreach ($id in @('Word.Application', 'KWPS.Application', 'WPS.Application')) {
  try { $w = New-Object -ComObject $id } catch { continue }
  try { $w.Visible = $false } catch {}
  try { $w.DisplayAlerts = 0 } catch {}
  $d = $null
  try {
    $d = $w.Documents.Open($in, $false, $true)
    try { $d.SaveAs2($out, 16) } catch { $d.SaveAs($out, 16) }
    $d.Close($false); $w.Quit()
    if (Test-Path $out) { Write-Output $id; exit 0 }
  } catch {
    try { if ($d) { $d.Close($false) } } catch {}
    try { $w.Quit() } catch {}
  }
}
exit 3
"#;

/// 返回（docx 字节，用的工具）
pub fn doc_to_docx(bytes: &[u8]) -> Result<(Vec<u8>, String), String> {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!(
        "aiyj-conv-{}-{}",
        std::process::id(),
        N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let input = dir.join("input.doc");
    let output = dir.join("input.docx");
    std::fs::write(&input, bytes).map_err(|e| e.to_string())?;
    let mut via = String::new();
    if let Some(so) = find_soffice() {
        let mut c = Command::new(&so);
        c.arg("--headless")
            .arg("--norestore")
            .arg(format!("-env:UserInstallation=file:///{}", dir.join("lo-profile").to_string_lossy().replace('\\', "/").trim_start_matches('/')))
            .arg("--convert-to")
            .arg("docx")
            .arg("--outdir")
            .arg(&dir)
            .arg(&input);
        if run(c, 120) && output.exists() {
            via = "LibreOffice".into();
        }
    }
    #[cfg(windows)]
    if via.is_empty() {
        let ps1 = dir.join("conv.ps1");
        if std::fs::write(&ps1, PS).is_ok() {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
                .arg(&ps1)
                .arg(&input)
                .arg(&output);
            if run(c, 120) && output.exists() {
                via = "Word/WPS".into();
            }
        }
    }
    let _ = PS;
    let res = if via.is_empty() {
        Err("NOT_FOUND".to_string())
    } else {
        std::fs::read(&output).map(|b| (b, via)).map_err(|e| e.to_string())
    };
    let _ = std::fs::remove_dir_all(&dir);
    res
}
