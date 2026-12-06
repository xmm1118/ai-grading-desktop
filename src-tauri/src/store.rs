//! 数据目录里的文件操作（纯 Rust，不依赖 Tauri，方便单测）。
//!
//! 数据目录结构：
//!   <数据目录>/<考试文件夹>/00_项目.json、01_试卷/、02_答卷原图/、03_切题/、04_评分/（评分.json、改分日志.jsonl）、05_成绩分析/、备份/
//!   <数据目录>/题库/题库.json、题库/图片/
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

pub const BANK_DIR: &str = "题库";
pub const PROJECT: &str = "00_项目.json";
pub const SUBDIRS: [&str; 6] = ["01_试卷", "02_答卷原图", "03_切题", "04_评分", "05_成绩分析", "备份"];
/// 快照里存的考试文件（相对考试文件夹）
const SNAP_FILES: [&str; 2] = ["00_项目.json", "04_评分/评分.json"];
const LOG_FILE: &str = "04_评分/改分日志.jsonl";

/// 相对路径拼到根目录下；拒绝 ..、绝对路径、盘符，防止写到数据目录外面
pub fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.replace('\\', "/");
    let p = Path::new(&rel);
    let mut out = root.to_path_buf();
    for c in p.components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            _ => return Err(format!("路径不允许：{}", rel)),
        }
    }
    if out == root {
        return Err("路径为空".into());
    }
    Ok(out)
}

/// 先写临时文件再改名，断电/崩溃时不会留下半个 JSON
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(d) = path.parent() {
        fs::create_dir_all(d).map_err(|e| format!("建文件夹失败：{}", e))?;
    }
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension().and_then(|s| s.to_str()).unwrap_or("")
    ));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| format!("写文件失败：{}", e))?;
        f.write_all(bytes).map_err(|e| format!("写文件失败：{}", e))?;
        let _ = f.sync_all();
    }
    // Windows 上 rename 不能覆盖已存在的文件：先删
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| format!("保存失败：{}", e))
}

pub fn append(path: &Path, text: &str) -> Result<(), String> {
    if let Some(d) = path.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let mut f = fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

/// 文件夹名：去掉 Windows 不允许的字符
pub fn sanitize_name(s: &str) -> String {
    let mut o: String = s
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) || c.is_control() { '_' } else { c })
        .collect();
    o = o.trim().trim_matches('.').trim().to_string();
    let o: String = o.chars().take(60).collect();
    if o.is_empty() || o == BANK_DIR || o.starts_with('.') {
        "考试".into()
    } else {
        o
    }
}

pub fn unique_dir(root: &Path, base: &str) -> String {
    let base = sanitize_name(base);
    if !root.join(&base).exists() {
        return base;
    }
    for i in 2..1000 {
        let n = format!("{}_{}", base, i);
        if !root.join(&n).exists() {
            return n;
        }
    }
    format!("{}_{}", base, std::process::id())
}

pub fn ensure_root(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root.join(BANK_DIR).join("图片")).map_err(|e| format!("数据目录建不了：{}", e))
}

