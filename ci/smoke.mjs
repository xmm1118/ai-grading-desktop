// 真 Windows 冒烟测试（GitHub Actions windows-latest）
// 1) 自检 phase 1/1b：首次打开（数据目录用带中文和空格的路径）→ 示范考试 → 文件落盘 → AI 直连 → Key → .doc → 导出/导入 zip → 新建考试 → 改动自动存盘 → 退出
// 2) 自检 phase 2：重启后读回
// 3) 普通启动 + WebView2 调试端口：截图、点上手引导、切页、看 AI 设置；最后发 WM_CLOSE 看关窗是否先存盘再退出
// 4) 可选 phase doc：装了 LibreOffice 后转一份 .doc（DOC_SMOKE=1）
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const out = 'smoke';
fs.mkdirSync(out, { recursive: true });
const log = (...a) => { const s = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(s); fs.appendFileSync(`${out}/log.txt`, s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXE = path.resolve('src-tauri/target/release/ai-grading.exe');
const DATA = path.join(process.env.RUNNER_TEMP || process.env.TEMP || 'C:\\Temp', 'AI阅卷数据 测试');
const CFG = path.join(process.env.APPDATA || '', 'cn.teacherlele.aigrading');
const R = { ok: [], fail: [], info: {} };
const ok = (c, name, extra) => { (c ? R.ok : R.fail).push(name + (extra != null ? ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : '')); log(c ? 'PASS' : 'FAIL', name, extra ?? ''); };
const desk = (n) => { try { execSync(`powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${out}/desk_${n}.png')"`); } catch (e) { log('deskshot fail', String(e).slice(0, 200)); } };

function run(env, maxMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(EXE, [], { env: { ...process.env, AIYJ_DATA_DIR: DATA, ...env }, stdio: 'inherit' });
    let done = false;
    const to = setTimeout(() => { if (!done) { log('TIMEOUT, kill'); desk('timeout_' + (env.AIYJ_SELFTEST || 'x')); try { execSync(`taskkill /F /PID ${p.pid}`); } catch {} } }, maxMs);
    p.on('exit', (c) => { done = true; clearTimeout(to); resolve({ code: c, ms: Date.now() - t0 }); });
    if (env.__keep) resolve({ proc: p });
  });
}
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const merge = (tag, f) => { const j = readJ(f); if (!j) return ok(false, `[${tag}] 结果文件没有`, f); j.ok.forEach((x) => ok(true, `[${tag}] ${x}`)); j.fail.forEach((x) => ok(false, `[${tag}] ${x}`)); };

