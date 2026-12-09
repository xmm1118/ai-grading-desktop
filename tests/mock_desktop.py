#!/usr/bin/env python3
"""桌面版前端冒烟测试（沙箱里，Chromium + 模拟的 Tauri invoke）。
数据目录操作（考试列表/新建/快照/恢复/zip）调真实的 store.rs（编成 storecli），其余命令用 Python 照 lib.rs 的语义实现。
用法：python3 tests/mock_desktop.py <app 目录> <storecli 路径> <输出目录>
"""
import base64, functools, http.server, json, os, shutil, sys, threading, time, subprocess, urllib.request, urllib.error
from playwright.sync_api import sync_playwright

APP, CLI, OUT = [os.path.abspath(x) for x in sys.argv[1:4]]
os.makedirs(OUT, exist_ok=True)
BASE = "/tmp/aiyj-mock"
shutil.rmtree(BASE, ignore_errors=True)
ROOT = os.path.join(BASE, "我的文档", "AI阅卷数据")
CFGD = os.path.join(BASE, "cfg")
os.makedirs(CFGD, exist_ok=True)
RESULTS = {"ok": [], "fail": []}


def ok(c, name, extra=""):
    (RESULTS["ok"] if c else RESULTS["fail"]).append(f"{name} {extra}".strip())
    print(time.strftime("%H:%M:%S"), ("PASS " if c else "FAIL ") + name, extra, flush=True)


class St:
    root = None
    selftest = None
    exited = False
    # 自动更新模拟：manifest = None 时检查失败（模拟连不上）
    manifest = None
    prog = {"phase": "idle", "got": 0, "total": 0, "err": "", "path": ""}
    runs = []
    opened = []   # update_open_release（手动下载）
    portable = False


VER = json.load(open(os.path.join(os.path.dirname(APP), "src-tauri", "tauri.conf.json"), encoding="utf-8"))["version"]


def pver(v):
    return tuple(int(x) if x.isdigit() else 0 for x in v.lstrip("v").split("-")[0].split("."))


def safe(rel):
    rel = rel.replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    assert parts and all(p != ".." for p in parts) and not rel.startswith("/"), rel
    return os.path.join(St.root, *parts)


def cli(cmd, args):
    r = subprocess.run([CLI, St.root, cmd, json.dumps(args, ensure_ascii=False)], capture_output=True, text=True)
    v = json.loads(r.stdout)
    if "err" in v:
        raise Exception(v["err"])
    return v["ok"]


def cfg_read():
    try:
        return json.load(open(os.path.join(CFGD, "config.json"), encoding="utf-8"))
    except Exception:
        return {}


