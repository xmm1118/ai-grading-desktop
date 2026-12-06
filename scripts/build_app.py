#!/usr/bin/env python3
"""把妙搭版的单文件阅卷应用拷成桌面版前端（app/），并做最小改动：
加载 desk.css / desk.js（桌面存储适配，非桌面环境里什么都不做），改 3 处只在桌面环境生效的提示文字。
用法：python3 scripts/build_app.py <ai-grading 源目录> <输出 app 目录>
每处替换都断言只匹配 1 次，单文件升级后对不上会直接报错。"""
import hashlib, json, os, shutil, sys

src, out = sys.argv[1], sys.argv[2]
here = os.path.dirname(os.path.abspath(__file__))
web = os.path.join(here, "..", "web")
if os.path.exists(out):
    shutil.rmtree(out)
# 公开仓库：不带任何真实学生扫描件与成绩（v6 演示的 stu_*.webp / blank_*.webp / case*.webp / demo_results_v2.json）
REAL = ("build-info.json", "stu_*", "blank_*", "case*.webp", "demo_results_v2.json")
shutil.copytree(src, out, ignore=shutil.ignore_patterns(*REAL))
p = os.path.join(out, "index.html")
s = open(p, encoding="utf-8").read()
src_md5 = hashlib.md5(s.encode("utf-8")).hexdigest()


def rep(a, b):
    global s
    n = s.count(a)
    assert n == 1, (a[:60], n)
    s = s.replace(a, b)


import re
a = s.index('<div hidden id="imgs">'); b = s.index("</div>", a)
assert s[a:b].count("<img") == 40, s[a:b].count("<img")
s = s[:a] + '<div hidden id="imgs">' + s[b:]
rep('<script type="application/json" id="demo" src="demo_results_v2.json"></script>', '<script type="application/json" id="demo"></script>')
rep('"载入演示：44份真实扫描中的18份（A卷12、B卷6），主观题已双评"', '(window.__TAURI_INTERNALS__ ? "载入示范数据（合成的数学期中卷，6 份模拟答卷）" : "载入演示")')
i = s.index('const DEMO_BANNER = "'); j = s.index('";', i)
s = s[:i] + 'const DEMO_BANNER = "示范数据（合成，不含真实学生信息）。' + s[j:]
assert "229045" not in s, "还有真实学号"
rep("  </head>\n  <body>", '    <link rel="stylesheet" href="desk.css" />\n  </head>\n  <body>')
i = s.rfind("</body>")
assert i > 0 and s[i:].strip().endswith("</html>")
s = s[:i] + '<script src="desk.js"></script>\n  ' + s[i:]
rep('r.status === 501 ? "服务端没有安装 LibreOffice"', 'r.status === 501 ? (window.__TAURI_INTERNALS__ ? "本机没找到 LibreOffice / Word / WPS" : "服务端没有安装 LibreOffice")')
rep("<strong>页面不会自动保存，刷新后题库会清空。</strong>", '<strong>${window.__TAURI_INTERNALS__ ? "改动会自动保存到数据目录（题库所有考试共用）。" : "页面不会自动保存，刷新后题库会清空。"}</strong>')
rep('if (!window.parent || window.parent === window) { toast("导出 Word 需要在阅卷工作台页面里使用。"); return; }', 'if (!window.parent || window.parent === window) { toast(window.__TAURI_INTERNALS__ ? "Word 导出没准备好，请稍后再试。" : "导出 Word 需要在阅卷工作台页面里使用。"); return; }')
open(p, "w", encoding="utf-8").write(s)
# 桌面版不连妙搭字体镜像（离线时会拖慢首屏）：去掉 @import，字体回退加上 Windows 自带的微软雅黑
hc = os.path.join(out, "hark.css")
c = open(hc, encoding="utf-8").read()
imp = '@import url("https://miaoda.feishu.cn/fonts/css2?family=Noto+Sans+SC:wght@300;400;500;600&display=swap");\n'
assert c.count(imp) == 1
c = c.replace(imp, "")
old = '--sans: "Noto Sans SC", "GT Standard"'
assert c.count(old) == 1
c = c.replace(old, '--sans: "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "GT Standard"')
open(hc, "w", encoding="utf-8").write(c)
os.makedirs(os.path.join(out, "demo"), exist_ok=True)
shutil.copy(os.path.join(web, "demo", "示范考试.json"), os.path.join(out, "demo", "示范考试.json"))
for f in ("desk.js", "desk.css"):
    shutil.copy(os.path.join(web, f), os.path.join(out, f))
json.dump({"from": "work/code-v6/client/public/ai-grading", "sourceMd5": src_md5, "desk": True}, open(os.path.join(out, "desk-build.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
tot = sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(out) for f in fs)
print("ok", out, f"{tot/1048576:.1f} MB", "source md5", src_md5)
