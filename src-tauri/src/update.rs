//! 自动更新（v0.2.0 起）：照乐乐桌宠的做法——不用 Tauri updater 签名，而是读公开仓库里的版本清单自己比版本号。
//! - 清单 latest.json 由 CI 写进本仓库的 dist-windows 分支：{ version, notes, setup:{url,sha256,size}, portable:{url,sha256,size} }
//!   先走 GitHub API（没有 CDN 缓存，刚发版就能读到），读不到再走 raw.githubusercontent.com，再读不到走 jsDelivr（v0.2.2，国内能连上）。
//! - 安装包依次试 GitHub 直连、jsDelivr、ghfast.top（见 upsrc.rs），每个来源有连接/读超时，失败或 SHA-256 不对就换下一个。
//! - Windows 上用 ShellExecuteW 打开安装包（v0.2.2，见 winrun.rs；以前 cmd start 在有的电脑上报 os error 740）。
//! - 比本机新就提示；用户点「下载并安装」后在这里边下边记进度（页面轮询 update_progress），下完核对 SHA-256，
//!   安装版打开安装包（随后程序退出，数据目录不动）；免安装版把新的 exe 下载到同一个文件夹并打开文件夹。
//! - 下载地址只认本仓库 Releases（https://github.com/xmm1118/ai-grading-desktop/releases/download/…），不接受页面传来的地址。
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::AppHandle;

use crate::upsrc::{self, DL_PREFIX, REPO};

#[derive(Default, Clone)]
struct Prog {
    phase: String, // idle / downloading / verifying / done / error
    got: u64,
    total: u64,
    err: String,
    path: String,
    src: String, // 正在用的下载来源
}
static PROG: Mutex<Option<Prog>> = Mutex::new(None);
static MANI: Mutex<Option<Value>> = Mutex::new(None);

fn set_prog(f: impl FnOnce(&mut Prog)) {
    let mut g = PROG.lock().unwrap();
    let p = g.get_or_insert_with(Prog::default);
    f(p);
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30)) // 30 秒一点数据都没收到就算这个来源不通，换下一个
        .user_agent(concat!("ai-grading-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("http client")
}

/// "0.2.1" → (0,2,1)；带 v 前缀或后缀（-beta）也认
pub fn parse_ver(s: &str) -> (u64, u64, u64) {
    let t = s.trim().trim_start_matches(['v', 'V']);
    let core = t.split(|c| c == '-' || c == '+').next().unwrap_or("");
    let mut it = core.split('.').map(|x| x.trim().parse::<u64>().unwrap_or(0));
    (it.next().unwrap_or(0), it.next().unwrap_or(0), it.next().unwrap_or(0))
}

fn manifest_urls() -> Vec<(String, bool, &'static str)> {
    let mut v = vec![];
    // 自动化测试可以换清单地址（只认本仓库，或测试时的本机地址）
    if let Ok(u) = std::env::var("AIYJ_UPDATE_MANIFEST") {
        let local = u.starts_with("http://127.0.0.1:") && std::env::var("AIYJ_SELFTEST").is_ok();
        if local || u.starts_with(&format!("https://api.github.com/repos/{REPO}/")) || u.starts_with(&format!("https://raw.githubusercontent.com/{REPO}/")) {
            v.push((u, false, "test"));
        }
    }
    v.extend(upsrc::manifest_sources());
    v
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()))
}
/// 安装版的目录里有 NSIS 卸载程序；没有就是免安装版
pub fn is_portable() -> bool {
    match exe_dir() {
        Some(d) => !(d.join("uninstall.exe").exists() || d.join("Uninstall.exe").exists()),
        None => true,
    }
}