def invoke(cmd, args):
    a = args or {}
    if cmd == "app_info":
        return {"version": VER, "os": "linux", "selftest": St.selftest, "soffice": None, "configDir": CFGD}
    if cmd == "cfg_load":
        c = cfg_read()
        if c.get("dataDir"):
            St.root = c["dataDir"]; os.makedirs(os.path.join(St.root, "题库", "图片"), exist_ok=True)
        return c
    if cmd == "cfg_save":
        c = a["cfg"]
        if c.get("dataDir"):
            St.root = c["dataDir"]; os.makedirs(os.path.join(St.root, "题库", "图片"), exist_ok=True)
        json.dump(c, open(os.path.join(CFGD, "config.json"), "w", encoding="utf-8"), ensure_ascii=False)
        return None
    if cmd == "default_data_dir":
        return ROOT
    if cmd in ("pick_folder", "pick_save", "pick_open"):
        return None
    if cmd == "set_zoom":
        return None
    if cmd == "desk_exit":
        St.exited = True
        return None
    if cmd == "key_set":
        p = os.path.join(CFGD, "aikey.bin")
        if a["key"]:
            open(p, "w").write("v1:" + base64.b64encode(bytes(b ^ 0x5A for b in a["key"].encode())).decode())
        elif os.path.exists(p):
            os.remove(p)
        return None
    if cmd == "key_has":
        return os.path.exists(os.path.join(CFGD, "aikey.bin"))
    if cmd == "fs_read_text":
        p = safe(a["rel"]); return open(p, encoding="utf-8").read() if os.path.exists(p) else None
    if cmd == "fs_write_text":
        p = safe(a["rel"]); os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w", encoding="utf-8").write(a["text"]); return None
    if cmd == "fs_append_text":
        p = safe(a["rel"]); os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "a", encoding="utf-8").write(a["text"]); return None
    if cmd == "fs_write_b64":
        p = safe(a["rel"])
        if not a["overwrite"] and os.path.exists(p):
            return False
        os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "wb").write(base64.b64decode(a["b64"])); return True
    if cmd == "fs_read_b64":
        p = safe(a["rel"]); return base64.b64encode(open(p, "rb").read()).decode() if os.path.exists(p) else None
    if cmd == "fs_exists":
        return os.path.exists(safe(a["rel"]))
    if cmd == "fs_list":
        p = safe(a["rel"]); return os.listdir(p) if os.path.isdir(p) else []
    if cmd == "open_path":
        return None
    if cmd == "doc_convert":
        raise Exception("NOT_FOUND")
    if cmd == "ai_fetch":
        hd = dict(a["headers"])
        key = None
        for k, v in list(hd.items()):
            if "__DESK_KEY__" in v:
                kp = os.path.join(CFGD, "aikey.bin")
                if not os.path.exists(kp):
                    raise Exception("还没有填 API Key")
                key = bytes(b ^ 0x5A for b in base64.b64decode(open(kp).read()[3:])).decode()
                hd[k] = v.replace("__DESK_KEY__", key)
        # 沙箱出网网关会替请求补鉴权，这里不真发：只检查占位符有没有换掉，按假 Key 回 401
        auth = hd.get("Authorization", "")
        if "__DESK_KEY__" in auth or not auth.startswith("Bearer sk-"):
            return {"status": 500, "ctype": "text/plain", "b64": base64.b64encode(b"placeholder not replaced").decode()}
        return {"status": 401, "ctype": "application/json", "b64": base64.b64encode(b'{"message":"Invalid token"}').decode()}
        req = urllib.request.Request(a["url"], data=a["body"].encode() if a.get("body") else None, method=a["method"], headers=hd)
        try:
            r = urllib.request.urlopen(req, timeout=20); st, body, ct = r.status, r.read(), r.headers.get("content-type", "")
        except urllib.error.HTTPError as e:
            st, body, ct = e.code, e.read(), e.headers.get("content-type", "")
        except Exception:
            raise Exception("连不上服务器（检查网络或地址）")
        return {"status": st, "ctype": ct, "b64": base64.b64encode(body).decode()}
    if cmd == "update_check":
        m = St.manifest
        if not m:
            raise Exception("连不上 GitHub")
        k = "portable" if St.portable else "setup"
        return {"current": VER, "latest": m["version"], "newer": pver(m["version"]) > pver(VER), "portable": St.portable, "notes": m.get("notes", ""), "date": m.get("date", ""), "size": m[k]["size"], "assetOk": True, "source": "api"}
    if cmd == "update_progress":
        return dict(St.prog)
    if cmd == "update_download":
        # 照 upsrc.rs：依次试 GitHub → jsDelivr → ghfast.top；_gh_down = GitHub 不通，_bad = 每个来源的文件都校验不对
        tot = St.manifest["setup"]["size"]
        srcs = ["GitHub", "jsDelivr", "ghfast.top"]
        if St.manifest.get("_gh_down"):
            St.prog = {"phase": "downloading", "got": 0, "total": 0, "err": "", "path": "", "src": "GitHub"}; time.sleep(0.6)
            srcs = srcs[1:]
        for i in range(1, 6):
            St.prog = {"phase": "downloading", "got": tot * i // 5, "total": tot, "err": "", "path": "", "src": srcs[0]}; time.sleep(0.25)
        if St.manifest.get("_bad"):
            St.prog = {"phase": "error", "got": tot, "total": tot, "err": "各个下载来源都没成功（" + "；".join(f"{x}：文件校验不对（SHA-256 不一致），已丢弃" for x in ["GitHub", "jsDelivr", "ghfast.top"]) + "）", "path": ""}
            raise Exception(St.prog["err"])
        path = f"/tmp/ai-grading-update/AI-Grading_{St.manifest['version']}_x64-setup.exe"
        St.prog = {"phase": "done", "got": tot, "total": tot, "err": "", "path": path, "src": srcs[0]}
        return path
    if cmd == "update_run":
        St.runs.append(a); return None
    if cmd == "update_open_release":
        St.opened.append(a.get("ver")); return None
    if cmd in ("exam_list", "exam_create", "exam_ensure_dirs", "backup_snapshot", "backup_list", "backup_restore", "zip_export", "zip_import"):
        return cli(cmd, a)
    raise Exception("mock 没有这个命令 " + cmd)


INIT = """
// 跟 Windows 上的 Tauri 一样：命令走 fetch('http://ipc.localhost/<命令>')（2026-12-06 真机发现 fetch 拦截会把它转给自己卡死）
window.__TAURI_INTERNALS__ = { invoke: (cmd, args) => fetch('http://ipc.localhost/' + cmd, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args || {}) }).then((r) => r.json()).then((v) => { if ('err' in v) throw v.err; return v.ok; }) };
"""


def serve():
    class Q(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    h = functools.partial(Q, directory=APP)
    s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s.server_address[1]


PORT = serve()
URL = f"http://127.0.0.1:{PORT}/index.html"
ERRS = []


def launch(p, selftest=None, vp=(1366, 860)):
    St.selftest, St.exited = selftest, False
    b = p.chromium.launch()
    ctx = b.new_context(viewport={"width": vp[0], "height": vp[1]}, device_scale_factor=1)
    pg = ctx.new_page()

    def mi(cmd, args):
        try:
            return json.dumps({"ok": invoke(cmd, json.loads(args))}, ensure_ascii=False)
        except Exception as e:
            return json.dumps({"err": str(e)}, ensure_ascii=False)
    pg.route("http://ipc.localhost/**", lambda route: route.fulfill(status=200, content_type="application/json", headers={"Access-Control-Allow-Origin": "*"}, body=mi(route.request.url.rsplit("/", 1)[1], route.request.post_data or "{}")))
    pg.add_init_script(INIT)
    pg.on("dialog", lambda d: d.accept())
    pg.on("pageerror", lambda e: ERRS.append(str(e)))
    pg.on("console", lambda m: (m.type == "error" or "[desk]" in m.text) and print("   console:", time.strftime("%H:%M:%S"), m.text[:200], flush=True))
    pg.goto(URL)
    return b, pg


def wait(pg, js, t=60):
    t0 = time.time()
    while time.time() - t0 < t:
        try:
            if pg.evaluate(js):
                return True
        except Exception:
            pass
        pg.wait_for_timeout(400)
    return False


def shot(pg, n):
    pg.screenshot(path=os.path.join(OUT, n + ".png"))


with sync_playwright() as p:
    # ---- 1. 首次打开：选数据目录 → 示范考试 → 引导提示 ----
    b, pg = launch(p)
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && document.querySelector('#dkDlg').textContent.includes('欢迎')", 20), "首次打开弹「选数据目录」")
    shot(pg, "01_首次_选数据目录")
    pg.click("#dkDlg [data-def]")
    ok(wait(pg, "window.__desk && __desk.ready && __desk.desk.demo && !__desk.desk.pendingDemo && document.querySelector('#dkDlg[open]')", 90), "示范考试放好并提示引导")
    shot(pg, "02_示范考试_引导提示")
    ok(wait(pg, "!!(__desk.t && __desk.t.files)", 60), "示范原图和切题图后台补完", pg.evaluate("__desk.t"))
    st = pg.evaluate("__deskT.state()")
    ok(st["students"] == 6, "示范考试 6 人", st["students"])
    ex = st["exam"]
    ed = os.path.join(ROOT, ex)
    for rel in ["00_项目.json", "04_评分/评分.json", "05_成绩分析/成绩汇总.csv"]:
        ok(os.path.exists(os.path.join(ed, rel)), "文件 " + rel)
    ok(os.path.exists(os.path.join(ROOT, "题库", "题库.json")), "文件 题库/题库.json")
    ok(len(os.listdir(os.path.join(ed, "02_答卷原图"))) >= 12, "02_答卷原图", len(os.listdir(os.path.join(ed, "02_答卷原图"))))
    ncrop = sum(len(fs) for _, _, fs in os.walk(os.path.join(ed, "03_切题")))
    ok(ncrop >= 30, "03_切题 切图数", ncrop)
    pj = open(os.path.join(ed, "00_项目.json"), encoding="utf-8").read()
    ok("data:image" not in pj and len(pj) < 2_000_000, "00_项目.json 不含图片", len(pj))
    # 引导：试玩改动，结束后清掉
    pg.click("#dkDlg [data-go]")
    ok(wait(pg, "!!document.querySelector('#dkGuide')", 10), "引导卡片出现")
    shot(pg, "03_引导第1步")
    pg.evaluate("S.roster.push({name:'试玩学生',no:'000',cls:''}); render();")
    for i in range(2):
        pg.click("#dkGuide [data-g=next]"); pg.wait_for_timeout(500)
    shot(pg, "04_引导_复核步")
    pg.wait_for_timeout(2500)
    pg.evaluate("__deskT.save()")
    ok("试玩学生" in open(os.path.join(ed, "00_项目.json"), encoding="utf-8").read(), "试玩改动先存盘了")
    pg.evaluate("__deskT.guideEnd()")
    ok(wait(pg, "window.__desk && __desk.ready && !document.querySelector('#dkGuide')", 30), "引导结束后重新打开")
    pg.wait_for_timeout(1500)
    ok(not pg.evaluate("S.roster.some(r => r.name === '试玩学生')"), "试玩改动已清掉（内存）")
    ok("试玩学生" not in open(os.path.join(ed, "00_项目.json"), encoding="utf-8").read(), "试玩改动已清掉（文件）")
    ok(not any("引导前" in x for x in os.listdir(os.path.join(ed, "备份"))), "引导快照用完删掉")
    # 各页截图
    for tab in ["ocr", "review", "grades", "ana"]:
        pg.evaluate(f"go('{tab}')"); pg.wait_for_timeout(1200); shot(pg, f"05_{tab}")
    pg.evaluate("go('home')"); pg.wait_for_timeout(500)
    pg.click("#dkExam"); pg.wait_for_timeout(800); shot(pg, "06_考试列表")
    pg.keyboard.press("Escape"); pg.wait_for_timeout(300)
    pg.click(".dk-more summary"); pg.wait_for_timeout(300); shot(pg, "07_更多菜单")
    pg.click("[data-dk=share]"); pg.wait_for_timeout(300); shot(pg, "08_共享下一版")
    pg.keyboard.press("Escape")
    pg.click("[data-aiset]"); pg.wait_for_timeout(500)
    pg.fill("#aicKey", "sk-mock-123456")
    pg.wait_for_timeout(2500)
    ok(pg.evaluate("__deskT.state().key") == "PH", "填的 Key 存进本机、页面只留占位")
    shot(pg, "09_AI设置")
    pg.evaluate("AIDLG.close()")
    pg.wait_for_timeout(1500); pg.evaluate("__deskT.save()")
    allj = "".join(open(os.path.join(dp, f), encoding="utf-8", errors="ignore").read() for dp, _, fs in os.walk(ROOT) for f in fs if f.endswith((".json", ".jsonl", ".csv")))
    ok("sk-mock-123456" not in allj and "__DESK_KEY__" not in allj, "数据目录里没有 Key")
    # 导出：成绩 Excel/CSV 走拦截
    pg.evaluate("go('grades')"); pg.wait_for_timeout(800)
    pg.evaluate("download('成绩导出测试.csv', 'a,b', 'text/csv')"); pg.wait_for_timeout(1000)
    ok(os.path.exists(os.path.join(ed, "05_成绩分析", "成绩导出测试.csv")), "导出文件存进 05_成绩分析")
    # 改一个分 → 改分日志只追加
    n0 = sum(1 for _ in open(os.path.join(ed, "04_评分/改分日志.jsonl"), encoding="utf-8")) if os.path.exists(os.path.join(ed, "04_评分/改分日志.jsonl")) else 0
    r = pg.evaluate("""(() => { const sid = students()[0], q = SUBJ[0]; if (typeof logScore !== 'function') return 'nolog';
        logScore(sid, q, 1, 2, '冒烟测试改分', '电脑'); render(); return sid + ':' + q; })()""")
    pg.wait_for_timeout(2500); pg.evaluate("__deskT.save()")
    n1 = sum(1 for _ in open(os.path.join(ed, "04_评分/改分日志.jsonl"), encoding="utf-8"))
    ok(n1 == n0 + 1, "改分日志追加一行", f"{n0}->{n1} {r}")
    shot(pg, "10_成绩页")
    b.close()

    # ---- 2. 自检流程（同 Windows CI）：phase 1 → 1b（重载） → 退出 ----
    b, pg = launch(p, selftest="1")
    t0 = time.time()
    while not St.exited and time.time() - t0 < 120:
        pg.wait_for_timeout(500)
    ok(St.exited, "自检 phase1/1b 跑完并退出")
    b.close()
    for ph in ["p1", "p1b"]:
        f = os.path.join(ROOT, "_selftest", ph + ".json")
        if os.path.exists(f):
            R = json.load(open(f, encoding="utf-8"))
            for x in R["ok"]: ok(True, f"[{ph}] {x}")
            for x in R["fail"]: ok(False, f"[{ph}] {x}")
        else:
            ok(False, f"自检结果 {ph} 没有")
    # ---- 3. 重启：phase 2 ----
    b, pg = launch(p, selftest="2x")
    t0 = time.time()
    while not St.exited and time.time() - t0 < 60:
        pg.wait_for_timeout(500)
    b.close()
    f = os.path.join(ROOT, "_selftest", "p2.json")
    if os.path.exists(f):
        R = json.load(open(f, encoding="utf-8"))
        for x in R["ok"]: ok(True, f"[p2] {x}")
        for x in R["fail"]: ok(False, f"[p2] {x}")
    else:
        ok(False, "自检结果 p2 没有")
    # ---- 4. 图片外置往返：上传的答卷原图、题目配图存文件，重启后读回 ----
    b, pg = launch(p)
    wait(pg, "window.__desk && __desk.ready", 30)
    lst = pg.evaluate("__deskT.exams()")
    d2 = [x["dir"] for x in lst if x["dir"].startswith("示范考试_")][0]
    pg.evaluate(f"__deskT.switchTo({json.dumps(d2)})")
    wait(pg, f"window.__desk && __desk.ready && __desk.exam === {json.dumps(d2)}", 30)
    r = pg.evaluate("""(async () => {
      const c = document.createElement('canvas'); c.width = 800; c.height = 560; const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 560); x.fillStyle = '#000'; x.font = '40px sans-serif'; x.fillText('上传答卷测试 ' + Date.now(), 40, 100);
      const url = c.toDataURL('image/jpeg', 0.8); const sid = students()[0];
      S.data.students[sid].uploaded = true; await putImg('im_' + sid + '_A', url);
      const q = newQ({ stem: '带图题（冒烟）', imgs: [{ src: c.toDataURL('image/png') }] }); S.bank.push(q); render();
      await new Promise((r) => setTimeout(r, 2500)); await __deskT.save();
      return { sid, len: url.length, qid: q.id };
    })()""")
    ed2 = os.path.join(ROOT, d2)
    raw = [f for f in os.listdir(os.path.join(ed2, "02_答卷原图")) if f.startswith(r["sid"] + "_A_") and f.endswith(".jpg")]
    ok(len(raw) >= 1, "上传的答卷原图存成 02_答卷原图/学号_页_哈希.jpg", raw)
    pj = open(os.path.join(ed2, "00_项目.json"), encoding="utf-8").read()
    ok("deskfile:@exam/02_答卷原图/" in pj and "data:image" not in pj, "00_项目.json 只存图片引用")
    bj = open(os.path.join(ROOT, "题库", "题库.json"), encoding="utf-8").read()
    bimgs = os.listdir(os.path.join(ROOT, "题库", "图片"))
    ok("deskfile:@bank/图片/" in bj and "data:image" not in bj and len(bimgs) >= 1, "题目配图存进 题库/图片", len(bimgs))
    pg.evaluate("location.reload()")
    wait(pg, "window.__desk && __desk.ready", 30); pg.wait_for_timeout(1500)
    back = pg.evaluate(f"""(() => {{ const im = imgEl({json.dumps(r['sid'])}, 'A'); const q = S.bank.find((x) => x.id === {json.dumps(r['qid'])});
      return {{ sheet: im && im.src.slice(0, 23), w: im && im.naturalWidth, bank: q && q.imgs[0] && q.imgs[0].src.slice(0, 22) }}; }})()""")
    ok(back["sheet"] == "data:image/jpeg;base64," and back["w"] == 800, "重载后答卷原图读回", back)
    ok(back["bank"] == "data:image/png;base64,", "重载后题目配图读回", back)
    b.close()
    # ---- 6. 自动更新：启动时检查 → 弹窗（更新说明）→ 下载进度 → 打开安装包并存盘退出；跳过此版本；手动检查；连不上 ----
    def mani(v, **kw):
        return {"version": v, "notes": "- 题库多维查重\n- 启动时检查新版本", "date": "2026-12-09", "setup": {"url": f"https://github.com/xmm1118/ai-grading-desktop/releases/download/v{v}/AI-Grading_{v}_x64-setup.exe", "sha256": "0" * 64, "size": 9 * 1048576}, "portable": {"url": "x", "sha256": "0" * 64, "size": 30 * 1048576}, **kw}
    nv = ".".join(map(str, (pver(VER)[0], pver(VER)[1], pver(VER)[2] + 1)))
    St.manifest = mani(nv, _gh_down=True); St.runs = []
    b, pg = launch(p)
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && /发现新版本/.test(document.querySelector('#dkDlg').textContent)", 20), f"启动约 4 秒后提示新版本 v{nv}")
    ok("题库多维查重" in pg.inner_text("#dkDlg"), "弹窗里有更新说明")
    shot(pg, "12_发现新版本")
    pg.click("#dkDlg [data-u=go]")
    ok(wait(pg, "!!document.querySelector('#dkUpd progress')", 5), "下载时显示进度条")
    ok(wait(pg, "/来源：jsDelivr/.test((document.querySelector('#dkUpd')||{}).textContent||'')", 5), "GitHub 连不上时自动换 jsDelivr，进度条写出来源")
    shot(pg, "13_下载进度")
    t0 = time.time()
    while not St.exited and time.time() - t0 < 15:
        pg.wait_for_timeout(300)
    ok(St.runs and St.runs[-1].get("silent") is False and St.runs[-1]["path"].endswith(f"AI-Grading_{nv}_x64-setup.exe"), "下载完打开安装包（不静默）", St.runs[-1:] )
    ok(St.exited, "打开安装包后先存盘再退出")
    b.close()
    # 跳过此版本 → 下次启动不弹；手动检查仍能看到
    St.prog = {"phase": "idle", "got": 0, "total": 0, "err": "", "path": ""}
    b, pg = launch(p)
    wait(pg, "document.querySelector('#dkDlg[open]') && /发现新版本/.test(document.querySelector('#dkDlg').textContent)", 20)
    pg.click("#dkDlg [data-u=skip]"); pg.wait_for_timeout(500)
    ok(cfg_read().get("updSkip") == nv, "「跳过这个版本」记进配置", cfg_read().get("updSkip"))
    b.close()
    b, pg = launch(p)
    wait(pg, "window.__desk && __desk.ready", 30); pg.wait_for_timeout(6000)
    ok(not pg.evaluate("!!(document.querySelector('#dkDlg[open]') && /发现新版本/.test(document.querySelector('#dkDlg').textContent))"), "跳过的版本启动时不再弹")
    pg.click(".dk-more summary"); pg.click("[data-dk=upd]")
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && /发现新版本/.test(document.querySelector('#dkDlg').textContent)", 10), "「更多 → 检查更新」手动仍能看到跳过的版本")
    # 校验失败：提示原因、按钮恢复、不退出
    St.manifest = mani(nv, _bad=True); St.runs = []; St.exited = False
    pg.click("#dkDlg [data-u=go]")
    ok(wait(pg, "/校验不对/.test((document.querySelector('#dkUpd')||{}).textContent||'')", 10), "SHA-256 不一致时提示、不安装")
    ok(not St.runs and not St.exited, "校验失败时不打开安装包、不退出")
    ok(pg.evaluate("/jsDelivr.*ghfast/.test(document.querySelector('#dkUpd').textContent)"), "三个来源都校验失败时逐个写明原因")
    St.opened = []; pg.click("#dkUpd [data-u=rel]"); pg.wait_for_timeout(400)
    ok(St.opened == [nv], "失败后「手动下载」打开对应版本的 Releases 页", St.opened)
    shot(pg, "14_校验失败")
    b.close()
    # 已是最新 / 连不上
    St.manifest = mani(VER)
    b, pg = launch(p)
    wait(pg, "window.__desk && __desk.ready", 30); pg.wait_for_timeout(5500)
    ok(not pg.evaluate("!!document.querySelector('#dkDlg[open]')"), "已是最新时启动不弹")
    pg.click(".dk-more summary"); pg.click("[data-dk=upd]")
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && /已经是最新版本/.test(document.querySelector('#dkDlg').textContent)", 10), "手动检查：已经是最新版本")
    pg.keyboard.press("Escape"); St.manifest = None
    pg.click(".dk-more summary"); pg.click("[data-dk=upd]")
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && /没连上更新服务器/.test(document.querySelector('#dkDlg').textContent)", 10), "连不上时说明原因")
    St.opened = []; pg.click("#dkDlg [data-rel]"); pg.wait_for_timeout(400)
    ok(St.opened == [None], "连不上时也有「手动下载」（打开 Releases 列表页）", St.opened)
    b.close()
    # 免安装版：文案不同、下载后不退出
    St.manifest = mani(nv); St.portable = True; St.runs = []; St.exited = False
    c = cfg_read(); c.pop("updSkip", None); json.dump(c, open(os.path.join(CFGD, "config.json"), "w", encoding="utf-8"), ensure_ascii=False)
    b, pg = launch(p)
    ok(wait(pg, "document.querySelector('#dkDlg[open]') && /免安装版/.test(document.querySelector('#dkDlg').textContent)", 20), "免安装版：弹窗说明新 exe 放哪")
    pg.click("#dkDlg [data-u=go]")
    ok(wait(pg, "/新版已下载/.test((document.querySelector('#dkUpd')||{}).textContent||'')", 10) and not St.exited, "免安装版下载后打开文件夹、不退出")
    b.close(); St.portable = False; St.manifest = None
    # ---- 5. 窄窗口 / 横屏小屏截图 ----
    b, pg = launch(p, vp=(1024, 640))
    wait(pg, "window.__desk && __desk.ready", 30); pg.wait_for_timeout(1000); shot(pg, "11_窄窗口1024")
    b.close()

ok(not ERRS, "没有页面脚本报错", ERRS[:5])
RESULTS["fail"] = [x for x in RESULTS["fail"] if x]
RESULTS["ok"] = [x for x in RESULTS["ok"] if x]
json.dump(RESULTS, open(os.path.join(OUT, "result.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(f"\n通过 {len(RESULTS['ok'])}，失败 {len(RESULTS['fail'])}")