pub fn ensure_exam_dirs(dir: &Path) -> Result<(), String> {
    for s in SUBDIRS {
        fs::create_dir_all(dir.join(s)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn create_exam(root: &Path, name: &str, created: &str, demo: bool) -> Result<String, String> {
    ensure_root(root)?;
    let d = unique_dir(root, name);
    let dir = root.join(&d);
    ensure_exam_dirs(&dir)?;
    let mut desk = json!({ "name": name, "created": created, "logN": 0 });
    if demo {
        desk["demo"] = json!(true);
        desk["pendingDemo"] = json!(true);
    }
    let p = json!({ "app": "AI阅卷系统", "version": 2, "desk": desk });
    write_atomic(&dir.join(PROJECT), serde_json::to_string_pretty(&p).unwrap().as_bytes())?;
    Ok(d)
}

fn mtime(p: &Path) -> u64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn list_exams(root: &Path) -> Vec<Value> {
    let mut out = vec![];
    let Ok(rd) = fs::read_dir(root) else { return out };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == BANK_DIR || !e.path().is_dir() {
            continue;
        }
        let pj = e.path().join(PROJECT);
        if !pj.exists() {
            continue;
        }
        let v: Value = fs::read_to_string(&pj).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
        let desk = v.get("desk").cloned().unwrap_or(Value::Null);
        let shown = v
            .pointer("/exam/name")
            .and_then(|x| x.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| desk.get("name").and_then(|x| x.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| name.clone());
        let n_sheets = fs::read_dir(e.path().join("02_答卷原图")).map(|r| r.flatten().filter(|x| x.path().is_file()).count()).unwrap_or(0);
        out.push(json!({
            "dir": name,
            "name": desk.get("name").and_then(|x| x.as_str()).unwrap_or(&shown),
            "exam": shown,
            "demo": desk.get("demo").and_then(|x| x.as_bool()).unwrap_or(false),
            "created": desk.get("created").cloned().unwrap_or(Value::Null),
            "mtime": mtime(&pj),
            "sheets": n_sheets,
        }));
    }
    out.sort_by(|a, b| b["mtime"].as_u64().cmp(&a["mtime"].as_u64()));
    out
}

fn copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(d) = dst.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    fs::copy(src, dst).map(|_| ()).map_err(|e| format!("复制失败：{}", e))
}

/// 大操作前快照：考试 JSON + 改分日志 + 题库 JSON（图片按内容命名、只增不改，不用复制）。
/// label 由前端给（本地时间_原因），保留最近 keep 份；名字含「引导前」的不参与淘汰。
pub fn snapshot(root: &Path, exam: &str, label: &str, keep: usize) -> Result<String, String> {
    let dir = safe_join(root, exam)?;
    if !dir.join(PROJECT).exists() {
        return Err("考试文件夹不存在".into());
    }
    let bdir = dir.join("备份");
    let id = unique_dir(&bdir, label);
    let sd = bdir.join(&id);
    fs::create_dir_all(&sd).map_err(|e| e.to_string())?;
    for f in SNAP_FILES.iter().chain([LOG_FILE].iter()) {
        let s = dir.join(f);
        if s.exists() {
            copy_file(&s, &sd.join(f))?;
        }
    }
    let bank = root.join(BANK_DIR).join("题库.json");
    if bank.exists() {
        copy_file(&bank, &sd.join("题库.json"))?;
    }
    // 淘汰旧的
    let mut all = list_backups(root, exam);
    all.retain(|n| !n.contains("引导前"));
    if all.len() > keep {
        // list_backups 按名字倒序（新的在前）
        for old in &all[keep..] {
            let _ = fs::remove_dir_all(bdir.join(old));
        }
    }
    Ok(id)
}

pub fn list_backups(root: &Path, exam: &str) -> Vec<String> {
    let Ok(dir) = safe_join(root, exam) else { return vec![] };
    let mut v: Vec<String> = fs::read_dir(dir.join("备份"))
        .map(|r| r.flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect())
        .unwrap_or_default();
    v.sort();
    v.reverse();
    v
}

/// 从快照恢复。full=true（上手引导结束清掉试玩）连题库和改分日志一起恢复并删掉这份快照；
/// full=false（老师手动恢复）只恢复考试 JSON，改分日志照旧只追加，记一行「从备份恢复」。
pub fn restore_backup(root: &Path, exam: &str, id: &str, full: bool, note: &str) -> Result<(), String> {
    let dir = safe_join(root, exam)?;
    let sd = safe_join(&dir.join("备份"), id)?;
    if !sd.join(PROJECT).exists() {
        return Err("这份备份不完整".into());
    }
    for f in SNAP_FILES {
        let s = sd.join(f);
        let d = dir.join(f);
        if s.exists() {
            copy_file(&s, &d)?;
        } else if d.exists() {
            let _ = fs::remove_file(&d);
        }
    }
    if full {
        let s = sd.join(LOG_FILE);
        let d = dir.join(LOG_FILE);
        if s.exists() {
            copy_file(&s, &d)?;
        } else if d.exists() {
            let _ = fs::remove_file(&d);
        }
        let b = sd.join("题库.json");
        if b.exists() {
            copy_file(&b, &root.join(BANK_DIR).join("题库.json"))?;
        }
        let _ = fs::remove_dir_all(&sd);
    } else {
        let line = json!({ "type": "从备份恢复", "backup": id, "at": note });
        append(&dir.join(LOG_FILE), &(line.to_string() + "\n"))?;
    }
    Ok(())
}

fn walk(dir: &Path, base: &Path, out: &mut Vec<(PathBuf, String)>, skip_top: &[&str]) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let rel = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
        if skip_top.iter().any(|s| rel == *s || rel.starts_with(&format!("{}/", s))) {
            continue;
        }
        if rel.ends_with(".tmp") {
            continue;
        }
        if p.is_dir() {
            walk(&p, base, out, skip_top);
        } else {
            out.push((p, rel));
        }
    }
}

