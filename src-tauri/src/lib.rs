//! AI阅卷系统 · 桌面预览版（Tauri 2 外壳）
//! 页面就是原来的单文件阅卷应用（app/index.html），外加 app/desk.js 存储适配：
//! 考试数据按文件夹存进用户选的「数据目录」，AI 请求经这里直连（不受网页跨域限制），Key 加密存本机。
mod convert;
mod secret;
pub mod store;
mod update;
mod upsrc;
#[cfg(windows)]
mod winrun;

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
/// 页面里拿不到真 Key，只拿这个占位；发请求时在这里换成真 Key
const KEY_PH: &str = "__DESK_KEY__";
static EXITING: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct Root(Mutex<Option<PathBuf>>);

fn cfg_dir(app: &AppHandle) -> PathBuf {
    app.path().app_config_dir().unwrap_or_else(|_| std::env::temp_dir().join("ai-grading"))
}
fn cfg_path(app: &AppHandle) -> PathBuf {
    cfg_dir(app).join("config.json")
}
fn key_path(app: &AppHandle) -> PathBuf {
    cfg_dir(app).join("aikey.bin")
}
fn read_cfg(app: &AppHandle) -> Value {
    let mut v: Value = std::fs::read_to_string(cfg_path(app)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(json!({}));
    if !v.is_object() {
        v = json!({});
    }
    // 自动化测试：没设过数据目录时用环境变量给的
    if v.get("dataDir").and_then(|x| x.as_str()).unwrap_or("").is_empty() {
        if let Ok(d) = std::env::var("AIYJ_DATA_DIR") {
            if !d.is_empty() {
                v["dataDir"] = json!(d);
                v["envDataDir"] = json!(true);
            }
        }
    }
    v
}

fn root(st: &State<Root>) -> Result<PathBuf, String> {
    st.0.lock().unwrap().clone().ok_or_else(|| "还没有选数据目录".to_string())
}
fn at(st: &State<Root>, rel: &str) -> Result<PathBuf, String> {
    store::safe_join(&root(st)?, rel)
}

#[tauri::command]
fn app_info(app: AppHandle) -> Value {
    json!({
        "version": app.package_info().version.to_string(),
        "os": std::env::consts::OS,
        "selftest": std::env::var("AIYJ_SELFTEST").ok(),
        "soffice": convert::find_soffice().map(|p| p.to_string_lossy().to_string()),
        "configDir": cfg_dir(&app).to_string_lossy(),
    })
}

#[tauri::command]
fn cfg_load(app: AppHandle, st: State<Root>) -> Value {
    let v = read_cfg(&app);
    if let Some(d) = v.get("dataDir").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(d);
        if store::ensure_root(&p).is_ok() {
            *st.0.lock().unwrap() = Some(p);
        }
    }
    v
}

#[tauri::command]
fn cfg_save(app: AppHandle, st: State<Root>, cfg: Value) -> Result<(), String> {
    if let Some(d) = cfg.get("dataDir").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(d);
        store::ensure_root(&p)?;
        *st.0.lock().unwrap() = Some(p);
    }
    store::write_atomic(&cfg_path(&app), serde_json::to_string_pretty(&cfg).unwrap().as_bytes())
}

#[tauri::command]
fn default_data_dir(app: AppHandle) -> String {
    let base = app.path().document_dir().or_else(|_| app.path().home_dir()).unwrap_or_else(|_| std::env::temp_dir());
    base.join("AI阅卷数据").to_string_lossy().to_string()
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    app.dialog().file().set_title("选择数据目录（每场考试会在这里建一个文件夹）").blocking_pick_folder().map(|p| p.to_string())
}

#[tauri::command]
async fn pick_save(app: AppHandle, name: String) -> Option<String> {
    app.dialog().file().set_title("导出考试包").set_file_name(&name).add_filter("考试包", &["zip"]).blocking_save_file().map(|p| p.to_string())
}

#[tauri::command]
async fn pick_open(app: AppHandle) -> Option<String> {
    app.dialog().file().set_title("导入考试包").add_filter("考试包", &["zip"]).blocking_pick_file().map(|p| p.to_string())
}

// ---------- 数据目录里的文件 ----------
#[tauri::command]
fn fs_read_text(st: State<Root>, rel: String) -> Result<Option<String>, String> {
    let p = at(&st, &rel)?;
    if !p.exists() {
        return Ok(None);
    }
    std::fs::read_to_string(p).map(Some).map_err(|e| e.to_string())
}

