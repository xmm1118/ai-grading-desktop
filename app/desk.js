/* AI阅卷系统 · 桌面版存储适配（Tauri 2）
 * 只在桌面 exe 里生效：浏览器 / 妙搭里打开时没有 window.__TAURI_INTERNALS__，这里什么都不做，原来的逻辑（含飞书桥）照旧。
 * 做的事：
 *  - 考试按文件夹存进「数据目录」：00_项目.json、01_试卷/、02_答卷原图/、03_切题/、04_评分/（评分.json + 只追加的 改分日志.jsonl）、05_成绩分析/、备份/；题库单独 题库/题库.json + 题库/图片/
 *  - 图片（答卷原图、空白卡、题目配图）存成文件，JSON 里只留 "deskfile:@exam/…" / "deskfile:@bank/…" 引用
 *  - 自动保存（改动后约 1 秒），大操作前自动快照（保留最近 10 份）；导出 / 导入整场考试 .zip
 *  - AI 请求、.doc 转换走 Rust 端；API Key 加密存本机，页面里只有占位符
 *  - 首次打开：选数据目录 → 自带示范考试 → 可跳过的上手引导（试玩的改动结束后清掉）
 */
(function deskAdapter() {
  "use strict";
  const TI = window.__TAURI_INTERNALS__;
  if (!TI || typeof TI.invoke !== "function") return;
  const inv = (cmd, args) => TI.invoke(cmd, args || {});
  const PH = "__DESK_KEY__";
  const KEEP = 10;
  const GRADE_KEYS = ["data", "review", "omr", "omrD", "ev", "audit", "marks", "essay", "pend"];
  const D = (window.__desk = { ready: false, exam: "", root: "", cfg: {}, info: {}, desk: {}, saves: 0, lastErr: "", log: [] });
  const $d = (s, r = document) => r.querySelector(s);
  const h = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = (d = new Date()) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const nowText = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const say = (...a) => { const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "); D.log.push(s); if (D.log.length > 300) D.log.shift(); console.log("[desk]", s); };
  const fnv = (s, seed) => { let x = seed >>> 0; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193); } return (x >>> 0).toString(16).padStart(8, "0"); };
  const hashOf = (s) => fnv(s, 0x811c9dc5) + fnv(s, 0x12345678).slice(0, 4) + "-" + s.length.toString(36);
  const ab2b64 = (buf) => { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const b642u8 = (b) => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/svg+xml": "svg", "image/x-emf": "emf", "image/x-wmf": "wmf", "image/tiff": "tif", "application/pdf": "pdf" };
  const MIME = { ...Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m])), jpg: "image/jpeg", jpeg: "image/jpeg" };
  const safeName = (s) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 60) || "文件";
  const exRel = (rel) => `${D.exam}/${rel}`;

  /* ---------- 文件读写 ---------- */
  const readText = (rel) => inv("fs_read_text", { rel });
  const writeText = (rel, text) => inv("fs_write_text", { rel, text });
  const readJSON = async (rel) => { const t = await readText(rel); if (t == null) return null; try { return JSON.parse(t); } catch (e) { say("JSON 坏了", rel, String(e)); return null; } };

  /* ---------- 图片外置：dataURL ⇄ deskfile 引用 ---------- */
  const REF = new Map(); // dataURL → 引用
  const placeOf = (top) => top === "bank" ? ["@bank", "图片"] : GRADE_KEYS.includes(top) ? ["@exam", "04_评分/图片"] : top === "sheets" || top === "mobile" ? ["@exam", "02_答卷原图"] : top === "tplImg" ? ["@exam", "01_试卷"] : ["@exam", "01_试卷/图片"];
  const realRel = (ref) => { const m = /^deskfile:(@exam|@bank)\/(.+)$/.exec(ref); if (!m) return null; return m[1] === "@bank" ? `题库/${m[2]}` : exRel(m[2]); };
  function externer(top, writes, hint) {
    return function (key, val) {
      if (typeof val !== "string" || val.length < 300 || val.charCodeAt(0) !== 100 || !val.startsWith("data:")) return val;
      const hit = REF.get(val); if (hit) return hit;
      const c = val.indexOf(","), head = val.slice(5, c);
      if (c < 0) return val;
      let b64 = "";
      if (/;base64$/i.test(head)) b64 = val.slice(c + 1);
      else { try { b64 = btoa(unescape(encodeURIComponent(decodeURIComponent(val.slice(c + 1))))); } catch (e) { return val; } } // 例：空白答题卡 SVG（URL 编码）
      const mime = head.replace(/;.*$/, "").toLowerCase(), ext = EXT[mime] || "bin";
      const [base, dir] = placeOf(top), hh = hashOf(val).slice(0, 12);
      const nm = hint ? `${hint(this, key)}_${hh}` : hh;
      const ref = `deskfile:${base}/${dir}/${safeName(nm)}.${ext}`;
      writes.push({ ref, rel: realRel(ref), b64, val });
      REF.set(val, ref);
      return ref;
    };
  }
  async function inflate(text) {
    const refs = [...new Set(text.match(/deskfile:@(?:exam|bank)\/[^"\\]+/g) || [])], map = new Map();
    let miss = 0, i = 0;
    const work = async () => { while (i < refs.length) { const ref = refs[i++]; try { const b = await inv("fs_read_b64", { rel: realRel(ref) }); if (b == null) { miss++; continue; } const ext = (ref.match(/\.(\w+)$/) || [])[1] || ""; const url = `data:${MIME[ext.toLowerCase()] || "application/octet-stream"};base64,${b}`; map.set(ref, url); REF.set(url, ref); } catch (e) { miss++; } } };
    await Promise.all([work(), work(), work(), work()]);
    if (miss) D.missing = (D.missing || 0) + miss;
    return JSON.parse(text, (k, v) => (typeof v === "string" && v.startsWith("deskfile:") ? map.get(v) ?? "" : v));
  }

  /* ---------- 保存 ---------- */
  const LAST = {}; // 各文件上次写入的指纹
  let saving = null, again = false, dirtyT = 0, firstDirty = 0;
  function dirty() {
    if (!D.ready || D.loading) return;
    const t = Date.now(); if (!firstDirty) firstDirty = t;
    clearTimeout(dirtyT);
    dirtyT = setTimeout(() => { firstDirty = 0; saveNow().catch(() => {}); }, t - firstDirty > 4000 ? 0 : 1000);
  }
  function setSt(text, bad) { const el = $d("#dkSt"); if (el) { el.textContent = text; el.classList.toggle("is-bad", !!bad); el.title = text; } }
  async function saveNow() {
    if (!D.exam || D.loading || !D.ready) return;
    if (saving) { again = true; return saving; }
    saving = (async () => {
      try { await doSave(); D.lastErr = ""; }
      catch (e) { D.lastErr = String((e && e.message) || e); setSt("保存失败：" + D.lastErr, true); say("保存失败", D.lastErr); }
      finally { saving = null; }
      if (again) { again = false; return saveNow(); }
    })();
    return saving;
  }
  async function doSave() {
    let full;
    try { full = projectJSON(); } catch (e) { say("项目整理不出来", String(e)); return; }
    const writes = [], parts = {};
    for (const k of Object.keys(full)) {
      if (full[k] === undefined) continue;
      const hint = k === "sheets" ? function (obj, key) { const sid = Object.keys(full.sheets).find((s) => full.sheets[s] === obj); return `${sid || "答卷"}_${key}`; } : null;
      parts[k] = JSON.stringify(full[k], externer(k, writes, hint));
    }
    // 先写图片（同名即同图，已有的跳过）
    for (const w of writes) {
      try { await inv("fs_write_b64", { rel: w.rel, b64: w.b64, overwrite: false }); }
      catch (e) { REF.delete(w.val); throw e; }
    }
    const obj = (keys) => "{" + keys.filter((k) => parts[k] !== undefined).map((k) => JSON.stringify(k) + ":" + parts[k]).join(",") + "}";
    const desk = D.desk;
    let wrote = 0;
    // 题库（所有考试共用）
    if (parts.bank !== undefined) { const t = parts.bank; const hh = hashOf(t); if (LAST.bank !== hh) { await writeText("题库/题库.json", t); LAST.bank = hh; wrote++; } }
    // 评分（04_评分/评分.json）+ 改分日志只追加
    const gk = GRADE_KEYS.filter((k) => parts[k] !== undefined);
    const gt = obj(gk), gh = hashOf(gt);
    if (LAST.grade !== gh) { await writeText(exRel("04_评分/评分.json"), gt); LAST.grade = gh; wrote++; }
    const log = (S.audit && Array.isArray(S.audit.log)) ? S.audit.log : [];
    const n0 = +desk.logN || 0;
    if (log.length > n0) { await inv("fs_append_text", { rel: exRel("04_评分/改分日志.jsonl"), text: log.slice(n0).map((x) => JSON.stringify(x)).join("\n") + "\n" }); desk.logN = log.length; }
    else if (log.length < n0) desk.logN = log.length;
    // 项目其余部分
    const rest = Object.keys(parts).filter((k) => k !== "bank" && !GRADE_KEYS.includes(k));
    const body = obj(rest), bh = hashOf(body + "|" + desk.logN + "|" + desk.name + "|" + !!desk.pendingDemo);
    if (LAST.proj !== bh) {
      desk.saved = nowText(); desk.ver = D.info.version || "";
      await writeText(exRel("00_项目.json"), body.slice(0, -1) + (rest.length ? "," : "") + '"desk":' + JSON.stringify(desk) + "}");
      LAST.proj = bh; wrote++;
    }
    // 05_成绩分析/成绩汇总.csv（导出口径同成绩页：未确认的分按当前设置）
    if (S.data && typeof gradeRows === "function" && typeof gradeLines === "function") {
      try {
        const rows = typeof expRows === "function" ? expRows(gradeRows()) : gradeRows();
        const csv = "\ufeff" + gradeLines(rows, true).map((r) => r.map((c) => { const s = String(c ?? ""); return /[",\n\t]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\r\n");
        const ch = hashOf(csv);
        if (LAST.csv !== ch) { await writeText(exRel("05_成绩分析/成绩汇总.csv"), csv); LAST.csv = ch; }
      } catch (e) { say("成绩汇总没写", String(e)); }
    }
    if (wrote || writes.length) { D.saves++; say("已保存", { files: wrote, imgs: writes.length }); }
    if (wrote || writes.length || !$d("#dkSt").textContent.startsWith("已自动保存")) setSt("已自动保存 " + nowText().slice(11));
  }
  /* ---------- 快照 ---------- */
  let lastSnap = 0;
  async function snap(reason, force) {
    if (!D.exam || !D.ready || D.loading) return "";
    if (!force && Date.now() - lastSnap < 15000) return "";
    lastSnap = Date.now();
    try { const id = await inv("backup_snapshot", { exam: D.exam, label: `${stamp()}_${reason}`, keep: KEEP }); say("快照", id); return id; }
    catch (e) { say("快照失败", String(e)); return ""; }
  }

  /* ---------- 载入考试 ---------- */
  async function loadExam(dir) {
    D.loading = true; D.exam = dir;
    setSt("正在打开…");
    await inv("exam_ensure_dirs", { exam: dir }).catch(() => {});
    const pt = await readText(exRel("00_项目.json"));
    if (pt == null) throw new Error("这场考试的 00_项目.json 不见了");
    const p = await inflate(pt);
    const gt = await readText(exRel("04_评分/评分.json"));
    if (gt) Object.assign(p, await inflate(gt));
    const bt = await readText("题库/题库.json");
    if (bt) { const b = await inflate(bt); if (Array.isArray(b)) p.bank = b; }
    D.desk = p.desk && typeof p.desk === "object" ? p.desk : { name: dir };
    delete p.desk;
    p.app = "AI阅卷系统";
    try { applyProject0(p); } catch (e) { say("applyProject 失败", String(e)); }
    await sleep(600);
    D.loading = false;
    LAST.proj = LAST.grade = LAST.bank = LAST.csv = "";
    paintBar();
    if (D.missing) { deskToast(`有 ${D.missing} 张图片在文件夹里找不到，相关页面会显示空白。`); D.missing = 0; }
    setSt("已打开");
  }

  /* ---------- 弹窗 ---------- */
  const DLG = document.createElement("dialog");
  DLG.className = "x-dlg dk-dlg"; DLG.id = "dkDlg";
  document.body.appendChild(DLG);
  let dlgLock = false;
  DLG.addEventListener("cancel", (e) => { if (dlgLock) e.preventDefault(); });
  function openDlg(html, lock) { dlgLock = !!lock; DLG.innerHTML = html; if (!DLG.open) DLG.showModal(); return DLG; }
  function closeDlg() { dlgLock = false; if (DLG.open) DLG.close(); }
  function deskToast(msg, act) {
    const t = document.createElement("div"); t.className = "x-toast dk-toast"; t.setAttribute("role", "status");
    t.innerHTML = `<span>${h(msg)}</span>${act ? ` <button class="x-btn" type="button">${h(act[0])}</button>` : ""}`;
    if (act) t.querySelector("button").onclick = () => { act[1](); t.remove(); };
    document.body.appendChild(t); setTimeout(() => t.remove(), act ? 8000 : 4500);
  }

  /* ---------- 顶栏 ---------- */
  function buildBar() {
    const bar = $d(".x-bar") || document.body;
    const w = document.createElement("span"); w.className = "dk"; w.id = "dkBar";
    w.innerHTML = `<button class="x-btn x-btn--p" id="dkExam" type="button" title="切换 / 新建考试">考试：<span id="dkName">…</span> ▾</button>
      <span class="dk-st" id="dkSt" role="status" aria-live="polite"></span>
      <button class="x-btn" type="button" data-dk="zipout" title="把整场考试（含答卷原图、评分、日志、题库）打成一个 .zip">导出考试包</button>
      <button class="x-btn" type="button" data-dk="zipin">导入考试包</button>
      <button class="x-btn" type="button" data-dk="open" title="在资源管理器里打开这场考试的文件夹">打开文件夹</button>
      <details class="x-fmt dk-more"><summary class="x-btn">更多 ▾</summary><div class="x-fmt__m">
        <button class="x-btn" type="button" data-dk="guide">上手引导</button>
        <button class="x-btn" type="button" data-dk="zoom">字号大小</button>
        <button class="x-btn" type="button" data-dk="crops">生成切题图（03_切题）</button>
        <button class="x-btn" type="button" data-dk="backups">从备份恢复</button>
        <button class="x-btn" type="button" data-dk="root">数据目录</button>
        <button class="x-btn" type="button" data-dk="share">共享模式（局域网）· 下一版</button>
        <button class="x-btn" type="button" data-dk="feishu">飞书同步 · 下一版</button>
        <button class="x-btn" type="button" data-dk="upd">检查更新</button>
        <button class="x-btn" type="button" data-dk="about">关于桌面版</button>
      </div></details>`;
    bar.appendChild(w);
    w.addEventListener("click", (e) => {
      const b = e.target.closest("[data-dk]"); if (b) { const d = b.closest("details"); if (d) d.open = false; act(b.dataset.dk); }
      if (e.target.closest("#dkExam")) examDlg();
    });
  }
  function examTitle() { return (S.exam && String(S.exam.name || "").trim()) || D.desk.name || D.exam || "考试"; }
  function paintBar() { const n = $d("#dkName"); if (n) n.textContent = examTitle() + (D.desk.demo ? "（示范）" : ""); document.title = `${examTitle()} · AI阅卷系统`; }

  async function act(k) {
    if (k === "zipout") return zipOut();
    if (k === "zipin") return zipIn();
    if (k === "open") return inv("open_path", { rel: D.exam }).catch((e) => alert(String(e)));
    if (k === "guide") return guideStart();
    if (k === "zoom") return zoomDlg();
    if (k === "crops") { const n = await exportCrops(true); return deskToast(n ? `已生成 ${n} 张切题图，在「03_切题」文件夹。` : "还没有可切的作答（先载入答卷、设好模板）。", n ? ["打开", () => inv("open_path", { rel: exRel("03_切题") })] : null); }
    if (k === "backups") return backupDlg();
    if (k === "root") return rootDlg(false);
    if (k === "share") return nextDlg("共享模式（局域网）", "下一版提供：在一台电脑上开阅卷，同一 Wi-Fi 下的同事电脑和手机用浏览器打开这台电脑给出的地址，就能一起复核、改分，手机拍答卷直接传到这台电脑的数据目录。数据始终只在这台电脑上。");
    if (k === "feishu") return nextDlg("飞书同步", "下一版提供：把题库、试卷、学生名单、成绩、讲解同步到飞书多维表格（沿用妙搭版的 8 张表和云文档），本校老师在飞书里也能看；答卷原图默认不上传。现在可以先用「导出考试包」在电脑之间传整场考试。");
    if (k === "upd") return updCheck(true);
    if (k === "about") return openDlg(`<h3>关于桌面版</h3><p>AI阅卷系统 · 桌面预览版 v${h(D.info.version)}（预览试用）。启动时会检查新版本，也可以在「更多 → 检查更新」里手动查。</p>
      <p class="x-sub">数据目录：<code>${h(D.root)}</code><br>当前考试文件夹：<code>${h(D.exam)}</code></p>
      <p class="x-sub">.doc 旧版 Word 转换：${D.info.soffice ? "已找到 LibreOffice" : "没找到 LibreOffice，会试 Word / WPS；都没有时请另存为 .docx"}。</p>
      <div class="x-row"><button class="x-btn x-btn--p" type="button" data-x>关闭</button></div>`).querySelector("[data-x]").onclick = closeDlg;
  }
  function nextDlg(title, text) {
    openDlg(`<h3>${h(title)}<span class="dk-tag">下一版</span></h3><p>${h(text)}</p><div class="x-row"><button class="x-btn x-btn--p" type="button" data-x>知道了</button></div>`).querySelector("[data-x]").onclick = closeDlg;
  }

  /* ---------- 考试列表 / 新建 / 切换 ---------- */
  async function switchTo(dir) {
    if (dir === D.exam) { closeDlg(); return; }
    await saveNow();
    D.cfg.current = dir; await inv("cfg_save", { cfg: D.cfg });
    location.reload();
  }
  async function createExam(name, demo) {
    const dir = await inv("exam_create", { name: String(name || "").trim() || "新考试", created: nowText(), demo: !!demo });
    return dir;
  }
  async function examDlg() {
    let list = [];
    try { list = await inv("exam_list"); } catch (e) { alert(String(e)); }
    const rows = list.map((x) => `<tr${x.dir === D.exam ? ' class="is-cur"' : ""}><td><strong>${h(x.exam || x.name)}</strong>${x.demo ? ' <span class="dk-tag">示范</span>' : ""}${x.dir === D.exam ? ' <span class="dk-tag dk-tag--on">当前</span>' : ""}<br><span class="x-sub">${h(x.dir)}</span></td>
      <td class="x-sub">${x.mtime ? h(nowText(new Date(x.mtime * 1000))) : ""}</td><td class="x-sub n">${x.sheets || 0}</td>
      <td>${x.dir === D.exam ? "" : `<button class="x-btn" type="button" data-open="${h(x.dir)}">打开</button>`}</td></tr>`).join("");
    const dlg = openDlg(`<h3>考试</h3>
      <p class="x-sub">每场考试一个文件夹，改动自动保存。数据目录：<code>${h(D.root)}</code></p>
      <div class="dk-tbl"><table class="x-table"><thead><tr><th>考试</th><th>最近保存</th><th>答卷图</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="4">还没有考试</td></tr>'}</tbody></table></div>
      <div class="x-row dk-new"><input class="x-in" id="dkNewName" placeholder="新考试名称，例如：2026 秋 高一数学 期中" maxlength="60" /><button class="x-btn x-btn--p" type="button" data-new>新建考试</button></div>
      <p class="x-sub">新考试是空的：题库所有考试共用；按 考试 → 模板设置 → 上传答卷 → 识别 → AI评分 → 复核 → 成绩 往下走。</p>
      <div class="x-row"><button class="x-btn" type="button" data-zin>导入考试包…</button><button class="x-btn" type="button" data-root>数据目录…</button><button class="x-btn" type="button" data-x>关闭</button></div>`);
    dlg.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => switchTo(b.dataset.open)));
    dlg.querySelector("[data-x]").onclick = closeDlg;
    dlg.querySelector("[data-zin]").onclick = zipIn;
    dlg.querySelector("[data-root]").onclick = () => rootDlg(false);
    dlg.querySelector("[data-new]").onclick = async () => {
      const nm = $d("#dkNewName", dlg).value.trim();
      if (!nm) { $d("#dkNewName", dlg).focus(); return; }
      try { const dir = await createExam(nm, false); await switchTo(dir); } catch (e) { alert("新建失败：" + e); }
    };
  }

  /* ---------- 数据目录 ---------- */
  async function rootDlg(first) {
    const def = await inv("default_data_dir");
    const dlg = openDlg(`<h3>${first ? "欢迎使用 AI 阅卷系统（桌面预览版）" : "数据目录"}</h3>
      ${first ? "<p>先选一个「数据目录」。每场考试在里面占一个文件夹：试卷、答卷原图、切题图、评分与改分日志、成绩分析分开存；题库单独放在「题库」文件夹。整个目录可以直接拷走或备份。</p>" : `<p>现在用的是：<code>${h(D.root)}</code></p><p class="x-sub">换一个目录后，旧目录里的考试不会被移动，可以随时换回来。</p>`}
      <p>推荐位置：<code>${h(def)}</code></p>
      <div class="x-row"><button class="x-btn x-btn--p" type="button" data-def>${first ? "用推荐位置" : "换到推荐位置"}</button><button class="x-btn" type="button" data-pick>选择其它文件夹…</button>${first ? "" : '<button class="x-btn" type="button" data-x>取消</button>'}</div>
      ${first ? '<p class="x-sub">选好后会自动放一场「示范考试」（合成的高一数学期中卷，6 份模拟答卷，已模拟评分），可以先看看完整流程。</p>' : ""}`, first);
    const done = async (dir) => {
      if (!dir) return;
      try {
        await saveNow();
        D.cfg.dataDir = dir; delete D.cfg.current; await inv("cfg_save", { cfg: D.cfg });
        closeDlg(); location.reload();
      } catch (e) { alert("这个文件夹用不了：" + e); }
    };
    dlg.querySelector("[data-def]").onclick = () => done(def);
    dlg.querySelector("[data-pick]").onclick = async () => done(await inv("pick_folder"));
    const x = dlg.querySelector("[data-x]"); if (x) x.onclick = closeDlg;
  }

  /* ---------- 字号 ---------- */
  function zoomDlg() {
    const cur = +D.cfg.zoom || 1.1;
    const opts = [[1, "标准 100%"], [1.1, "偏大 110%（默认）"], [1.25, "大 125%"], [1.4, "特大 140%"]];
    const dlg = openDlg(`<h3>字号大小</h3><p class="x-sub">整个窗口一起放大缩小。也可以按 Ctrl 加 + / − 临时调。</p>
      <div class="x-row">${opts.map(([z, l]) => `<button class="x-btn${Math.abs(z - cur) < 0.01 ? " x-btn--p" : ""}" type="button" data-z="${z}">${l}</button>`).join("")}</div>
      <div class="x-row"><button class="x-btn" type="button" data-x>完成</button></div>`);
    dlg.querySelectorAll("[data-z]").forEach((b) => (b.onclick = async () => { D.cfg.zoom = +b.dataset.z; await inv("set_zoom", { z: D.cfg.zoom }); await inv("cfg_save", { cfg: D.cfg }); zoomDlg(); }));
    dlg.querySelector("[data-x]").onclick = closeDlg;
  }

  /* ---------- 备份 ---------- */
  async function backupDlg() {
    await saveNow();
    const list = await inv("backup_list", { exam: D.exam }).catch(() => []);
    const lab = (id) => { const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)_(.*)$/.exec(id); return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]} · ${m[7]}` : id; };
    const dlg = openDlg(`<h3>从备份恢复</h3><p class="x-sub">AI 评分、公布成绩、导入、清空 / 批量确认这类大操作前会自动留一份（这场考试保留最近 ${KEEP} 份），也可以现在手动留一份。恢复只影响这场考试；改分日志只追加，会记一行「从备份恢复」。</p>
      <div class="dk-tbl"><table class="x-table"><tbody>${list.map((id) => `<tr><td>${h(lab(id))}</td><td><button class="x-btn" type="button" data-r="${h(id)}">恢复到这里</button></td></tr>`).join("") || '<tr><td>还没有备份</td></tr>'}</tbody></table></div>
      <div class="x-row"><button class="x-btn" type="button" data-now>现在留一份</button><button class="x-btn" type="button" data-x>关闭</button></div>`);
    dlg.querySelector("[data-x]").onclick = closeDlg;
    dlg.querySelector("[data-now]").onclick = async () => { await snap("手动", true); backupDlg(); };
    dlg.querySelectorAll("[data-r]").forEach((b) => (b.onclick = async () => {
      if (!confirm(`恢复到「${lab(b.dataset.r)}」？现在的状态会先另存一份备份。`)) return;
      await snap("恢复前", true);
      try { await inv("backup_restore", { exam: D.exam, id: b.dataset.r, full: false, note: nowText() }); location.reload(); } catch (e) { alert("恢复失败：" + e); }
    }));
  }

  /* ---------- 考试包 zip ---------- */
  async function zipOut(dest) {
    await saveNow();
    const name = `${safeName(examTitle())}_考试包_${stamp().slice(0, 8)}.zip`;
    const to = dest || (await inv("pick_save", { name }));
    if (!to) return 0;
    setSt("正在打包…");
    try { const n = await inv("zip_export", { exam: D.exam, dest: to }); setSt("已导出考试包"); if (!dest) deskToast(`已导出：${to}（${(n / 1048576).toFixed(1)} MB）`); return n; }
    catch (e) { setSt("导出失败", true); alert("导出失败：" + e); return 0; }
  }
  async function zipIn(src) {
    const from = typeof src === "string" ? src : await inv("pick_open");
    if (!from) return "";
    try {
      const dir = await inv("zip_import", { src: from });
      if (typeof src === "string") return dir;
      if (confirm(`已导入为新考试「${dir}」。现在打开它吗？`)) await switchTo(dir); else examDlg();
      return dir;
    } catch (e) { alert("导入失败：" + e); return ""; }
  }

  /* ---------- 03_切题 ---------- */
  async function exportCrops(manual) {
    if (!S.data || typeof ansCrop !== "function") return 0;
    let n = 0;
    const sids = Object.keys(S.data.students || {});
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i], st = S.data.students[sid] || {}, no = String(st.examNo || "").trim();
      const who = safeName([no || sid, (typeof nameOf === "function" && nameOf(sid)) || ""].filter(Boolean).join("_"));
      for (const q of SUBJ.slice()) {
        let src = ""; try { src = ansCrop(sid, q); } catch (e) {}
        if (!src || !src.startsWith("data:")) continue;
        await inv("fs_write_b64", { rel: exRel(`03_切题/${who}/第${safeName(q)}题.jpg`), b64: src.slice(src.indexOf(",") + 1), overwrite: true });
        n++;
      }
      setSt(`切题图 ${i + 1}/${sids.length}…`);
      await sleep(0);
    }
    setSt(n ? `已生成 ${n} 张切题图` : "");
    return n;
  }

  /* ---------- 首次：示范考试 ---------- */
  async function setupDemo() {
    setSt("正在准备示范考试…");
    D.loading = true;
    const t0 = Date.now();
    try { await loadSynthetic(); } finally { D.loading = false; }
    delete D.desk.pendingDemo; D.desk.demo = true; D.desk.name = D.desk.name || "示范考试";
    await saveNow();
    paintBar();
    D.t = { demo: Date.now() - t0 };
    // 文件夹里的原图和切题图在后台补（不挡住老师）
    return { bg: demoFiles().catch((e) => say("示范文件", String(e))) };
  }
  // 示范考试用合成数据：高一数学期中模拟卷、虚构学生、6 份模拟答卷，主观题分数是「模拟评分」（不是真实 AI 结果）
  async function loadSynthetic() {
    const p = await (await fetch("demo/示范考试.json")).json();
    applyProject0(p);
    // 等答卷图片解码完（切题、识别都要用）
    for (let i = 0; i < 50; i++) {
      const ss = S.data ? Object.keys(S.data.students) : [];
      if (ss.length && ss.every((sid) => { const im = imgEl(sid, "A"); return im && im.naturalWidth > 0; })) break;
      await sleep(200);
    }
    render();
  }
  async function demoFiles() {
    const t0 = Date.now();
    await exportCrops(false);
    setSt("示范考试已就绪");
    D.t.files = Date.now() - t0;
    say("示范考试文件", D.t);
  }

  /* ---------- 上手引导（在示范考试里试玩，结束后恢复原样） ---------- */
  const STEPS = [
    { t: "欢迎", x: "这是一场示范考试：合成的高一数学期中卷，学生是虚构的，6 份模拟答卷已识别、主观题已「模拟评分」（不是真实 AI 结果）。引导里可以随便点、随便改，结束时会自动恢复原样。", sel: "#dkBar" },
    { tab: "ocr", t: "识别", x: "涂卡和准考证号用像素识别（不靠 AI）。点任意一个学生，看看识别出的选项和红框。", sel: "#view" },
    { tab: "review", t: "复核：试着改一个分", x: "AI 拿不准的题排在前面。点一道题，在分数框里改个分（比如加 1 分）再保存，改动会记进改分日志。", sel: "#view" },
    { tab: "grades", t: "成绩", x: "刚才改的分已经算进总分。确认、公布、导出都在这里；导出的文件自动存进这场考试的「05_成绩分析」文件夹。", sel: "#view" },
    { tab: "ana", t: "分析与讲评", x: "难度、区分度、错题本、讲评课一键生成。", sel: "#view" },
    { tab: "home", t: "开始自己的考试", x: "点顶上绿色的「考试：…」按钮新建一场考试，按 考试 → 模板设置 → 上传答卷 → 识别 → AI评分 → 复核 走。AI 评分前先点「AI 接口设置」填 Key（默认推荐硅基流动）；Key 加密存在本机，不进考试文件。", sel: "#dkExam" },
    { t: "自动保存和备份", x: "改动约 1 秒后自动存盘；AI 评分、公布成绩、导入这类大操作前自动留一份备份（更多 → 从备份恢复）。点「完成」后，刚才试玩的改动会被清掉。", sel: "#dkSt" },
  ];
  let G = null;
  async function guideStart() {
    if (!D.desk.demo) {
      const list = await inv("exam_list").catch(() => []);
      const demo = list.find((x) => x.demo);
      if (!confirm(demo ? "上手引导在示范考试里进行，现在切换过去吗？（当前考试已自动保存）" : "示范考试不在了，重新放一份示范考试来做引导吗？")) return;
      D.cfg.guidePending = true;
      if (demo) return switchTo(demo.dir);
      const dir = await createExam("示范考试", true); return switchTo(dir);
    }
    await saveNow();
    const id = await snap("引导前", true);
    G = { i: 0, snap: id, saves0: D.saves };
    D.cfg.guidePending = false; inv("cfg_save", { cfg: D.cfg });
    guidePaint();
  }
  function guidePaint() {
    let el = $d("#dkGuide");
    if (!G) { if (el) el.remove(); document.querySelectorAll(".dk-hl").forEach((x) => x.classList.remove("dk-hl")); return; }
    const s = STEPS[G.i];
    if (s.tab && S.tab !== s.tab) { try { go(s.tab); } catch (e) {} }
    document.querySelectorAll(".dk-hl").forEach((x) => x.classList.remove("dk-hl"));
    const tgt = s.sel && $d(s.sel); if (tgt) tgt.classList.add("dk-hl");
    if (!el) { el = document.createElement("div"); el.id = "dkGuide"; el.className = "dk-guide"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "上手引导"); document.body.appendChild(el); }
    const last = G.i === STEPS.length - 1;
    el.innerHTML = `<div class="dk-guide__n">上手引导 ${G.i + 1}/${STEPS.length}</div><h3>${h(s.t)}</h3><p>${h(s.x)}</p>
      <div class="x-row"><button class="x-btn" type="button" data-g="skip">跳过引导</button><span style="flex:1"></span>${G.i ? '<button class="x-btn" type="button" data-g="prev">上一步</button>' : ""}<button class="x-btn x-btn--p" type="button" data-g="${last ? "done" : "next"}">${last ? "完成，清掉试玩改动" : "下一步"}</button></div>`;
    el.querySelectorAll("[data-g]").forEach((b) => (b.onclick = () => {
      const g = b.dataset.g;
      if (g === "next") { G.i++; guidePaint(); } else if (g === "prev") { G.i--; guidePaint(); } else guideEnd();
    }));
  }
  async function guideEnd() {
    const g = G; G = null; guidePaint();
    D.cfg.guideDone = true; await inv("cfg_save", { cfg: D.cfg });
    await saveNow();
    if (g && g.snap && D.saves !== g.saves0) {
      try { await inv("backup_restore", { exam: D.exam, id: g.snap, full: true, note: "" }); D.loading = true; location.reload(); return; }
      catch (e) { say("引导恢复失败", String(e)); }
    } else if (g && g.snap) {
      // 没改动：把这份快照删掉（full 恢复会删快照，内容相同不影响）
      inv("backup_restore", { exam: D.exam, id: g.snap, full: true, note: "" }).catch(() => {});
    }
    deskToast("引导结束。点顶上绿色的「考试：…」按钮可以新建自己的考试。");
  }
  function guideOffer() {
    const dlg = openDlg(`<h3>示范考试已经放好</h3><p>要不要花 2 分钟走一遍上手引导？引导里可以随便点、随便改分，结束后会自动恢复原样。用过的老师可以直接跳过。</p>
      <div class="x-row"><button class="x-btn x-btn--p" type="button" data-go>开始引导</button><button class="x-btn" type="button" data-skip>跳过，直接用</button></div>`);
    dlg.querySelector("[data-go]").onclick = () => { closeDlg(); guideStart(); };
    dlg.querySelector("[data-skip]").onclick = async () => { closeDlg(); D.cfg.guideDone = true; await inv("cfg_save", { cfg: D.cfg }); };
  }

  /* ---------- 拦截：AI 请求、.doc 转换走 Rust ---------- */
  const ofetch = window.fetch.bind(window);
  const hdrs = (H) => { const o = []; if (!H) return o; if (H instanceof Headers) H.forEach((v, k) => o.push([k, v])); else if (Array.isArray(H)) H.forEach(([k, v]) => o.push([String(k), String(v)])); else Object.entries(H).forEach(([k, v]) => o.push([k, String(v)])); return o; };
  window.fetch = async function (input, init) {
    init = init || {};
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input && input.url) || "";
    if (/\/api\/convert\/doc-to-docx/.test(url)) return docConvert(init.body);
    let abs = ""; try { abs = new URL(url, location.href).href; } catch (e) {}
    // Tauri 在 Windows 上自己也用 fetch 走 http://ipc.localhost 传命令，这些必须放行，不然会自己转自己卡死
    let host = ""; try { host = new URL(abs).hostname; } catch (e) {}
    if (/^https?:\/\//i.test(abs) && !abs.startsWith(location.origin + "/") && !/(^|\.)(ipc|asset|tauri)\.localhost$/i.test(host)) {
      const sig = init.signal;
      if (sig && sig.aborted) throw new DOMException("已取消", "AbortError");
      let body = init.body;
      if (body != null && typeof body !== "string") { try { body = body instanceof Blob ? await body.text() : new TextDecoder().decode(body); } catch (e) { body = String(body); } }
      const p = inv("ai_fetch", { url: abs, method: init.method || "GET", headers: hdrs(init.headers), body: body ?? null });
      const r = await (sig ? Promise.race([p, new Promise((_, rej) => sig.addEventListener("abort", () => rej(new DOMException("已取消", "AbortError")), { once: true }))]) : p).catch((e) => { if (e && e.name === "AbortError") throw e; throw new Error(String((e && e.message) || e)); });
      return new Response(b642u8(r.b64), { status: r.status, headers: { "content-type": r.ctype || "application/json" } });
    }
    return ofetch(input, init);
  };
  async function docConvert(body) {
    try {
      const f = body && body.get ? body.get("file") : null; if (!f) return new Response("", { status: 400 });
      const r = await inv("doc_convert", { b64: ab2b64(await f.arrayBuffer()) });
      try { await inv("fs_write_b64", { rel: exRel(`01_试卷/原件/${safeName(f.name.replace(/\.doc$/i, ""))}_转换.docx`), b64: r.b64, overwrite: true }); } catch (e) {}
      toast(`.doc 已用 ${r.via} 转成 .docx`);
      return new Response(b642u8(r.b64), { status: 200 });
    } catch (e) { say(".doc 转换", String(e)); return new Response("", { status: 501 }); }
  }

  /* ---------- 拦截：下载 → 存进考试文件夹 ---------- */
  const folderFor = (name) => /成绩|分析|错题|讲评|证据|有痕|报告|讲解|统计|名单|\.csv$/i.test(name) ? "05_成绩分析" : /项目.*\.json$/i.test(name) ? "备份/手动导出" : "01_试卷/导出";
  async function saveDownload(href, name) {
    const nm = String(name || "导出文件").replace(/[\\/:*?"<>|]/g, "_");
    try {
      const buf = await (await ofetch(href)).arrayBuffer();
      const rel = `${folderFor(nm)}/${nm}`;
      await inv("fs_write_b64", { rel: exRel(rel), b64: ab2b64(buf), overwrite: true });
      deskToast(`已存到考试文件夹：${rel}`, ["打开所在文件夹", () => inv("open_path", { rel: exRel(rel) })]);
      say("导出", rel, buf.byteLength);
    } catch (e) { alert("导出没存上：" + ((e && e.message) || e)); }
  }
  const oclick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute("download") && /^(blob:|data:)/.test(this.href)) { saveDownload(this.href, this.getAttribute("download")); return; }
    return oclick.call(this);
  };
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest && e.target.closest("a[download]");
    if (a && /^(blob:|data:)/.test(a.href)) { e.preventDefault(); saveDownload(a.href, a.getAttribute("download")); }
  }, true);

  /* ---------- 上传的原件留一份 ---------- */
  document.addEventListener("change", (e) => {
    const t = e.target; if (!t || t.type !== "file" || !t.files || !t.files.length || !D.exam) return;
    const up = t.dataset.up || "", id = t.id || "";
    const dir = /^(pfile|wfile|xfile|file|afile|ximg)$/.test(up) ? "01_试卷/原件" : /^(uScan|uCam)$/.test(id) ? "02_答卷原图/原件" : "";
    if (!dir) return;
    [...t.files].forEach(async (f) => { try { if (f.size > 200 * 1048576) return; await inv("fs_write_b64", { rel: exRel(`${dir}/${safeName(f.name)}`), b64: ab2b64(await f.arrayBuffer()), overwrite: true }); } catch (err) { say("原件没存", f.name, String(err)); } });
  }, true);

  /* ---------- Key：页面里只留占位，真 Key 加密存本机 ---------- */
  try { sessionStorage.removeItem("aiyj-key"); } catch (e) {}
  AIREM = false;
  if (AIKEY && AIKEY !== PH) AIKEY = "";
  let keyT = 0;
  async function keySync() {
    if (!AIKEY || AIKEY === PH) return;
    const k = AIKEY;
    try { await inv("key_set", { key: k }); if (AIKEY === k) AIKEY = PH; } catch (e) { say("Key 没存上", String(e)); }
  }
  setInterval(keySync, 1500);
  if (typeof AIDLG !== "undefined" && AIDLG) {
    AIDLG.addEventListener("input", (e) => {
      if (!e.target || e.target.id !== "aicKey") return;
      clearTimeout(keyT);
      keyT = setTimeout(async () => { if (!e.target.value.trim() && !AIKEY) { await inv("key_set", { key: "" }).catch(() => {}); e.target.placeholder = "未填写"; } else keySync(); }, 600);
    });
    AIDLG.addEventListener("close", keySync);
  }

  /* ---------- 包一层原函数 ---------- */
  const applyProject0 = applyProject;
  applyProject = function (p) { if (!D.loading) snap("导入项目前", true); return applyProject0.apply(this, arguments); };
  const loadDemo0 = loadDemo;
  // 桌面版不带真实扫描件：首页「载入演示」改为把合成示范数据载入当前考试（替换前自动备份）
  loadDemo = async function () {
    if (D.loading) return;
    if (!confirm("把示范数据（合成的高一数学期中卷、6 份模拟答卷）载入到当前考试？当前考试的内容会被替换，替换前自动留一份备份。")) return;
    await saveNow(); await snap("载入示范前", true);
    await loadSynthetic(); await saveNow(); void loadDemo0;
  };
  if (typeof startAI === "function") { const s0 = startAI; startAI = async function () { await saveNow(); await snap("AI评分前", true); return s0.apply(this, arguments); }; }
  if (typeof publishGrades === "function") { const p0 = publishGrades; publishGrades = function () { snap("公布成绩前", true); return p0.apply(this, arguments); }; }
  document.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest("button"); if (!b || b.closest("#dkDlg,#dkBar,#dkGuide")) return;
    const t = b.textContent || "";
    if (/清空|删除|批量确认|重新识别|全部重评|覆盖|恢复默认/.test(t)) snap(t.replace(/\s+/g, "").slice(0, 12) + "前");
  }, true);
  window.__gradingCropArchive = () => exportCrops(false);
  if (typeof aiDlgRender === "function") {
    const r0 = aiDlgRender;
    aiDlgRender = function () {
      const r = r0.apply(this, arguments);
      try {
        const rem = $d("#aicRem"); if (rem && rem.closest("label")) rem.closest("label").style.display = "none";
        const fp = rem && rem.closest("label") && rem.closest("label").nextElementSibling; if (fp) fp.textContent = "桌面版：Key 用 Windows 账户加密保存在本机，不写进考试文件、导出包和日志；AI 请求由程序直接发出，不受网页跨域限制。清空输入框即删除。";
        const ki = $d("#aicKey"); if (ki && AIKEY === PH) { ki.value = ""; ki.placeholder = "已保存在本机（重新输入可替换）"; }
        const px = $d('[data-c="proxy"]'); if (px && px.closest("label")) px.closest("label").title = "桌面版一般不需要转发地址";
      } catch (e) {}
      return r;
    };
  }
  if (typeof postWord === "function" && typeof paperWord === "function") {
    postWord = async function (P) {
      if (!P || !P.items || !P.items.length) { toast("试卷为空：先在组卷里加入题目。"); return; }
      const X = window.docx; if (!X) { alert("Word 组件没加载"); return; }
      try {
        const paper = paperWord(P), { Document, Packer, Paragraph, TextRun, HeadingLevel } = X, ch = [];
        ch.push(new Paragraph({ text: paper.title, heading: HeadingLevel.HEADING_1 }));
        if (paper.meta) ch.push(new Paragraph({ children: [new TextRun({ text: paper.meta, size: 20, color: "595959" })], spacing: { after: 200 } }));
        (paper.sections || []).forEach((s) => {
          if (s.heading) ch.push(new Paragraph({ text: s.heading, heading: HeadingLevel.HEADING_2 }));
          (s.questions || []).forEach((q) => {
            ch.push(new Paragraph({ children: [new TextRun({ text: `${q.number}. ${q.stem}${typeof q.score === "number" ? `（${q.score} 分）` : ""}` })], spacing: { after: 80 } }));
            for (let i = 0; i < Math.min(Math.max(Math.trunc(q.blanks || 0), 0), 20); i++) ch.push(new Paragraph({ text: "" }));
          });
        });
        const blob = await Packer.toBlob(new Document({ sections: [{ children: ch }] }));
        await saveDownload(URL.createObjectURL(blob), `${String(paper.title || "试卷").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.docx`);
      } catch (e) { alert("导出 Word 失败：" + ((e && e.message) || e)); }
    };
  }
  /* ---------- 组卷：试卷模板（通用 / 安工大 A3） ---------- */
  const TPL_F = [["school", "学校", "安徽工业大学", 140], ["year", "学年", "2025—2026", 110], ["term", "学期", "第一学期", 90], ["course", "课程", "", 150], ["juan", "卷别", "A", 50], ["form", "考试形式", "闭卷", 70], ["hours", "时长", "120分钟", 80], ["cls", "适用专业班级", "", 180]];
  function tplOf(P) { const t = (P && P.tplCfg) || {}; const o = { kind: P && P.tpl === "ahut" ? "ahut" : "general" }; TPL_F.forEach(([k, , d]) => { o[k] = t[k] != null ? t[k] : k === "course" ? (P && (P.name || P.subject)) || "" : d; }); return o; }
  window.__deskTplOf = tplOf;
  function tplRow() {
    try {
      const dur = document.querySelector('[data-zf="dur"]'); if (!dur || typeof S === "undefined" || typeof PI === "undefined") return;
      const P = S.papers && S.papers[PI]; if (!P) return; const row = dur.closest(".x-row") || dur.parentElement.parentElement;
      let box = document.getElementById("zjTplRow"); if (box && box.previousElementSibling === row) return; if (box) box.remove();
      const T = tplOf(P), e = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      box = document.createElement("div"); box.id = "zjTplRow"; box.className = "x-row"; box.style.marginTop = "8px";
      box.innerHTML = `<label>模板 <select class="x-in" id="zjTpl" aria-label="试卷模板"><option value="general" ${T.kind === "general" ? "selected" : ""}>通用</option><option value="ahut" ${T.kind === "ahut" ? "selected" : ""}>安工大 A3</option></select></label>`
        + (T.kind === "ahut" ? TPL_F.map(([k, l, , w]) => `<label>${l} <input class="x-in" data-tplk="${k}" value="${e(T[k])}" style="width:${w}px" aria-label="${l}" /></label>`).join("") + `<button class="x-btn x-btn--p" id="zjTplExp" ${P.items && P.items.length ? "" : "disabled"}>一键导出（试卷+答案 · Word+PDF）</button>` : "");
      row.after(box);
      box.addEventListener("change", (ev) => {
        ev.stopPropagation(); const t = ev.target;
        if (t.id === "zjTpl") { P.tpl = t.value; if (t.value === "ahut") P.tplCfg = { ...tplOf({ ...P, tpl: "ahut" }) }; box.remove(); tplRow(); }
        else if (t.dataset.tplk) { P.tplCfg = P.tplCfg || {}; P.tplCfg[t.dataset.tplk] = t.value; }
        dirty();
      });
      box.addEventListener("click", (ev) => { if (ev.target.id === "zjTplExp") { ev.stopPropagation(); tplExport(P); } });
    } catch (e) { say && say("模板栏", String(e)); }
  }
  window.__deskTplRow = tplRow;
  /* 安工大 A3（v0.2.2 按 exam-paper-a3 的 make_paper.py / make_answer.py 对齐）：
     正文用 docx 组件生成；页眉、页脚在打包后用 JSZip 换成手写的 XML——外框是页眉里锚定到页面的矩形，装订线/密封线、学生信息栏、
     「试题纸（一）」（PAGE 域 \* CHINESENUM3）、答案的标题/副标题/﹉分割线都在页眉里，所以 Word 每页都有、分页怎么变都不跑位。
     几何（mm）：A3 297×420。试卷外框 (16,17) 266×376.4，页眉距 15.7，正文 上 93 下 28 左 17.9 右 16.9（照 LibreOffice 渲染 make_paper.py 原卷实测），页脚距 17.5；
     答案外框 (15.5,15) 266×376.2，页眉距 18，正文 上 83 下 31 左右 18.5，页脚距 17。 */
  const CN = (n) => "零一二三四五六七八九十"[n] || (n < 20 ? "十" + "零一二三四五六七八九"[n - 10] : String(n));
  const TW = (mm) => Math.round(mm * 56.7);
  const TPL_G = {
    paper: { frame: [16, 17, 266, 376.4], header: 15.7, top: 93, bottom: 28, left: 17.9, right: 16.9, footer: 17.5 },
    answer: { frame: [15.5, 15, 266, 376.2], header: 18, top: 83, bottom: 31, left: 18.5, right: 18.5, footer: 17 },
  };
  const XNS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="wps"';
  const xe = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  function xr(t, sz = 24, o = {}) {
    const f = o.font ? `<w:rFonts w:ascii="${o.font}" w:hAnsi="${o.font}" w:eastAsia="${o.font}" w:hint="eastAsia"/>` : "";
    return `<w:r><w:rPr>${f}${o.b ? "<w:b/><w:bCs/>" : ""}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>${o.u ? '<w:u w:val="single"/>' : ""}</w:rPr><w:t xml:space="preserve">${xe(t)}</w:t></w:r>`;
  }
  const xfld = (code, sz = 18, o = {}) => { const rp = `<w:rPr>${o.b ? "<w:b/>" : ""}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>${o.u ? '<w:u w:val="single"/>' : ""}</w:rPr>`;
    return `<w:r>${rp}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rp}<w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r>${rp}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${rp}<w:t>${o.ph || "1"}</w:t></w:r><w:r>${rp}<w:fldChar w:fldCharType="end"/></w:r>`; };
  const xp = (runs, line, jc = "center", o = {}) => `<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="${o.before || 0}" w:after="${o.after || 0}" w:line="${Math.round(line * 20)}" w:lineRule="exact"/>${o.ind ? `<w:ind w:firstLine="${o.ind}"/>` : ""}<w:jc w:val="${jc}"/></w:pPr>${runs}</w:p>`;
  function xframe([x, y, w, h]) {
    const E = 36000, cx = Math.round(w * E), cy = Math.round(h * E);
    return `<w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251659264" behindDoc="1" locked="1" layoutInCell="0" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(x * E)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(y * E)}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="9001" name="页面外框"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="6350"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
  }
  const SEAL = (mid) => [["…", 28], ["………………………", 24], ["…", 28], [`… ${mid[0]} `, 24], ["…", 28], [`……………………………… ${mid[1]} `, 24], ["…", 28], [`………………………………… ${mid[2]} `, 24], ["…", 28], ["………………………………", 24]];
  const sealRuns = (mid) => SEAL(mid).map(([t, sz]) => xr(t, sz)).join("");
  // 学生信息栏（照原卷：课程 24、班级 24、姓名 26、学号 24 个「_」）：空栏用「_」；填了课程名时课程名居中、两边补带下划线的全角空格，
  // 下划线不断开。注意：行尾的带下划线空格 Word / LibreOffice 都不画线，所以最后一栏必须是「_」。
  const uline = (txt, n) => { const t = String(txt || ""); if (!t) return xr("_".repeat(n), 24); const pad = Math.max(2, Math.round(n / 2) - t.length), l = Math.floor(pad / 2); return xr("\u3000".repeat(l) + t + "\u3000".repeat(pad - l), 24, { u: true }); };
  function tplHdrXml(T, answer) {
    const G = answer ? TPL_G.answer : TPL_G.paper, ZS = "华文中宋";
    let x = "";
    if (answer) {
      const course = /^《/.test(T.course) ? T.course : `《${T.course}》`;
      x += xp(xframe(G.frame) + sealRuns("装订线"), 15.6) + xp("", 15.6) + xp("", 15.6);
      x += xp(xr(T.year, 44, { font: ZS, u: true }) + xr("学年第", 44, { font: ZS }) + xr(T.term, 44, { font: ZS, u: true }) + xr("学期期末考试", 44, { font: ZS }) + xr(course, 44, { font: ZS, u: true }) + xr("试卷", 44, { font: ZS }) + xr(` ${T.juan}卷 `, 44, { font: ZS, u: true }), 46.8);
      x += xp(xr("标准答案和评分标准", 44, { font: ZS, b: true }), 46.8) + xp(xr("﹉".repeat(30), 44, { font: ZS, b: true }), 37);
    } else {
      const sch = T.school.split("").join("    ");
      x += xp(xframe(G.frame) + sealRuns("装订线"), 31.2) + xp("", 17.4) + xp("", 17.4);
      x += xp(xr("课程", 24) + uline(T.course, 24) + xr("班级", 24) + uline("", 24) + xr("姓名", 24) + uline("", 26) + xr("学号", 24) + uline("", 24), 15.6, "left", { ind: 480 });
      x += xp("", 13.4) + xp("", 13.4) + xp(sealRuns("密封线"), 31.2);
      // 页码用中文数字：节的页码格式 chineseCounting+ 页眉 PAGE 域带 \\* CHINESENUM3（Word / WPS 显示「一」；LibreOffice 两种都不认，显示阿拉伯数字，PDF 走 HTML 版式不受影响）；页脚用 \* Arabic 保持阿拉伯数字
      x += xp(xr(`${sch}    试    题    纸（`, 28, { b: true }) + xfld("PAGE \\* CHINESENUM3", 28, { b: true, ph: "一" }) + xr("）", 28, { b: true }), 46.8, "center", { before: 20 });
    }
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${XNS}>${x}</w:hdr>`;
  }
  function tplFtrXml(T, answer) {
    const x = xr(T.juan + (answer ? "卷" : ""), 18, { u: true }) + xr(answer ? "答案  第" : "  第", 18) + xfld("PAGE \\* Arabic") + xr("页/共", 18) + xfld("NUMPAGES") + xr("页", 18);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${XNS}>${xp(x, 13)}</w:ftr>`;
  }
  /* 打包后换页眉页脚：docx 组件生成的 header/footer 里放了占位文字 @@TPLHDR@@ / @@TPLFTR@@ */
  async function tplPack(doc, T, answer) {
    const blob = await window.docx.Packer.toBlob(doc);
    if (!window.JSZip) throw new Error("ZIP 组件没加载");
    const z = await window.JSZip.loadAsync(blob);
    for (const f of Object.keys(z.files).filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n))) {
      const s = await z.file(f).async("string");
      if (s.includes("@@TPLHDR@@")) z.file(f, tplHdrXml(T, answer));
      else if (s.includes("@@TPLFTR@@")) z.file(f, tplFtrXml(T, answer));
    }
    if (!answer) { const d = await z.file("word/document.xml").async("string"); z.file("word/document.xml", /<w:pgNumType\b/.test(d) ? d.replace(/<w:pgNumType\b/, '<w:pgNumType w:fmt="chineseCounting"') : d.replace(/(<w:pgMar\b[^>]*\/>)/, '$1<w:pgNumType w:fmt="chineseCounting"/>')); }
    return z.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  }
  function tplModel(P) {
    const T = tplOf(P), secs = pSecs(P);
    return { T, secs: secs.map((s) => ({ title: s.title, sum: s.sum, n: s.items.length, items: s.items.map(({ it, q, no }) => ({ no, q, score: +it.score || +q.score || 0, subs: subOf(q) })) })) };
  }
  // 题图：data URL → {data, w, h}（宽按 wmm 毫米，高按原图比例）
  async function tplImg(m) {
    try {
      const src = m && (m.src || m); if (!src || !/^data:image\/(png|jpe?g|gif|bmp)/i.test(src)) return null;
      const im = new Image(); im.src = src; await im.decode();
      const wmm = Math.min(+m.wmm > 0 ? +m.wmm : 60, 240), px = (mm) => Math.round((mm / 25.4) * 96);
      const b = atob(src.split(",")[1]), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
      return { data: u, w: px(wmm), h: Math.round((px(wmm) * im.naturalHeight) / Math.max(1, im.naturalWidth)) };
    } catch (e) { say && say("题图没放进 Word", String(e)); return null; }
  }
  const isObj = (t) => t === "单选" || t === "多选" || t === "判断";
  const tfConv = (a) => ({ 对: "√", 错: "×", T: "√", F: "×", true: "√", false: "×" })[String(a ?? "").trim()] ?? String(a ?? "");
  function tplDocx(P, answer) {
    const X = window.docx, { Document, Paragraph, TextRun, Header, Footer, Table, TableRow, TableCell, WidthType, AlignmentType, UnderlineType, VerticalAlign, ImageRun } = X;
    const M = tplModel(P), T = M.T, F = "宋体", G = answer ? TPL_G.answer : TPL_G.paper, TXW = TW(297 - G.left - G.right);
    const r = (t, o = {}) => new TextRun({ text: String(t), font: F, size: 24, ...o });
    const p = (ch, o = {}) => new Paragraph({ children: Array.isArray(ch) ? ch : [r(ch)], ...o });
    const L = (pt) => ({ line: Math.round(pt * 20), lineRule: "exact", before: 0, after: 0 });
    const blank = () => p([], { spacing: L(15.6) });
    const cell = (t, w, o = {}) => new TableCell({ width: { size: w, type: WidthType.DXA }, verticalAlign: VerticalAlign.CENTER, children: [p([r(t, { size: 21, ...o })], { alignment: AlignmentType.CENTER })] });
    const table = (rows, widths, o = {}) => new Table({ alignment: o.align || AlignmentType.CENTER, width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA }, columnWidths: widths,
      rows: rows.map((rw) => new TableRow({ height: { value: o.h || 495, rule: "atLeast" }, children: rw.map((t, i) => cell(t, widths[i], { bold: !i && !o.plain, size: o.size || 21 })) })) });
    const grid = (nos, ans) => { const k = nos.length, each = Math.round(Math.min(771, (14200 - 900) / Math.max(1, k))); return table([["题号", ...nos.map(String)], ["答案", ...(ans || nos.map(() => ""))]], [900, ...nos.map(() => each)]); };
    const u = (t) => r(t, { size: 44, font: "华文中宋", underline: { type: UnderlineType.SINGLE } }), n = (t) => r(t, { size: 44, font: "华文中宋" });
    const body = [];
    if (!answer) {
      const w = Math.floor(TXW / (M.secs.length + 2));
      body.push(table([["题号", ...M.secs.map((_, i) => CN(i + 1)), "总 分"], ["得分", ...M.secs.map(() => ""), ""]], Array(M.secs.length + 2).fill(w), { plain: true }), p([], { spacing: L(4) }));
      body.push(p([u(T.year), n("学年第"), u(T.term), n("学期期末考试"), u(T.course), n("试卷"), u(T.juan + "卷")], { alignment: AlignmentType.CENTER, spacing: L(31.2) }));
      const info = [T.form && `考试形式：${T.form}`, T.hours && `考试时长：${T.hours}`, T.cls && `适用专业班级：${T.cls}`].filter(Boolean).join("    ");
      if (info) body.push(p([r(info, { size: 21 })], { alignment: AlignmentType.CENTER, spacing: L(20) }));
    }
    const hdr = new Header({ children: [p("@@TPLHDR@@")] }), ftr = new Footer({ children: [p("@@TPLFTR@@")] });
    const wrap = () => new Document({ styles: { default: { document: { run: { font: F, size: 24 } } } }, sections: [{
      properties: { page: { size: { width: TW(297), height: TW(420) }, margin: { top: TW(G.top), bottom: TW(G.bottom), left: TW(G.left), right: TW(G.right), header: TW(G.header), footer: TW(G.footer) } } },
      headers: { default: hdr }, footers: { default: ftr }, children: body }] });
    return { X, M, T, r, p, L, blank, table, grid, body, wrap, ImageRun, AlignmentType };
  }
  async function tplPaperDoc(P) {
    const C = tplDocx(P, false), { M, r, p, L, blank, table, grid, body, ImageRun, AlignmentType } = C;
    for (const s of M.secs) {
      body.push(blank(), table([["得分", ""]], [840, 840], { align: AlignmentType.LEFT, size: 28 }));
      body.push(p([r(`${s.title}（共 ${s.n} 题，共 ${fmt(s.sum)} 分）`, { bold: true })], { spacing: L(15.6) }));
      if (s.items.every(({ q }) => isObj(q.type))) body.push(grid(s.items.map((x) => x.no)), blank());
      for (const { no, q, score, subs } of s.items) {
        body.push(p(`${no}、${plainStem(q.stem)}${score ? `（${fmt(score)}分）` : ""}`, { spacing: L(31.2) }));
        if (hasOpts(q.type) && (q.opts || []).length) body.push(p((q.opts || []).map((o, i) => `${LT(i)}、${plainStem(o)}`).join("    "), { spacing: L(31.2) }));
        for (const m of Array.isArray(q.imgs) ? q.imgs : []) { const g = await tplImg(m); if (g) body.push(p([new ImageRun({ data: g.data, transformation: { width: g.w, height: g.h } })], { indent: { left: 480 }, spacing: { before: 60, after: 60 } })); }
        subs.forEach((z, zi) => body.push(p(`${subLabel(z, zi)} ${plainStem(z.stem)}${+z.score ? `（${fmt(+z.score)}分）` : ""}`, { indent: { left: 480 }, spacing: L(31.2) })));
        if (!(isObj(q.type) || q.type === "填空")) body.push(p([], { spacing: { before: 0, after: TW(Math.min(200, +q.spaceMm > 0 ? +q.spaceMm : 60)), line: 240 } }));
      }
    }
    return tplPack(C.wrap(), C.T, false);
  }
  async function tplAnswerDoc(P) {
    const C = tplDocx(P, true), { M, r, p, L, grid, body, ImageRun } = C;
    for (const s of M.secs) {
      body.push(p([r(`${s.title}（共 ${s.n} 题，共 ${fmt(s.sum)} 分）`, { bold: true })], { spacing: L(31.2) }));
      if (s.items.every(({ q }) => isObj(q.type))) { for (let i = 0; i < s.items.length; i += 18) { const g = s.items.slice(i, i + 18); body.push(grid(g.map((x) => x.no), g.map((x) => tfConv(plainStem(x.q.ans || "")))), p([], { spacing: L(15.6) })); } continue; }
      for (const { no, q, score, subs } of s.items) {
        body.push(p(`${no}、${plainStem(q.ans || "")}（${fmt(score)}分）`, { spacing: L(31.2) }));
        for (const m of Array.isArray(q.ansImgs) ? q.ansImgs : []) { const g = await tplImg(m); if (g) body.push(p([new ImageRun({ data: g.data, transformation: { width: g.w, height: g.h } })], { indent: { left: 480 }, spacing: { before: 60, after: 60 } })); }
        const rb = q.rubric || q.expl;
        if (rb) ("评分细则：\n" + plainStem(rb)).split(/\n/).forEach((ln) => body.push(p([r(ln, { size: 21 })], { indent: { left: 480 }, spacing: { line: 312, lineRule: "exact", after: 80 } })));
        subs.forEach((z, zi) => body.push(p([r(`${subLabel(z, zi)} ${plainStem(z.ans || "")}（${fmt(+z.score || 0)}分）${z.rubric ? "  评分细则：" + plainStem(z.rubric) : ""}`, { size: 21 })], { indent: { left: 480 }, spacing: { line: 312, lineRule: "exact" } })));
      }
    }
    return tplPack(C.wrap(), C.T, true);
  }
  /* 安工大 A3：PDF（v0.2.2）——按 make_paper.py 的 HTML 版式在页面里排好（分页由浏览器量高度决定，大题标题和第一题不拆开），
     每页用 html2canvas 按 200 dpi 出图放进 jsPDF（A3 297×420）。外框、页眉、页脚位置与 Word 版相同（mm）。 */
  const TPL_CSS = `.tp{width:297mm;height:420mm;position:relative;text-spacing-trim:space-all;font-kerning:none;background:#fff;color:#000;font-family:"SimSun","宋体","Noto Serif CJK SC","Noto Serif SC",serif;font-size:12pt;box-sizing:border-box;overflow:hidden}
.tp *{box-sizing:border-box}.tp .fr{position:absolute;border:1px solid #000}.tp .hd,.tp .bd{position:absolute;overflow:hidden}
.tp .l{white-space:nowrap;overflow:hidden;text-align:center}.tp .who{white-space:nowrap;padding-left:2em;height:15.6pt;line-height:15.6pt}
.tp .pt{height:46.8pt;line-height:46.8pt;margin-top:1pt;text-align:center;font-size:14pt;font-weight:bold;white-space:pre}
.tp .et{line-height:31.2pt;text-align:center;font-size:22pt;font-family:"STZhongsong","华文中宋","Noto Serif CJK SC",serif;white-space:nowrap}.tp u{text-decoration:underline}
.tp table{font-family:inherit!important;font-weight:normal!important;font-variant-numeric:normal!important;border-collapse:collapse!important;width:auto!important;max-width:none!important;margin:0!important;table-layout:auto!important;background:none!important}.tp table.c{margin:0 auto!important}.tp table.w{width:100%!important}
.tp td{border:1px solid #000!important;height:24.75pt!important;text-align:center!important;vertical-align:middle!important;font-size:10.5pt!important;padding:0!important;background:none!important;line-height:24.75pt!important;color:#000!important}
.tp .ss td{width:42pt!important;font-size:14pt!important}.tp div{font-size:inherit}.tp .h{line-height:15.6pt;font-weight:bold}.tp .q{line-height:31.2pt;white-space:pre-wrap}
.tp .q1{line-height:15.6pt;font-size:10.5pt;padding-left:2em;margin-bottom:4pt;white-space:pre-wrap}.tp .im{padding:3pt 0 3pt 24pt}.tp .im img{display:block}
.tp .ft{position:absolute;left:0;right:0;text-align:center;font-size:9pt}`;
  function tplPageShell(T, answer, idx) {
    const G = answer ? TPL_G.answer : TPL_G.paper, [fx, fy, fw, fh] = G.frame, e = (s) => xe(s);
    const sl = (mid) => SEAL(mid).map(([t, sz]) => `<span style="font-size:${sz / 2}pt">${e(t)}</span>`).join("");
    let hd;
    if (answer) {
      const course = /^《/.test(T.course) ? T.course : `《${T.course}》`, zs = "font-family:'STZhongsong','华文中宋','Noto Serif CJK SC',serif;font-size:22pt;";
      hd = `<div class="l" style="height:15.6pt;line-height:15.6pt">${sl("装订线")}</div><div style="height:31.2pt"></div>
        <div class="l" style="${zs}height:46.8pt;line-height:46.8pt"><u>${e(T.year)}</u>学年第<u>${e(T.term)}</u>学期期末考试<u>${e(course)}</u>试卷<u> ${e(T.juan)}卷 </u></div>
        <div class="l" style="${zs}font-weight:bold;height:46.8pt;line-height:46.8pt">标准答案和评分标准</div><div class="l" style="${zs}font-weight:bold;height:37pt;line-height:37pt">${"﹉".repeat(30)}</div>`;
    } else {
      const ul = (t, n) => t ? `<u>${"\u3000".repeat(Math.max(1, Math.floor((Math.round(n / 2) - t.length) / 2)))}${e(t)}${"\u3000".repeat(Math.max(1, Math.ceil((Math.round(n / 2) - t.length) / 2)))}</u>` : "_".repeat(n);
      hd = `<div class="l" style="height:31.2pt;line-height:31.2pt">${sl("装订线")}</div><div style="height:34.8pt"></div>
        <div class="who">课程${ul(T.course, 24)}班级${ul("", 24)}姓名${ul("", 26)}学号${ul("", 24)}</div><div style="height:26.8pt"></div>
        <div class="l" style="height:31.2pt;line-height:31.2pt">${sl("密封线")}</div>
        <div class="pt">${e(T.school.split("").join("    "))}    试    题    纸（${CN(idx + 1)}）</div>`;
    }
    return `<div class="tp"><div class="fr" style="left:${fx}mm;top:${fy}mm;width:${fw}mm;height:${fh}mm"></div>
      <div class="hd" style="left:${G.left}mm;right:${G.right}mm;top:${G.header}mm;height:${G.top - G.header}mm">${hd}</div>
      <div class="bd" style="left:${G.left}mm;right:${G.right}mm;top:${G.top}mm;height:${420 - G.top - G.bottom}mm"></div>
      <div class="ft" style="bottom:${G.footer - 3}mm"><u>${e(T.juan)}${answer ? "卷" : ""}</u>${answer ? "答案  第" : "  第"}<span data-pn></span>页/共<span data-pt></span>页</div></div>`;
  }
  // 版块（同一块不拆页）：[html, ...]；返回 HTML 字符串数组
  async function tplBlocks(P, answer) {
    const M = tplModel(P), T = M.T, e = (s) => xe(s), out = [];
    const gridH = (nos, ans) => `<table class="c"><tr><td style="width:45pt"><b>题号</b></td>${nos.map((n) => `<td style="width:38.5pt">${n}</td>`).join("")}</tr><tr><td><b>答案</b></td>${nos.map((_, i) => `<td>${ans ? e(ans[i]) : ""}</td>`).join("")}</tr></table>`;
    const img = (m) => { const src = m && (m.src || m); return src && /^data:image\//.test(src) ? `<div class="im"><img src="${src}" style="width:${Math.min(+m.wmm > 0 ? +m.wmm : 60, 240)}mm"></div>` : ""; };
    let first = "";
    if (!answer) {
      const n = M.secs.length;
      first = `<table class="w"><tr><td>题号</td>${M.secs.map((_, i) => `<td>${CN(i + 1)}</td>`).join("")}<td>总 分</td></tr><tr><td>得分</td>${"<td></td>".repeat(n + 1)}</tr></table><div style="height:4pt"></div>
        <div class="et"><u>${e(T.year)}</u>学年第<u>${e(T.term)}</u>学期期末考试<u>${e(T.course)}</u>试卷<u>${e(T.juan)}卷</u></div>`;
      const info = [T.form && `考试形式：${T.form}`, T.hours && `考试时长：${T.hours}`, T.cls && `适用专业班级：${T.cls}`].filter(Boolean).join("    ");
      if (info) first += `<div style="text-align:center;font-size:10.5pt;line-height:20pt">${e(info)}</div>`;
    }
    for (const s of M.secs) {
      const obj = s.items.every(({ q }) => isObj(q.type));
      let head = first + (answer ? "" : `<div style="height:15.6pt"></div><table class="ss"><tr><td>得分</td><td></td></tr></table>`) + `<div class="h" style="${answer ? "line-height:31.2pt" : ""}">${e(s.title)}（共 ${s.n} 题，共 ${fmt(s.sum)} 分）</div>`;
      first = "";
      if (obj) {
        const nos = s.items.map((x) => x.no);
        if (answer) { for (let i = 0; i < nos.length; i += 18) head += gridH(nos.slice(i, i + 18), s.items.slice(i, i + 18).map((x) => tfConv(plainStem(x.q.ans || "")))) + `<div style="height:15.6pt"></div>`; out.push(head); continue; }
        head += gridH(nos) + `<div style="height:15.6pt"></div>`;
      }
      s.items.forEach(({ no, q, score, subs }, k) => {
        let h = k === 0 ? head : "";
        if (answer) {
          h += `<div class="q">${no}、${e(plainStem(q.ans || ""))}（${fmt(score)}分）</div>` + (Array.isArray(q.ansImgs) ? q.ansImgs.map(img).join("") : "");
          const rb = q.rubric || q.expl; if (rb) h += ("评分细则：\n" + plainStem(rb)).split(/\n/).map((ln) => `<div class="q1">${e(ln)}</div>`).join("");
          h += subs.map((z, zi) => `<div class="q1">${e(`${subLabel(z, zi)} ${plainStem(z.ans || "")}（${fmt(+z.score || 0)}分）${z.rubric ? "  评分细则：" + plainStem(z.rubric) : ""}`)}</div>`).join("");
        } else {
          h += `<div class="q">${no}、${e(plainStem(q.stem))}${score ? `（${fmt(score)}分）` : ""}</div>`;
          if (hasOpts(q.type) && (q.opts || []).length) h += `<div class="q">${e((q.opts || []).map((o, i) => `${LT(i)}、${plainStem(o)}`).join("    "))}</div>`;
          h += (Array.isArray(q.imgs) ? q.imgs.map(img).join("") : "");
          h += subs.map((z, zi) => `<div class="q" style="padding-left:2em">${e(`${subLabel(z, zi)} ${plainStem(z.stem)}${+z.score ? `（${fmt(+z.score)}分）` : ""}`)}</div>`).join("");
          if (!(isObj(q.type) || q.type === "填空")) h += `<div class="sp" style="height:${Math.min(200, +q.spaceMm > 0 ? +q.spaceMm : 60)}mm"></div>`;
        }
        out.push(h);
      });
    }
    if (first) out.push(first);
    return out;
  }
  // 排版：返回挂在隐藏容器里的 .tp 页面数组（调用方负责移除容器）
  async function tplLayout(P, answer) {
    const T = tplOf(P), host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-20000px;top:0;z-index:-1"; host.innerHTML = `<style>${TPL_CSS}</style>`; document.body.appendChild(host);
    const pages = [], add = () => { host.insertAdjacentHTML("beforeend", tplPageShell(T, answer, pages.length)); const pg = host.lastElementChild; pages.push(pg); return pg.querySelector(".bd"); };
    let bd = add();
    for (const html of await tplBlocks(P, answer)) {
      const w = document.createElement("div"); w.innerHTML = html; bd.appendChild(w);
      await Promise.all([...w.querySelectorAll("img")].map((i) => i.decode().catch(() => {})));
      // 题后留白（答题空白）与 Word 段后间距一样：到页底可以被截短，不单独为它换页
      const fit = () => bd.scrollHeight <= bd.clientHeight + 1, sp = w.lastElementChild && w.lastElementChild.classList.contains("sp") ? w.lastElementChild : null;
      if (!fit() && sp) { const h0 = sp.offsetHeight; sp.style.height = "0px"; if (fit()) sp.style.height = Math.max(0, Math.min(h0, bd.clientHeight - (w.offsetTop + w.offsetHeight))) + "px"; else sp.style.height = h0 + "px"; }
      if (!fit() && bd.children.length > 1) { w.remove(); bd = add(); bd.appendChild(w); }
    }
    pages.forEach((pg, i) => { pg.querySelector("[data-pn]").textContent = i + 1; pg.querySelector("[data-pt]").textContent = pages.length; });
    return { host, pages };
  }
  async function tplPdfBlob(P, answer) {
    const J = window.jspdf && window.jspdf.jsPDF; if (!J || !window.html2canvas) throw new Error("PDF 组件没加载");
    const { host, pages } = await tplLayout(P, answer);
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const doc = new J({ unit: "mm", format: [297, 420], orientation: "portrait", compress: true }), sc = 200 / 96;
      for (let i = 0; i < pages.length; i++) {
        const c = await window.html2canvas(pages[i], { scale: sc, backgroundColor: "#fff", logging: false });
        if (i) doc.addPage([297, 420], "portrait");
        doc.addImage(c.toDataURL("image/jpeg", 0.92), "JPEG", 0, 0, 297, 420, undefined, "FAST");
      }
      return doc.output("blob");
    } finally { host.remove(); }
  }
  window.__deskTplPdf = async function (P, base) {
    for (const [ans, nm] of [[false, "试卷"], [true, "标准答案"]]) await saveDownload(URL.createObjectURL(await tplPdfBlob(P, ans)), `${base}_${nm}.pdf`);
  };
  window.__deskTplLayout = tplLayout;
  window.__deskTplPaperDoc = tplPaperDoc;
  window.__deskTplAnswerDoc = tplAnswerDoc;
  window.__deskTplXml = { tplHdrXml, tplFtrXml };
  const tplExport = async function (P) {
    if (!P || !P.items || !P.items.length) return toast("试卷为空：先在组卷里加入题目。");
    if (!window.docx) return alert("Word 组件没加载");
    const T = tplOf(P), base = `${T.course || P.name || "试卷"}_${T.juan}卷`.replace(/[\\/:*?"<>|]/g, "_");
    try {
      for (const [mk, nm] of [[tplPaperDoc, "试卷"], [tplAnswerDoc, "标准答案"]]) await saveDownload(URL.createObjectURL(await mk(P)), `${base}_${nm}.docx`);
      if (typeof window.__deskTplPdf === "function") await window.__deskTplPdf(P, base);
    } catch (e) { alert("一键导出失败：" + ((e && e.message) || e)); }
  };
  if (typeof render === "function") { const r1 = render; render = function () { const r = r1.apply(this, arguments); tplRow(); return r; }; }
  // 改动 → 自动保存
  if (typeof render === "function") { const r0 = render; render = function () { const r = r0.apply(this, arguments); dirty(); paintBar(); return r; }; }
  document.addEventListener("input", dirty, true);
  document.addEventListener("change", dirty, true);
  setInterval(() => { if (!dirtyT) dirty(); }, 10000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveNow(); });
  window.__deskBeforeExit = async () => { try { await Promise.race([saveNow(), sleep(4500)]); } catch (e) {} inv("desk_exit"); };

  /* ---------- 自检（自动化测试用：环境变量 AIYJ_SELFTEST） ---------- */
  const T = (window.__deskT = {
    state: () => ({ ready: D.ready, exam: D.exam, root: D.root, desk: D.desk, saves: D.saves, err: D.lastErr, students: S.data ? Object.keys(S.data.students).length : 0, roster: S.roster.length, examName: S.exam && S.exam.name, tab: S.tab, guide: !!G, key: AIKEY === PH ? "PH" : AIKEY ? "RAW" : "" }),
    save: () => saveNow(), createExam, switchTo, zipOut, zipIn, exportCrops, snap, guideStart, guideEnd,
    list: (rel) => inv("fs_list", { rel }), read: (rel) => readText(rel), exams: () => inv("exam_list"),
    backups: () => inv("backup_list", { exam: D.exam }), log: () => D.log.slice(),
  });
  async function selftest(phase) {
    const R = { phase, at: nowText(), ok: [], fail: [], info: {} };
    const ok = (c, name, extra) => { (c ? R.ok : R.fail).push(name + (extra != null ? " " + (typeof extra === "string" ? extra : JSON.stringify(extra)) : "")); };
    try {
      const st = T.state(); R.info.state = st;
      if (phase === "1") {
        ok(st.desk && st.desk.demo, "首次自动放示范考试", st.exam);
        ok(st.students === 6, "示范考试 6 份模拟答卷", st.students);
        const p = await readText(exRel("00_项目.json")) || "";
        ok(p.length > 1000 && !/data:image\//.test(p), "00_项目.json 已写、图片不在 JSON 里", p.length);
        const g = await readText(exRel("04_评分/评分.json")) || "";
        ok(g.length > 10000, "04_评分/评分.json 已写", g.length);
        ok(!(p + g).includes(PH), "项目文件里没有 Key 占位/Key");
        const b = await readText("题库/题库.json") || "";
        ok(b.length > 100 && b.trim().startsWith("["), "题库/题库.json 已写", b.length);
        const raw = await T.list(D.exam + "/02_答卷原图"); ok(raw.length >= 12, "02_答卷原图 有示范答卷图", raw.length);
        const cr = await T.list(D.exam + "/03_切题"); ok(cr.length >= 6, "03_切题 每个学生一个文件夹", cr.length);
        const csv = await readText(exRel("05_成绩分析/成绩汇总.csv")) || ""; ok(csv.split("\n").length >= 7, "05_成绩分析/成绩汇总.csv", csv.split("\n").length);
        const s1 = await snap("自检", true); ok(!!s1, "快照", s1);
        ok((await T.backups()).length >= 1, "备份/ 有快照");
        // AI 直连：不带真 Key 调硅基流动模型列表，期望 401（说明请求从程序直接发出，没被跨域拦）
        const probe = (auth) => fetch("https://api.siliconflow.cn/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: auth }, body: JSON.stringify({ model: "Qwen/Qwen2.5-7B-Instruct", messages: [{ role: "user", content: "hi" }], max_tokens: 1 }) });
        try { const r = await probe("Bearer sk-selftest-invalid"); ok(r.status === 401, "AI 直连硅基流动（假 Key 应 401）", r.status); } catch (e) { ok(false, "AI 直连", String(e)); }
        // Key 存本机，页面只拿占位
        await inv("key_set", { key: "sk-selftest-0000" }); ok(await inv("key_has"), "Key 已加密保存");
        try { const r = await probe("Bearer " + PH); ok(r.status === 401, "占位 Key 由程序换成本机存的 Key 发出（假 Key 应 401）", r.status); } catch (e) { ok(false, "占位 Key 请求", String(e)); }
        // .doc 转换
        try { const fd = new FormData(); fd.append("file", new File([new Uint8Array([208, 207, 17, 224, 161, 177, 26, 225])], "坏文件.doc")); const r = await fetch("/api/convert/doc-to-docx", { method: "POST", body: fd }); ok(r.status === 501 || r.status === 200, ".doc 转换接口（坏文件应 501）", r.status); } catch (e) { ok(false, ".doc", String(e)); }
        // 下载拦截
        const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["学生,分数\n张三,90"], { type: "text/csv" })); a.download = "自检_成绩导出.csv"; a.click();
        await sleep(1500);
        ok(!!(await readText(exRel("05_成绩分析/自检_成绩导出.csv"))), "导出文件存进 05_成绩分析");
        // zip 往返
        const zpath = D.root.replace(/[\\/]+$/, "") + (D.info.os === "windows" ? "\\" : "/") + "_selftest_示范考试.zip";
        const zn = await zipOut(zpath); ok(zn > 3 * 1048576, "导出考试包 zip", zn);
        const nd = await zipIn(zpath); ok(!!nd, "导入考试包 → 新考试", nd);
        ok(!!(await readText(nd + "/00_项目.json")), "导入的考试有 00_项目.json");
        // 新建考试 → 切过去（页面重载后 phase 1b 继续）
        const dir = await createExam("冒烟测试考试", false); ok(!!dir, "新建考试", dir);
        await writeText("_selftest/p1.json", JSON.stringify(R, null, 1));
        D.cfg.selftestNext = "1b"; D.cfg.smokeDir = dir; await inv("cfg_save", { cfg: D.cfg });
        await switchTo(dir); return;
      }
      if (phase === "1b") {
        ok(D.exam === D.cfg.smokeDir, "切到新考试", D.exam);
        ok(!S.data && S.bank.length > 0, "新考试是空的，题库共用", S.bank.length);
        S.exam = newExam(); S.exam.name = "冒烟测试考试"; S.exam.subject = "数学";
        S.roster.push({ name: "冒烟学生", no: "990001", cls: "测试1班" });
        render(); await sleep(2500); await saveNow();
        const p = await readText(exRel("00_项目.json")) || ""; ok(p.includes("冒烟学生"), "改动 1 秒后自动存盘");
        delete D.cfg.selftestNext; await inv("cfg_save", { cfg: D.cfg });
        await writeText("_selftest/p1b.json", JSON.stringify(R, null, 1));
        await window.__deskBeforeExit(); return;
      }
      if (phase === "doc") {
        const b = await inv("fs_read_b64", { rel: "_selftest/sample.doc" });
        ok(!!b, "样例 .doc 在", b ? b.length : 0);
        if (b) { try { const r = await inv("doc_convert", { b64: b }); const u = b642u8(r.b64.slice(0, 8)); ok(u[0] === 0x50 && u[1] === 0x4b, ".doc 转成 .docx", r.via); } catch (e) { ok(false, ".doc 转换", String(e)); } }
        await writeText("_selftest/pdoc.json", JSON.stringify(R, null, 1));
        await window.__deskBeforeExit(); return;
      }
      if (phase === "2") {
        ok(D.exam === D.cfg.smokeDir, "重启后回到上次的考试", D.exam);
        ok(S.roster.some((r) => r.name === "冒烟学生"), "重启后读回名单");
        ok(S.exam && S.exam.name === "冒烟测试考试", "重启后读回考试名", S.exam && S.exam.name);
        ok(T.state().key === "PH", "重启后 Key 仍在本机（页面只有占位）");
        const ex = await T.exams(); ok(ex.length >= 3, "考试列表", ex.map((x) => x.dir));
        await writeText("_selftest/p2.json", JSON.stringify(R, null, 1));
        if (D.info.selftest === "2x") await window.__deskBeforeExit();
        return;
      }
      // 自动更新：upd = 只读版本清单（CI 发版后马上读，应等于当前版本）；updi = 旧版读到新版 → 下载、核对 SHA-256 → 静默安装（CI 端到端）
      if (phase === "upd" || phase === "updi") {
        let r = null;
        try { r = await inv("update_check"); ok(!!r.latest, "读到版本清单", { cur: r.current, latest: r.latest, src: r.source, portable: r.portable }); } catch (e) { ok(false, "读版本清单", String(e)); }
        if (r) ok(r.assetOk, "清单里的下载地址和 SHA-256 格式正确");
        if (r && phase === "upd") ok(r.latest === r.current && !r.newer, "清单版本 = 当前版本（不提示更新）", r.latest + " / " + r.current);
        if (r && phase === "updi") {
          ok(r.newer, "旧版发现新版本", r.current + " → " + r.latest);
          if (r.newer) {
            try { const path = await inv("update_download"); const pg = await inv("update_progress"); ok(pg.phase === "done" && pg.got > 1048576, "下载完成并通过 SHA-256 校验", { path, bytes: pg.got }); R.info.path = path;
              await writeText(`_selftest/p${phase}.json`, JSON.stringify(R, null, 1));
              await inv("update_run", { path, silent: true }); await window.__deskBeforeExit(); return;
            } catch (e) { ok(false, "下载 / 校验", String(e)); }
          }
        }
        await writeText(`_selftest/p${phase}.json`, JSON.stringify(R, null, 1));
        await window.__deskBeforeExit(); return;
      }
    } catch (e) { R.fail.push("异常 " + String((e && e.stack) || e)); }
    await writeText(`_selftest/p${phase}.json`, JSON.stringify(R, null, 1)).catch(() => {});
  }

  /* ---------- 自动更新（v0.2.0 起）：照乐乐桌宠的做法读 GitHub 上的版本清单自己比版本号；下载、SHA-256 校验、打开安装包都在程序（Rust）里做 ---------- */
  const UPD = { info: null, busy: false };
  const mdLite = (t) => { let o = "", inL = false; String(t || "").split(/\r?\n/).forEach((l) => { const m = /^\s*[-*]\s+(.*)$/.exec(l); if (m) { if (!inL) { o += "<ul>"; inL = true; } o += `<li>${h(m[1])}</li>`; } else { if (inL) { o += "</ul>"; inL = false; } if (l.trim()) o += `<p>${h(l.replace(/^#+\s*/, ""))}</p>`; } }); return o + (inL ? "</ul>" : ""); };
  async function updCheck(manual) {
    let r;
    try { r = await inv("update_check"); } catch (e) {
      say("检查更新失败", String(e));
      if (manual) openDlg(`<h3>检查更新</h3><p>这次没连上更新服务器：${h(String(e))}。</p><p class="x-sub">更新清单放在 GitHub（xmm1118/ai-grading-desktop）。网络不通时可以稍后再试，或到 Releases 页面手动下载新版。</p><div class="x-row"><button class="x-btn x-btn--p" type="button" data-x>知道了</button><button class="x-btn" type="button" data-rel>手动下载（打开 Releases 页）</button></div>`);
      if (manual) { const d = DLG; d.querySelector("[data-x]").onclick = closeDlg; d.querySelector("[data-rel]").onclick = () => updRelease(""); }
      return null;
    }
    UPD.info = r; say("检查更新", { cur: r.current, latest: r.latest, newer: r.newer, portable: r.portable, src: r.source });
    if (!r.newer) {
      if (manual) openDlg(`<h3>检查更新</h3><p>已经是最新版本 v${h(r.current)}${r.latest && r.latest !== r.current ? `（服务器上是 v${h(r.latest)}）` : ""}。</p><div class="x-row"><button class="x-btn x-btn--p" type="button" data-x>好的</button></div>`).querySelector("[data-x]").onclick = closeDlg;
      return r;
    }
    if (!manual && D.cfg.updSkip === r.latest) return r;
    if (!manual && (DLG.open || G)) { deskToast(`有新版本 v${r.latest}`, ["查看", () => updDlg()]); return r; }
    updDlg(); return r;
  }
  // 「手动下载」：程序用默认浏览器打开 Releases 页（地址由 Rust 按版本号拼）
  function updRelease(ver) { inv("update_open_release", { ver: ver || null }).catch((e) => alert("打不开网页：" + e + "\n请手动访问 https://github.com/xmm1118/ai-grading-desktop/releases")); }
  function updDlg() {
    const r = UPD.info; if (!r) return;
    const mb = r.size ? `，约 ${(r.size / 1048576).toFixed(1)} MB` : "";
    const d = openDlg(`<h3>发现新版本 v${h(r.latest)}</h3><p class="x-sub">当前 v${h(r.current)}${r.portable ? "（免安装版）" : ""}${mb}</p>
      <div class="dk-notes">${mdLite(r.notes || "（没有更新说明）")}</div>
      <p class="x-sub">${r.portable ? "免安装版：新版 exe 会下载到当前 exe 所在的文件夹（放不进去时放到临时文件夹），下完打开文件夹；关掉本程序后改用新文件，数据目录和考试都不变。" : "下载完先核对文件（SHA-256），再打开安装程序；本程序会先把改动存盘再退出。装好后从开始菜单或桌面打开，数据目录和考试都不变。"}</p>
      <div id="dkUpd" class="dk-upd" role="status" aria-live="polite"></div>
      <div class="x-row"><button class="x-btn x-btn--p" type="button" data-u="go">${r.portable ? "下载新版" : "下载并安装"}</button><button class="x-btn" type="button" data-u="later">以后再说</button><button class="x-btn" type="button" data-u="skip">跳过这个版本</button><a href="#" class="x-sub" data-u="rel" style="align-self:center;margin-left:8px">手动下载</a></div>
      <p class="x-sub" style="margin-top:6px">下载依次尝试 GitHub、jsDelivr、ghfast.top 镜像（每个来源连不上或卡住会自动换下一个）；不管从哪儿下，都要通过 SHA-256 校验才会打开。都不行时点「手动下载」到 Releases 页下载。</p>`, true);
    d.onclick = async (e) => {
      const b = e.target.closest("[data-u]"); if (!b) return;
      if (b.dataset.u === "rel") { e.preventDefault(); updRelease(r.latest); return; }
      if (b.dataset.u === "later") { if (!UPD.busy) closeDlg(); return; }
      if (b.dataset.u === "skip") { if (UPD.busy) return; D.cfg.updSkip = r.latest; await inv("cfg_save", { cfg: D.cfg }).catch(() => {}); closeDlg(); deskToast(`已跳过 v${r.latest}，可以在「更多 → 检查更新」里再装。`); return; }
      if (b.dataset.u === "go" && !UPD.busy) updGo(d, r);
    };
  }
  async function updGo(d, r, silent) {
    UPD.busy = true; const bar = d ? d.querySelector("#dkUpd") : null; d && d.querySelectorAll("button[data-u]").forEach((x) => (x.disabled = x.dataset.u !== "later"));
    const paint = (p) => { if (!bar) return; const pct = p.total ? Math.floor((p.got * 100) / p.total) : 0;
      bar.innerHTML = p.phase === "verifying" ? "下载完成，正在核对文件…" : p.phase === "error" ? `<span class="x-low">${h(p.err)}</span> <a href="#" data-u="rel">手动下载</a>` : `<progress max="100" value="${pct}"></progress> ${p.total ? pct + "%" : ""} ${(p.got / 1048576).toFixed(1)} MB${p.src ? `（来源：${h(p.src)}）` : ""}`; };
    const tm = setInterval(async () => { try { paint(await inv("update_progress")); } catch (e) {} }, 300);
    try {
      const path = await inv("update_download"); clearInterval(tm); say("更新已下载", path);
      if (r.portable) { await inv("update_run", { path, silent: false }); if (bar) bar.innerHTML = `新版已下载：<code>${h(path)}</code><br>关掉本程序后，打开这个新文件即可（旧的 exe 可以删掉）。`; UPD.busy = false; return path; }
      if (bar) bar.textContent = "正在打开安装程序，本程序先存盘再退出…";
      await inv("update_run", { path, silent: !!silent });
      await sleep(600); await window.__deskBeforeExit(); return path;
    } catch (e) {
      clearInterval(tm); UPD.busy = false; say("更新失败", String(e));
      if (bar) bar.innerHTML = `<span class="x-low">更新没完成：${h(String(e))}</span> <a href="#" data-u="rel">手动下载</a>`;
      d && d.querySelectorAll("button[data-u]").forEach((x) => (x.disabled = false)); return null;
    }
  }
  T.updCheck = updCheck; T.updGo = updGo;

  /* ---------- 启动 ---------- */
  async function boot() {
    buildBar();
    try { D.info = await inv("app_info"); } catch (e) {}
    D.cfg = await inv("cfg_load");
    if (D.cfg.zoom) inv("set_zoom", { z: +D.cfg.zoom }).catch(() => {});
    if (await inv("key_has").catch(() => false)) AIKEY = PH;
    if (!D.cfg.dataDir) { setSt("请先选数据目录"); return rootDlg(true); }
    D.root = D.cfg.dataDir;
    let list = await inv("exam_list").catch(() => []);
    let dir = D.cfg.current && list.some((x) => x.dir === D.cfg.current) ? D.cfg.current : "";
    if (!dir && list.length) dir = list[0].dir;
    if (!dir) { dir = await createExam("示范考试", true); }
    D.cfg.current = dir; await inv("cfg_save", { cfg: D.cfg });
    await loadExam(dir);
    D.ready = true;
    let bg = null;
    if (D.desk.pendingDemo) bg = (await setupDemo()).bg;
    const stp = D.cfg.selftestNext || (D.info.selftest ? D.info.selftest.replace(/x$/, "") : "");
    if (stp) { if (bg) await bg; return selftest(stp); }
    setTimeout(() => updCheck(false).catch(() => {}), 4000);
    if (D.cfg.guidePending && D.desk.demo) return guideStart();
    if (!D.cfg.guideDone && D.desk.demo) return guideOffer();
  }
  boot().catch((e) => { say("启动失败", String((e && e.stack) || e)); setSt("启动失败：" + ((e && e.message) || e), true); alert("桌面版启动出错：" + ((e && e.message) || e)); });
})();