fn valid_asset(a: &Value) -> bool {
    let url = a.get("url").and_then(|x| x.as_str()).unwrap_or("");
    let sha = a.get("sha256").and_then(|x| x.as_str()).unwrap_or("");
    let local = url.starts_with("http://127.0.0.1:") && std::env::var("AIYJ_SELFTEST").is_ok();
    (url.starts_with(DL_PREFIX) || local) && sha.len() == 64 && sha.chars().all(|c| c.is_ascii_hexdigit())
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Value, String> {
    let cur = app.package_info().version.to_string();
    let c = http();
    let mut last_err = String::from("没有可用的更新地址");
    for (u, api, src) in manifest_urls() {
        let mut rb = c.get(format!("{}{}t={}", u, if u.contains('?') { "&" } else { "?" }, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)));
        if api {
            rb = rb.header("Accept", "application/vnd.github.raw+json");
        }
        let res = match rb.timeout(Duration::from_secs(15)).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = if e.is_timeout() { "连接超时（GitHub 和 jsDelivr 都试过了）".into() } else { "连不上 GitHub 和 jsDelivr".into() };
                continue;
            }
        };
        if !res.status().is_success() {
            last_err = format!("HTTP {}", res.status().as_u16());
            continue;
        }
        let text = match res.text().await {
            Ok(t) => t,
            Err(_) => {
                last_err = "读版本清单中断".into();
                continue;
            }
        };
        let m: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => {
                last_err = "版本清单格式不对".into();
                continue;
            }
        };
        let ver = m.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if ver.is_empty() {
            last_err = "版本清单里没有版本号".into();
            continue;
        }
        let portable = is_portable();
        let kind = if portable { "portable" } else { "setup" };
        let asset_ok = m.get(kind).map(valid_asset).unwrap_or(false);
        let newer = parse_ver(&ver) > parse_ver(&cur);
        *MANI.lock().unwrap() = Some(m.clone());
        return Ok(json!({
            "current": cur, "latest": ver, "newer": newer && asset_ok, "portable": portable,
            "notes": m.get("notes").cloned().unwrap_or(json!("")), "date": m.get("date").cloned().unwrap_or(json!("")),
            "size": m.get(kind).and_then(|a| a.get("size")).cloned().unwrap_or(json!(0)), "assetOk": asset_ok,
            "source": src, "release": format!("https://github.com/{REPO}/releases/tag/v{ver}"),
        }));
    }
    Err(last_err)
}

#[tauri::command]
pub fn update_progress() -> Value {
    let g = PROG.lock().unwrap();
    let p = g.clone().unwrap_or_default();
    json!({ "phase": if p.phase.is_empty() { "idle".to_string() } else { p.phase }, "got": p.got, "total": p.total, "err": p.err, "path": p.path, "src": p.src })
}

/// 下载（用 update_check 读到的清单，不接受页面传地址），核对 SHA-256，返回下好的文件路径
#[tauri::command]
pub async fn update_download() -> Result<String, String> {
    let m = MANI.lock().unwrap().clone().ok_or("先检查更新")?;
    let portable = is_portable();
    let a = m.get(if portable { "portable" } else { "setup" }).cloned().unwrap_or(json!({}));
    if !valid_asset(&a) {
        return Err("版本清单里的下载地址不对".into());
    }
    let url = a["url"].as_str().unwrap_or("").to_string();
    let want = a["sha256"].as_str().unwrap_or("").to_ascii_lowercase();
    let ver = m.get("version").and_then(|x| x.as_str()).unwrap_or("new").to_string();
    set_prog(|p| *p = Prog { phase: "downloading".into(), ..Default::default() });
    let r: Result<String, String> = async {
        let local = url.starts_with("http://127.0.0.1:");
        let srcs: Vec<(String, &'static str)> = if local { vec![(url.clone(), "test")] } else { upsrc::download_sources(&url) };
        let c = http();
        let (buf, _) = upsrc::fetch_verified(&srcs, &want, |u| {
            let c = c.clone();
            async move {
                set_prog(|p| { p.phase = "downloading".into(); p.got = 0; p.total = 0; });
                let mut res = c.get(&u).send().await.map_err(|e| if e.is_timeout() { "连接超时".to_string() } else { "连不上".to_string() })?;
                if !res.status().is_success() {
                    return Err(format!("HTTP {}", res.status().as_u16()));
                }
                let total = res.content_length().unwrap_or(0);
                set_prog(|p| p.total = total);
                let mut buf: Vec<u8> = Vec::with_capacity(total as usize);
                while let Some(ch) = res.chunk().await.map_err(|e| if e.is_timeout() { "下载卡住超时".to_string() } else { "下载中断".to_string() })? {
                    buf.extend_from_slice(&ch);
                    let n = buf.len() as u64;
                    set_prog(|p| p.got = n);
                }
                set_prog(|p| p.phase = "verifying".into());
                Ok(buf)
            }
        }, |_, name| set_prog(|p| p.src = name.to_string())).await?;
        let name = if portable { format!("AI-Grading_{ver}_x64_portable.exe") } else { format!("AI-Grading_{ver}_x64-setup.exe") };
        let dir = if portable {
            exe_dir().unwrap_or_else(|| std::env::temp_dir().join("ai-grading-update"))
        } else {
            std::env::temp_dir().join("ai-grading-update")
        };
        let tmp = std::env::temp_dir().join("ai-grading-update");
        let mut path = dir.join(&name);
        if std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, &buf)).is_err() {
            std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
            path = tmp.join(&name);
            std::fs::write(&path, &buf).map_err(|e| format!("写文件失败：{e}"))?;
        }
        Ok(path.to_string_lossy().to_string())
    }
    .await;
    match &r {
        Ok(p) => set_prog(|x| {
            x.phase = "done".into();
            x.path = p.clone();
        }),
        Err(e) => set_prog(|x| {
            x.phase = "error".into();
            x.err = e.clone();
        }),
    }
    r
}