#[tauri::command]
fn fs_write_text(st: State<Root>, rel: String, text: String) -> Result<(), String> {
    store::write_atomic(&at(&st, &rel)?, text.as_bytes())
}

#[tauri::command]
fn fs_append_text(st: State<Root>, rel: String, text: String) -> Result<(), String> {
    store::append(&at(&st, &rel)?, &text)
}

/// 写二进制（base64）。overwrite=false 时文件已在就跳过（图片按内容命名，同名即同图）
#[tauri::command]
fn fs_write_b64(st: State<Root>, rel: String, b64: String, overwrite: bool) -> Result<bool, String> {
    let p = at(&st, &rel)?;
    if !overwrite && p.exists() {
        return Ok(false);
    }
    let bytes = B64.decode(b64.trim()).map_err(|e| format!("数据不对：{}", e))?;
    store::write_atomic(&p, &bytes)?;
    Ok(true)
}

#[tauri::command]
fn fs_read_b64(st: State<Root>, rel: String) -> Result<Option<String>, String> {
    let p = at(&st, &rel)?;
    if !p.exists() {
        return Ok(None);
    }
    std::fs::read(p).map(|b| Some(B64.encode(b))).map_err(|e| e.to_string())
}

#[tauri::command]
fn fs_exists(st: State<Root>, rel: String) -> Result<bool, String> {
    Ok(at(&st, &rel)?.exists())
}

#[tauri::command]
fn fs_list(st: State<Root>, rel: String) -> Result<Vec<String>, String> {
    let p = at(&st, &rel)?;
    Ok(std::fs::read_dir(p).map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default())
}

#[tauri::command]
fn exam_list(st: State<Root>) -> Result<Vec<Value>, String> {
    Ok(store::list_exams(&root(&st)?))
}

#[tauri::command]
fn exam_create(st: State<Root>, name: String, created: String, demo: bool) -> Result<String, String> {
    store::create_exam(&root(&st)?, &name, &created, demo)
}

#[tauri::command]
fn exam_ensure_dirs(st: State<Root>, exam: String) -> Result<(), String> {
    store::ensure_exam_dirs(&at(&st, &exam)?)
}

#[tauri::command]
fn backup_snapshot(st: State<Root>, exam: String, label: String, keep: usize) -> Result<String, String> {
    store::snapshot(&root(&st)?, &exam, &label, keep.max(1))
}

#[tauri::command]
fn backup_list(st: State<Root>, exam: String) -> Result<Vec<String>, String> {
    Ok(store::list_backups(&root(&st)?, &exam))
}

#[tauri::command]
fn backup_restore(st: State<Root>, exam: String, id: String, full: bool, note: String) -> Result<(), String> {
    store::restore_backup(&root(&st)?, &exam, &id, full, &note)
}

#[tauri::command]
async fn zip_export(st: State<'_, Root>, exam: String, dest: String) -> Result<u64, String> {
    let r = root(&st)?;
    store::export_zip(&r, &exam, Path::new(&dest))
}

#[tauri::command]
async fn zip_import(st: State<'_, Root>, src: String) -> Result<String, String> {
    let r = root(&st)?;
    store::import_zip(&r, Path::new(&src))
}

#[tauri::command]
fn open_path(st: State<Root>, rel: String) -> Result<(), String> {
    let p = if rel.is_empty() { root(&st)? } else { at(&st, &rel)? };
    let target = if p.is_file() { p.parent().map(|x| x.to_path_buf()).unwrap_or(p.clone()) } else { p.clone() };
    #[cfg(windows)]
    {
        let mut c = std::process::Command::new("explorer");
        if p.is_file() {
            c.arg(format!("/select,{}", p.to_string_lossy()));
        } else {
            c.arg(&target);
        }
        c.spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(&target).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
}

// ---------- AI Key ----------
#[tauri::command]
fn key_set(app: AppHandle, key: String) -> Result<(), String> {
    secret::save(&key_path(&app), key.trim())
}
#[tauri::command]
fn key_has(app: AppHandle) -> bool {
    secret::load(&key_path(&app)).is_some()
}

// ---------- AI 请求直连 ----------
#[derive(Serialize)]
struct FetchOut {
    status: u16,
    ctype: String,
    b64: String,
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .connect_timeout(Duration::from_secs(20))
            .build()
            .expect("http client")
    })
}

