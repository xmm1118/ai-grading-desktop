//! 自动更新的「多个来源依次试」逻辑（v0.2.2）：不依赖 Tauri / reqwest，便于单元测试。
//! - 清单：GitHub API → raw.githubusercontent.com → jsDelivr（国内多半能连上；分支缓存最长约 12 小时，读到旧版本只是暂时不提示）。
//! - 安装包：GitHub Releases 直连 → jsDelivr（dist-windows 分支里的同名文件）→ ghfast.top 代理。
//!   镜像地址只由程序按 Releases 地址里的文件名拼出来，不接受页面传来的地址；
//!   任何来源下载的文件都必须先通过清单里的 SHA-256 校验，不通过就丢弃、换下一个来源，全部不通过就报错，不会运行。
use sha2::{Digest, Sha256};
use std::future::Future;

pub const REPO: &str = "xmm1118/ai-grading-desktop";
pub const DL_PREFIX: &str = "https://github.com/xmm1118/ai-grading-desktop/releases/download/";

/// 清单地址：(地址, 是否 GitHub API, 来源名)
pub fn manifest_sources() -> Vec<(String, bool, &'static str)> {
    vec![
        (format!("https://api.github.com/repos/{REPO}/contents/latest.json?ref=dist-windows"), true, "GitHub"),
        (format!("https://raw.githubusercontent.com/{REPO}/dist-windows/latest.json"), false, "GitHub raw"),
        (format!("https://cdn.jsdelivr.net/gh/{REPO}@dist-windows/latest.json"), false, "jsDelivr"),
    ]
}

/// 安装包来源：(地址, 来源名)。url 必须是本仓库 Releases 地址，否则只返回空表。
pub fn download_sources(url: &str) -> Vec<(String, &'static str)> {
    if !url.starts_with(DL_PREFIX) {
        return vec![];
    }
    let name = url.rsplit('/').next().unwrap_or("");
    let safe = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    let mut v = vec![(url.to_string(), "GitHub")];
    if safe {
        v.push((format!("https://cdn.jsdelivr.net/gh/{REPO}@dist-windows/{name}"), "jsDelivr"));
        v.push((format!("https://ghfast.top/{url}"), "ghfast.top"));
    }
    v
}

pub fn sha256_hex(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}

/// 依次试每个来源：fetch 失败或 SHA-256 不对都换下一个。成功返回 (文件内容, 来源序号)；全失败返回每个来源的原因。
/// on_try(序号, 来源名) 在每个来源开始前调用（用来更新进度条上的「正在从 X 下载」）。
pub async fn fetch_verified<F, Fut, T>(srcs: &[(String, &'static str)], want_sha: &str, mut fetch: F, mut on_try: T) -> Result<(Vec<u8>, usize), String>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, String>>,
    T: FnMut(usize, &'static str),
{
    let want = want_sha.trim().to_ascii_lowercase();
    if want.len() != 64 || !want.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("版本清单里的 SHA-256 不对".into());
    }
    if srcs.is_empty() {
        return Err("没有可用的下载地址".into());
    }
    let mut why = vec![];
    for (i, (u, name)) in srcs.iter().enumerate() {
        on_try(i, name);
        match fetch(u.clone()).await {
            Ok(buf) => {
                if sha256_hex(&buf) == want {
                    return Ok((buf, i));
                }
                why.push(format!("{name}：文件校验不对（SHA-256 不一致），已丢弃"));
            }
            Err(e) => why.push(format!("{name}：{e}")),
        }
    }
    Err(format!("各个下载来源都没成功（{}）", why.join("；")))
}

#[cfg(test)]
mod t {
    use super::*;
    use std::cell::RefCell;
    use std::future::Future;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    fn block_on<F: Future>(f: F) -> F::Output {
        let mut f = pin!(f);
        let mut cx = Context::from_waker(Waker::noop());
        loop {
            if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
                return v;
            }
        }
    }
    const URL: &str = "https://github.com/xmm1118/ai-grading-desktop/releases/download/v0.2.2/AI-Grading_0.2.2_x64-setup.exe";

    #[test]
    fn sources() {
        let s = download_sources(URL);
        assert_eq!(s.len(), 3);
        assert_eq!(s[0].0, URL);
        assert_eq!(s[1].0, "https://cdn.jsdelivr.net/gh/xmm1118/ai-grading-desktop@dist-windows/AI-Grading_0.2.2_x64-setup.exe");
        assert_eq!(s[2].0, format!("https://ghfast.top/{URL}"));
        assert!(download_sources("https://evil.example/AI-Grading_0.2.2_x64-setup.exe").is_empty());
        assert!(manifest_sources().iter().any(|(u, _, _)| u == "https://cdn.jsdelivr.net/gh/xmm1118/ai-grading-desktop@dist-windows/latest.json"));
    }

    #[test]
    fn switch_on_error_then_ok() {
        let good = b"new installer".to_vec();
        let sha = sha256_hex(&good);
        let tried = RefCell::new(vec![]);
        let r = block_on(fetch_verified(&download_sources(URL), &sha, |u| {
            tried.borrow_mut().push(u.clone());
            let g = good.clone();
            async move { if u.starts_with("https://github.com/") { Err("连接超时".to_string()) } else { Ok(g) } }
        }, |_, _| {}));
        let (buf, i) = r.unwrap();
        assert_eq!(buf, good);
        assert_eq!(i, 1); // GitHub 超时 → jsDelivr
        assert_eq!(tried.borrow().len(), 2);
    }

    #[test]
    fn bad_sha_is_skipped() {
        let good = b"new installer".to_vec();
        let sha = sha256_hex(&good);
        let names = RefCell::new(vec![]);
        // GitHub 断网、jsDelivr 给了被篡改/旧的文件、ghfast 正常
        let r = block_on(fetch_verified(&download_sources(URL), &sha, |u| {
            let g = good.clone();
            async move {
                if u.starts_with("https://github.com/") { Err("连不上".to_string()) }
                else if u.contains("jsdelivr") { Ok(b"tampered".to_vec()) }
                else { Ok(g) }
            }
        }, |_, n| names.borrow_mut().push(n)));
        assert_eq!(r.unwrap().1, 2);
        assert_eq!(*names.borrow(), vec!["GitHub", "jsDelivr", "ghfast.top"]);
    }

    #[test]
    fn all_bad_never_returns_file() {
        let sha = sha256_hex(b"real");
        let r = block_on(fetch_verified(&download_sources(URL), &sha, |_| async { Ok(b"fake".to_vec()) }, |_, _| {}));
        let e = r.unwrap_err();
        assert!(e.contains("SHA-256 不一致"), "{e}");
        assert_eq!(e.matches("已丢弃").count(), 3);
        // 清单 SHA 格式不对：一个来源都不试
        let n = RefCell::new(0);
        let r = block_on(fetch_verified(&download_sources(URL), "abc", |_| { *n.borrow_mut() += 1; async { Ok(vec![]) } }, |_, _| {}));
        assert!(r.is_err());
        assert_eq!(*n.borrow(), 0);
    }
}