log('exe', EXE, fs.existsSync(EXE) ? fs.statSync(EXE).size : 'missing');
log('data dir', DATA);
if (!process.env.DOC_SMOKE) {
fs.rmSync(DATA, { recursive: true, force: true });

// ---- 1 ----
let r = await run({ AIYJ_SELFTEST: '1' }, 240000);
ok(r.code === 0, '自检 phase1/1b 正常退出', r);
merge('p1', path.join(DATA, '_selftest', 'p1.json'));
merge('p1b', path.join(DATA, '_selftest', 'p1b.json'));
// ---- 2 ----
r = await run({ AIYJ_SELFTEST: '2x' }, 120000);
ok(r.code === 0, '重启自检 phase2 正常退出', r);
merge('p2', path.join(DATA, '_selftest', 'p2.json'));
// 文件夹结构 / Key 不落明文
try {
  const exams = fs.readdirSync(DATA).filter((d) => fs.existsSync(path.join(DATA, d, '00_项目.json')));
  R.info.exams = exams;
  const demo = exams.find((d) => d.startsWith('示范考试') && !d.includes('_2'));
  for (const sub of ['01_试卷', '02_答卷原图', '03_切题', '04_评分', '05_成绩分析', '备份']) ok(fs.existsSync(path.join(DATA, demo, sub)), `示范考试/${sub}`);
  ok(fs.existsSync(path.join(DATA, '题库', '题库.json')), '题库/题库.json');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(DATA);
  R.info.nFiles = files.length;
  R.info.dataMB = +(files.reduce((a, f) => a + fs.statSync(f).size, 0) / 1048576).toFixed(1);
  const texty = files.filter((f) => /\.(json|jsonl|csv|txt)$/i.test(f));
  ok(!texty.some((f) => fs.readFileSync(f, 'utf8').includes('sk-selftest-0000')), '数据目录里没有 Key 明文');
  const kf = path.join(CFG, 'aikey.bin');
  const kb = fs.existsSync(kf) ? fs.readFileSync(kf, 'utf8') : '';
  ok(kb.startsWith('v1:') && !kb.includes('sk-selftest') && !Buffer.from(kb.slice(3), 'base64').toString('latin1').includes('sk-selftest'), 'Key 文件是 DPAPI 密文', kb.length);
  ok(fs.readdirSync(path.join(DATA, demo, '备份')).length >= 1, '示范考试/备份 有快照');
  const log0 = path.join(DATA, demo, '04_评分', '改分日志.jsonl');
  R.info.logLines = fs.existsSync(log0) ? fs.readFileSync(log0, 'utf8').split('\n').filter(Boolean).length : 0;
} catch (e) { ok(false, '检查文件夹', String(e)); }

// ---- 3：调试端口截图 ----
try {
  const { chromium } = await import('playwright-core');
  // 切回示范考试、并让引导提示重新出现
  const cfgf = path.join(CFG, 'config.json');
  const cfg = readJ(cfgf) || {};
  const demo = (R.info.exams || []).find((d) => d.startsWith('示范考试') && !d.includes('_2'));
  cfg.current = demo; delete cfg.guideDone; cfg.zoom = 1.1;
  fs.writeFileSync(cfgf, JSON.stringify(cfg));
  const h = await run({ AIYJ_CDP: '1', __keep: '1' }, 300000);
  const proc = h.proc;
  let browser;
  for (let i = 0; i < 40 && !browser; i++) { try { browser = await chromium.connectOverCDP('http://127.0.0.1:9222'); } catch { await sleep(1000); } }
  ok(!!browser, 'WebView2 调试端口连上');
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  let pg = null;
  for (let i = 0; i < 30 && !pg; i++) { pg = pages()[0] || null; if (!pg) await sleep(500); }
  const errs = [];
  pg.on('pageerror', (e) => errs.push(String(e)));
  pg.on('console', (m) => { if (m.type() === 'error') log('[console.error]', m.text().slice(0, 200)); });
  const t0 = Date.now();
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) { ready = await pg.evaluate(() => !!(window.__desk && window.__desk.ready)).catch(() => false); if (!ready) await sleep(500); }
  ok(ready, '启动到可用', `${Date.now() - t0}ms`);
  R.info.title = await pg.title().catch(() => '');
  R.info.state = await pg.evaluate(() => window.__deskT.state()).catch((e) => String(e));
  await sleep(1500);
  desk('1_启动');
  await pg.screenshot({ path: `${out}/01_启动_引导提示.png` });
  ok(await pg.evaluate(() => !!document.querySelector('#dkDlg[open]')), '首次显示上手引导提示');
  await pg.click('#dkDlg [data-go]').catch((e) => log('click go', String(e)));
  await sleep(800);
  await pg.screenshot({ path: `${out}/02_引导1.png` });
  for (let i = 0; i < 2; i++) { await pg.click('#dkGuide [data-g=next]').catch(() => {}); await sleep(900); }
  await pg.screenshot({ path: `${out}/03_引导_复核.png` });
  await pg.click('#dkGuide [data-g=skip]').catch(() => {});
  await sleep(3000);
  for (let i = 0; i < 40; i++) { if (await pg.evaluate(() => window.__desk && window.__desk.ready).catch(() => false)) break; await sleep(500); }
  for (const tab of ['ocr', 'review', 'grades', 'ana']) {
    await pg.evaluate((t) => go(t), tab).catch(() => {});
    await sleep(1500);
    await pg.screenshot({ path: `${out}/04_${tab}.png` });
  }
  await pg.evaluate(() => go('home')).catch(() => {});
  await pg.click('#dkExam').catch(() => {}); await sleep(1000);
  await pg.screenshot({ path: `${out}/05_考试列表.png` });
  await pg.keyboard.press('Escape'); await sleep(300);
  await pg.click('[data-aiset]').catch(() => {}); await sleep(800);
  await pg.screenshot({ path: `${out}/06_AI设置.png` });
  await pg.evaluate(() => AIDLG.close()).catch(() => {});
  const zoomed = await pg.evaluate(() => ({ dpr: devicePixelRatio, iw: innerWidth })).catch(() => null);
  R.info.zoom = zoomed;
  ok(!errs.length, '没有页面脚本报错', errs.slice(0, 5));
  // 先改一点东西，再发 WM_CLOSE：应该先存盘再退出
  await pg.evaluate(() => { S.roster.push({ name: '关窗前改动', no: '880001', cls: '' }); }).catch(() => {});
  await sleep(200);
  const tc = Date.now();
  try { execSync(`taskkill /PID ${proc.pid}`); } catch (e) { log('taskkill', String(e).slice(0, 120)); }
  let exited = false;
  proc.on('exit', () => { exited = true; });
  for (let i = 0; i < 40 && !exited; i++) await sleep(250);
  ok(exited, '点关闭（WM_CLOSE）后退出', `${Date.now() - tc}ms`);
  if (!exited) { try { execSync(`taskkill /F /PID ${proc.pid}`); } catch {} }
  const pj = fs.readFileSync(path.join(DATA, demo, '00_项目.json'), 'utf8');
  ok(pj.includes('关窗前改动'), '关窗前没存的改动已存盘');
} catch (e) { ok(false, '调试端口截图', String(e).slice(0, 300)); }

}

// ---- 4：.doc ----
if (process.env.DOC_SMOKE) {
  try {
    const src = path.join(DATA, '_selftest', 'sample.rtf');
    fs.writeFileSync(src, '{\\rtf1\\ansi\\ansicpg936{\\fonttbl{\\f0 SimSun;}}\\f0 1. \\u22478?\\u24066?\\u35268?\\u21010? test doc\\par 2. second question\\par}');
    const so = ['C:\\Program Files\\LibreOffice\\program\\soffice.exe'].find((p) => fs.existsSync(p));
    ok(!!so, 'LibreOffice 已装', so);
    execSync(`"${so}" --headless --convert-to doc --outdir "${path.join(DATA, '_selftest')}" "${src}"`, { stdio: 'inherit', timeout: 180000 });
    ok(fs.existsSync(path.join(DATA, '_selftest', 'sample.doc')), '做出样例 .doc');
    const r4 = await run({ AIYJ_SELFTEST: 'doc' }, 240000);
    ok(r4.code === 0, '.doc 自检退出', r4);
    merge('doc', path.join(DATA, '_selftest', 'pdoc.json'));
  } catch (e) { ok(false, '.doc 测试', String(e).slice(0, 300)); }
}

for (const f of [EXE, ...fs.readdirSync('src-tauri/target/release/bundle/nsis').map((x) => path.join('src-tauri/target/release/bundle/nsis', x))]) {
  try { R.info['size:' + path.basename(f)] = fs.statSync(f).size; } catch {}
}
fs.writeFileSync(`${out}/result${process.env.DOC_SMOKE ? '_doc' : ''}.json`, JSON.stringify(R, null, 1));
log(`通过 ${R.ok.length}，失败 ${R.fail.length}`);