#[tauri::command]
async fn ai_fetch(app: AppHandle, url: String, method: String, headers: Vec<(String, String)>, body: Option<String>) -> Result<FetchOut, String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("只支持 http(s) 地址".into());
    }
    let m = reqwest::Method::from_bytes(method.to_uppercase().as_bytes()).map_err(|_| "方法不对".to_string())?;
    let mut rb = client().request(m, &url);
    let mut key: Option<String> = None;
    for (k, v) in headers {
        let v = if v.contains(KEY_PH) {
            if key.is_none() {
                key = secret::load(&key_path(&app));
            }
            match &key {
                Some(real) => v.replace(KEY_PH, real),
                None => return Err("还没有填 API Key".into()),
            }
        } else {
            v
        };
        rb = rb.header(k, v);
    }
    if let Some(b) = body {
        rb = rb.body(b);
    }
    // 出错信息里不带请求头（里面有 Key）
    let res = rb.send().await.map_err(|e| {
        if e.is_timeout() {
            "连接超时".to_string()
        } else if e.is_connect() {
            "连不上服务器（检查网络或地址）".to_string()
        } else {
            "网络请求失败".to_string()
        }
    })?;
    let status = res.status().as_u16();
    let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let bytes = res.bytes().await.map_err(|_| "读取回复失败".to_string())?;
    Ok(FetchOut { status, ctype, b64: B64.encode(bytes) })
}

// ---------- .doc 转换 ----------
#[tauri::command]
async fn doc_convert(b64: String) -> Result<Value, String> {
    let bytes = B64.decode(b64.trim()).map_err(|e| e.to_string())?;
    let r = tauri::async_runtime::spawn_blocking(move || convert::doc_to_docx(&bytes)).await.map_err(|e| e.to_string())?;
    let (out, via) = r?;
    Ok(json!({ "b64": B64.encode(out), "via": via }))
}

// ---------- 窗口 ----------
#[tauri::command]
fn set_zoom(app: AppHandle, z: f64) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        w.set_zoom(z.clamp(0.6, 2.0)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn desk_exit(app: AppHandle) {
    EXITING.store(true, Ordering::SeqCst);
    app.exit(0);
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(Root::default())
        .invoke_handler(tauri::generate_handler![
            app_info,
            cfg_load,
            cfg_save,
            default_data_dir,
            pick_folder,
            pick_save,
            pick_open,
            fs_read_text,
            fs_write_text,
            fs_append_text,
            fs_write_b64,
            fs_read_b64,
            fs_exists,
            fs_list,
            exam_list,
            exam_create,
            exam_ensure_dirs,
            backup_snapshot,
            backup_list,
            backup_restore,
            zip_export,
            zip_import,
            open_path,
            key_set,
            key_has,
            ai_fetch,
            doc_convert,
            set_zoom,
            desk_exit,
            update::update_check,
            update::update_progress,
            update::update_download,
            update::update_run,
            update::update_open_release,
        ])
        .setup(|app| {
            let cfg = read_cfg(app.handle());
            let zoom = cfg.get("zoom").and_then(|v| v.as_f64()).unwrap_or(1.1);
            #[allow(unused_mut)]
            let mut b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("AI阅卷系统 · 桌面预览版")
                .inner_size(1366.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .center()
                .zoom_hotkeys_enabled(true);
            #[cfg(windows)]
            {
                // 所有窗口同一套 WebView2 参数；自动化测试时打开调试端口
                let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
                if std::env::var("AIYJ_CDP").is_ok() {
                    args.push_str(" --remote-debugging-port=9222");
                }
                b = b.additional_browser_args(&args);
            }
            let w = b.build()?;
            let _ = w.set_zoom(zoom);
            Ok(())
        })
        .on_window_event(|win, ev| {
            if let WindowEvent::CloseRequested { api, .. } = ev {
                // 关窗前让页面把没存的改动存盘；页面没反应 6 秒后也照样退出
                if !EXITING.swap(true, Ordering::SeqCst) {
                    api.prevent_close();
                    let app = win.app_handle().clone();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval("window.__deskBeforeExit ? window.__deskBeforeExit() : window.__TAURI_INTERNALS__.invoke('desk_exit')");
                    }
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(6));
                        app.exit(0);
                    });
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("AI阅卷系统启动失败");
}