/// 打开下载好的安装包（silent 只给自动化测试用：NSIS /S 静默安装）；免安装版打开所在文件夹并选中新文件
#[tauri::command]
pub fn update_run(path: String, silent: bool) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let ok_dir = p.parent().map(|d| d.ends_with("ai-grading-update") || Some(d.to_path_buf()) == exe_dir()).unwrap_or(false);
    let ok_name = p.file_name().and_then(|n| n.to_str()).map(|n| n.starts_with("AI-Grading_") && n.ends_with(".exe")).unwrap_or(false);
    if !(ok_dir && ok_name && p.exists()) {
        return Err("找不到下载好的文件".into());
    }
    if path.ends_with("_portable.exe") {
        #[cfg(windows)]
        {
            std::process::Command::new("explorer").arg(format!("/select,{}", path)).spawn().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    // v0.2.2：ShellExecuteW（"open"，740 时 "runas" 重试），让系统处理 UAC；本程序随后存盘退出，
    // 安装程序（Tauri NSIS）发现旧程序还开着会自己提示/静默模式下自己关掉。
    #[cfg(windows)]
    {
        crate::winrun::run_installer(&path, if silent { "/S" } else { "" })?;
    }
    #[cfg(not(windows))]
    {
        let mut c = std::process::Command::new(&p);
        if silent {
            c.arg("/S");
        }
        c.spawn().map_err(|e| format!("打不开安装包：{e}"))?;
    }
    Ok(())
}

/// 「手动下载」：用默认浏览器打开 Releases 页（版本号只认数字和点，地址由程序拼）
#[tauri::command]
pub fn update_open_release(ver: Option<String>) -> Result<(), String> {
    let v = ver.unwrap_or_default();
    let url = if !v.is_empty() && v.len() < 20 && v.chars().all(|c| c.is_ascii_digit() || c == '.') {
        format!("https://github.com/{REPO}/releases/tag/v{v}")
    } else {
        format!("https://github.com/{REPO}/releases")
    };
    #[cfg(windows)]
    {
        return crate::winrun::open_url(&url);
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Ok(())
    }
}

#[cfg(test)]
mod t {
    use super::parse_ver;
    #[test]
    fn ver() {
        assert!(parse_ver("0.2.1") > parse_ver("0.2.0"));
        assert!(parse_ver("v0.10.0") > parse_ver("0.9.9"));
        assert!(parse_ver("1.0.0-beta") == parse_ver("1.0.0"));
        assert!(parse_ver("0.2.0") == parse_ver("0.2.0"));
    }
}
