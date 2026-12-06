#!/usr/bin/env python3
"""用合成示范数据（output/示范数据.zip：高一数学期中模拟卷、20 名虚构学生、6 份模拟答卷）做桌面版的示范考试项目。
导入示范项目 → 上传 6 份模拟答卷 → 识别 → 用固定随机数「模拟 AI 评分」（不调真模型）→ 导出项目 JSON。
用法：python3 scripts/make_demo.py <ai-grading 目录（妙搭版单文件）> <示范数据目录> <输出 json>"""
import glob, json, os, sys, threading, functools, http.server
from playwright.sync_api import sync_playwright
ROOT, DEMO, OUT = sys.argv[1:4]
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
files = sorted(glob.glob(f"{DEMO}/模拟答卷/答卷*_*.jpg"))
assert len(files) == 12, files
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1440, "height": 900}); errs = []
    pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("dialog", lambda d: d.accept())
    pg.goto(f"http://127.0.0.1:{srv.server_address[1]}/index.html"); pg.wait_for_function("typeof S==='object' && window.XLSX")
    pg.set_input_files("#fileImport", f"{DEMO}/示范项目_数学试卷答题卡.json"); pg.wait_for_function("() => tplHas() && S.roster.length", timeout=20000)
    pg.evaluate("go('up')"); pg.wait_for_timeout(300)
    pg.set_input_files("#uScan", files)
    pg.wait_for_function("() => S.ups.length > 0 && !/正在处理/.test((document.querySelector('#uMsg')||{}).textContent||'')", timeout=150000); pg.wait_for_timeout(800)
    pg.click("#uAdd"); pg.wait_for_timeout(1500)
    n = pg.evaluate("students().length"); print("学生", n); assert n == 6
    pg.evaluate("""() => { S.me = '示范老师'; AIKEY = 'demo'; AIC.two = false; AI.n = 2; AI.conc = 2;
      let seed = 20261206; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      chat = async (model, content) => { const t = (Array.isArray(content) ? content.map(c => c.text || '').join('') : String(content));
        const q = (t.match(/第(\\d+)题答题框/) || [])[1] || ''; const full = +FULL[q] || 5;
        const f = 0.35 + rnd() * 0.65, sc = Math.round(full * f * 2) / 2, conf = +(0.55 + rnd() * 0.42).toFixed(2);
        return JSON.stringify({ matched: q, transcript: '【示范数据】这是模拟评分，不是真实 AI 转写。第' + q + '题作答要点若干。',
          points: [{ point: '按细则给分（模拟）', max: full, score: sc, evidence: '（模拟）', confidence: conf }], total: sc, comment: sc >= full * 0.8 ? '基本正确（模拟）' : '要点不全（模拟）',
          confidence: conf, legibility: +(0.6 + rnd() * 0.4).toFixed(2), altered: rnd() < 0.1, blank: false }); }; }""")
    pg.evaluate("startAI()"); pg.wait_for_function("() => !RUN.running && aiPending().length === 0", timeout=180000)
    pg.evaluate("AIKEY = ''; S.me = ''")
    proj = pg.evaluate("JSON.stringify(projectJSON())")
    print("报错", errs[:3])
    b.close()
d = json.loads(proj)
d["ai"] = {k: v for k, v in d.get("ai", {}).items()}
json.dump(d, open(OUT, "w", encoding="utf-8"), ensure_ascii=False)
print("写出", OUT, os.path.getsize(OUT), "字节；考试", d["exam"]["name"], "学生", len(d["data"]["students"]))