fn is_packed(rel: &str) -> bool {
    let l = rel.to_lowercase();
    [".jpg", ".jpeg", ".png", ".webp", ".gif", ".zip", ".docx", ".xlsx", ".pdf"].iter().any(|x| l.ends_with(x))
}

/// 导出整场考试为 .zip：考试/…（不含 备份/）+ 题库/… + manifest.json
pub fn export_zip(root: &Path, exam: &str, dest: &Path) -> Result<u64, String> {
    use zip::write::SimpleFileOptions;
    let dir = safe_join(root, exam)?;
    if !dir.join(PROJECT).exists() {
        return Err("考试文件夹不存在".into());
    }
    let tmp = dest.with_extension("zip.tmp");
    let f = fs::File::create(&tmp).map_err(|e| format!("建不了文件：{}", e))?;
    let mut z = zip::ZipWriter::new(f);
    let deflate = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let stored = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let proj: Value = fs::read_to_string(dir.join(PROJECT)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let name = proj.pointer("/desk/name").and_then(|x| x.as_str()).unwrap_or(exam).to_string();
    let man = json!({ "app": "AI阅卷系统-桌面版", "kind": "exam", "format": 1, "name": name, "dir": exam });
    z.start_file("manifest.json", deflate).map_err(|e| e.to_string())?;
    z.write_all(serde_json::to_string_pretty(&man).unwrap().as_bytes()).map_err(|e| e.to_string())?;
    let mut files = vec![];
    walk(&dir, &dir, &mut files, &["备份"]);
    let bank = root.join(BANK_DIR);
    let mut bfiles = vec![];
    walk(&bank, &bank, &mut bfiles, &[]);
    for (p, rel) in files.iter().map(|(p, r)| (p, format!("考试/{}", r))).chain(bfiles.iter().map(|(p, r)| (p, format!("题库/{}", r)))) {
        let opt = if is_packed(&rel) { stored } else { deflate };
        z.start_file(rel.as_str(), opt).map_err(|e| e.to_string())?;
        let mut buf = vec![];
        fs::File::open(p).and_then(|mut f| f.read_to_end(&mut buf)).map_err(|e| e.to_string())?;
        z.write_all(&buf).map_err(|e| e.to_string())?;
    }
    z.finish().map_err(|e| e.to_string())?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    Ok(fs::metadata(dest).map(|m| m.len()).unwrap_or(0))
}

/// 题库合并：按题目 id，已有的不覆盖，返回新增题数
pub fn merge_bank(root: &Path, incoming: &str) -> Result<usize, String> {
    let inc: Value = serde_json::from_str(incoming).map_err(|e| format!("题库格式不对：{}", e))?;
    let Some(inc) = inc.as_array() else { return Ok(0) };
    let bp = root.join(BANK_DIR).join("题库.json");
    let mut cur: Vec<Value> = fs::read_to_string(&bp).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let ids: std::collections::HashSet<String> = cur.iter().filter_map(|q| q.get("id").and_then(|x| x.as_str()).map(|s| s.to_string())).collect();
    let mut n = 0;
    for q in inc {
        let id = q.get("id").and_then(|x| x.as_str()).unwrap_or("");
        if id.is_empty() || ids.contains(id) {
            continue;
        }
        cur.push(q.clone());
        n += 1;
    }
    if n > 0 {
        write_atomic(&bp, serde_json::to_string(&cur).unwrap().as_bytes())?;
    }
    Ok(n)
}

/// 导入考试包：解到新的考试文件夹（同名自动加 _2），题库按 id 合并、图片缺的补上。返回新文件夹名
pub fn import_zip(root: &Path, src: &Path) -> Result<String, String> {
    ensure_root(root)?;
    let f = fs::File::open(src).map_err(|e| format!("打不开：{}", e))?;
    let mut z = zip::ZipArchive::new(f).map_err(|_| "不是有效的 .zip 文件".to_string())?;
    let mut name = String::new();
    if let Ok(mut m) = z.by_name("manifest.json") {
        let mut s = String::new();
        let _ = m.read_to_string(&mut s);
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            name = v.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
        }
    }
    if z.by_name("考试/00_项目.json").is_err() {
        return Err("这个 .zip 不是 AI 阅卷的考试包（里面没有 考试/00_项目.json）".into());
    }
    if name.is_empty() {
        name = "导入的考试".into();
    }
    let d = unique_dir(root, &name);
    let dir = root.join(&d);
    ensure_exam_dirs(&dir)?;
    let mut bank_json: Option<String> = None;
    for i in 0..z.len() {
        let mut e = z.by_index(i).map_err(|e| e.to_string())?;
        if e.is_dir() {
            continue;
        }
        let Some(en) = e.enclosed_name() else { continue };
        let rel = en.to_string_lossy().replace('\\', "/");
        let mut buf = vec![];
        e.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        if let Some(r) = rel.strip_prefix("考试/") {
            let p = safe_join(&dir, r)?;
            write_atomic(&p, &buf)?;
        } else if rel == "题库/题库.json" {
            bank_json = Some(String::from_utf8_lossy(&buf).to_string());
        } else if let Some(r) = rel.strip_prefix("题库/") {
            let p = safe_join(&root.join(BANK_DIR), r)?;
            if !p.exists() {
                write_atomic(&p, &buf)?;
            }
        }
    }
    if let Some(b) = bank_json {
        merge_bank(root, &b)?;
    }
    // 导入的考试不是首次示范，去掉 pendingDemo
    let pj = dir.join(PROJECT);
    if let Ok(mut v) = fs::read_to_string(&pj).map_err(|e| e.to_string()).and_then(|s| serde_json::from_str::<Value>(&s).map_err(|e| e.to_string())) {
        if let Some(desk) = v.get_mut("desk").and_then(|x| x.as_object_mut()) {
            desk.remove("pendingDemo");
            desk.insert("imported".into(), json!(true));
        }
        write_atomic(&pj, serde_json::to_string_pretty(&v).unwrap().as_bytes())?;
    }
    Ok(d)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(n: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("aiyj-test-{}-{}", n, std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }
    #[test]
    fn join_rejects_escape() {
        let r = tmp("j");
        assert!(safe_join(&r, "../x").is_err());
        assert!(safe_join(&r, "/etc/x").is_err());
        assert!(safe_join(&r, "a/../../x").is_err());
        assert!(safe_join(&r, "").is_err());
        assert_eq!(safe_join(&r, "考试/00_项目.json").unwrap(), r.join("考试").join("00_项目.json"));
    }
    #[test]
    fn exam_roundtrip() {
        let r = tmp("e");
        let d = create_exam(&r, "城市规划:原理?", "2026-12-06", true).unwrap();
        assert_eq!(d, "城市规划_原理_");
        let d2 = create_exam(&r, "城市规划:原理?", "2026-12-06", false).unwrap();
        assert_eq!(d2, "城市规划_原理__2");
        for s in SUBDIRS {
            assert!(r.join(&d).join(s).is_dir());
        }
        let l = list_exams(&r);
        assert_eq!(l.len(), 2);
        // 写评分、日志、题库
        let ex = r.join(&d);
        write_atomic(&ex.join("04_评分/评分.json"), b"{\"data\":1}").unwrap();
        append(&ex.join(LOG_FILE), "{\"a\":1}\n").unwrap();
        write_atomic(&r.join("题库/题库.json"), b"[{\"id\":\"q1\"}]").unwrap();
        write_atomic(&r.join("题库/图片/a.png"), b"PNG").unwrap();
        write_atomic(&ex.join("02_答卷原图/s1_A_x.webp"), b"WEBP").unwrap();
        // 快照 → 改 → 恢复
        let id = snapshot(&r, &d, "20261206-200000_引导前", 3).unwrap();
        write_atomic(&ex.join("04_评分/评分.json"), b"{\"data\":2}").unwrap();
        append(&ex.join(LOG_FILE), "{\"b\":2}\n").unwrap();
        write_atomic(&r.join("题库/题库.json"), b"[{\"id\":\"q1\"},{\"id\":\"q2\"}]").unwrap();
        restore_backup(&r, &d, &id, true, "").unwrap();
        assert_eq!(fs::read_to_string(ex.join("04_评分/评分.json")).unwrap(), "{\"data\":1}");
        assert_eq!(fs::read_to_string(ex.join(LOG_FILE)).unwrap(), "{\"a\":1}\n");
        assert_eq!(fs::read_to_string(r.join("题库/题库.json")).unwrap(), "[{\"id\":\"q1\"}]");
        assert!(list_backups(&r, &d).is_empty());
        // 手动恢复：日志只追加
        let id2 = snapshot(&r, &d, "20261206-200100_AI评分前", 3).unwrap();
        write_atomic(&ex.join("04_评分/评分.json"), b"{\"data\":3}").unwrap();
        restore_backup(&r, &d, &id2, false, "now").unwrap();
        assert_eq!(fs::read_to_string(ex.join("04_评分/评分.json")).unwrap(), "{\"data\":1}");
        assert!(fs::read_to_string(ex.join(LOG_FILE)).unwrap().contains("从备份恢复"));
        // 淘汰：保留 3 份
        for i in 0..5 {
            snapshot(&r, &d, &format!("20261206-21000{}_x", i), 3).unwrap();
        }
        assert_eq!(list_backups(&r, &d).len(), 3);
        // zip 往返
        let z = r.join("out.zip");
        let n = export_zip(&r, &d, &z).unwrap();
        assert!(n > 100);
        let r2 = tmp("e2");
        write_atomic(&r2.join("题库/题库.json"), b"[{\"id\":\"q9\"}]").unwrap();
        let nd = import_zip(&r2, &z).unwrap();
        assert_eq!(nd, "城市规划_原理?".replace('?', "_").replace(':', "_"));
        assert!(r2.join(&nd).join("02_答卷原图/s1_A_x.webp").exists());
        assert!(!r2.join(&nd).join("备份").read_dir().unwrap().next().is_some());
        let b: Value = serde_json::from_str(&fs::read_to_string(r2.join("题库/题库.json")).unwrap()).unwrap();
        assert_eq!(b.as_array().unwrap().len(), 2);
        assert!(r2.join("题库/图片/a.png").exists());
        let pj: Value = serde_json::from_str(&fs::read_to_string(r2.join(&nd).join(PROJECT)).unwrap()).unwrap();
        assert!(pj.pointer("/desk/pendingDemo").is_none());
        // 再导入一次 → _2
        assert!(import_zip(&r2, &z).unwrap().ends_with("_2"));
        // 不是考试包
        let bad = r.join("bad.zip");
        fs::write(&bad, b"not a zip").unwrap();
        assert!(import_zip(&r2, &bad).is_err());
    }
}
