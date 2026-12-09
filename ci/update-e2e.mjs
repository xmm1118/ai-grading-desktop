// 自动更新验证（GitHub Actions windows-latest，在发版之后跑）
// 1) 新版自己读线上清单：版本 = 自己、下载地址和 SHA-256 格式对、清单里的 SHA-256 = 本次构建的文件
// 2) 端到端：找上一个 ≥ 0.2.0 的 Release，下载它的安装包静默安装 → 运行旧版（自检 updi）：发现新版 → 下载 → 核对 SHA-256 → 静默安装 → 检查装好的是新版本
//    v0.2.0 本身没有更早的、带自动更新的版本，第 2 步会跳过（写明原因）；v0.2.1 起才真正跑通。
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const out = 'smoke';
fs.mkdirSync(out, { recursive: true });
const R = { ok: [], fail: [], skip: [], info: {} };
const log = (...a) => { const s = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(s); fs.appendFileSync(`${out}/update-log.txt`, s + '\n'); };
const ok = (c, name, extra) => { (c ? R.ok : R.fail).push(name + (extra != null ? ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : '')); log(c ? 'PASS' : 'FAIL', name, extra ?? ''); };
const skip = (name, why) => { R.skip.push(`${name}：${why}`); log('SKIP', name, why); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = () => fs.writeFileSync(`${out}/update.json`, JSON.stringify(R, null, 1));
const VER = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8')).version;
const REPO = process.env.REPO || process.env.GITHUB_REPOSITORY;
const TMP = process.env.RUNNER_TEMP || process.env.TEMP || 'C:\\Temp';
const CFG = path.join(process.env.APPDATA || '', 'cn.teacherlele.aigrading');
const pv = (s) => String(s || '').replace(/^v/, '').split(/[-+]/)[0].split('.').map((x) => +x || 0);
const cmp = (a, b) => { const x = pv(a), y = pv(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const merge = (tag, f) => { const j = readJ(f); if (!j) return ok(false, `[${tag}] 结果文件没有`, f); j.ok.forEach((x) => ok(true, `[${tag}] ${x}`)); j.fail.forEach((x) => ok(false, `[${tag}] ${x}`)); return j; };
function run(exe, env, maxMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(exe, [], { env: { ...process.env, ...env }, stdio: 'inherit' });
    const to = setTimeout(() => { log('TIMEOUT, kill', exe); try { execSync(`taskkill /F /PID ${p.pid}`); } catch {} }, maxMs);
    p.on('exit', (c) => { clearTimeout(to); resolve({ code: c, ms: Date.now() - t0 }); });
  });
}
const resetCfg = () => { try { fs.rmSync(path.join(CFG, 'config.json'), { force: true }); } catch {} };
const ps = (cmd) => execSync(`powershell -NoProfile -Command "${cmd.replace(/"/g, '\\"')}"`, { encoding: 'utf8' }).trim();
// 已装的 AI阅卷系统（当前用户）：注册表卸载项里的版本和安装位置
function installed() {
  try {
    const j = ps("Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall | ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -like 'AI*' } | Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString | ConvertTo-Json -Compress");
    if (!j) return null; const v = JSON.parse(j); return Array.isArray(v) ? v[0] : v;
  } catch (e) { log('读注册表失败', String(e).slice(0, 200)); return null; }
}

log('当前版本', VER, '仓库', REPO);
// ---- 1：新版读线上清单 ----
try {
  const local = readJ('rel/latest.json');
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  ok(local && local.version === VER, 'latest.json 版本号 = tauri.conf.json', local && local.version);
  ok(local && local.setup.sha256 === sha(`rel/AI-Grading_${VER}_x64-setup.exe`) && local.portable.sha256 === sha(`rel/AI-Grading_${VER}_x64_portable.exe`), 'latest.json 里的 SHA-256 = 本次构建的安装包 / 免安装版');
  // 线上：GitHub API（dist-windows 分支）和 Release 附件
  let online = null;
  for (let i = 0; i < 6 && !online; i++) {
    try { const r = await fetch(`https://api.github.com/repos/${REPO}/contents/latest.json?ref=dist-windows`, { headers: { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'ci' } }); if (r.ok) online = await r.json(); } catch {}
    if (!online || online.version !== VER) { online = null; await sleep(5000); }
  }
  ok(online && online.version === VER && online.setup.sha256 === local.setup.sha256, '线上清单（API）已是本版本、SHA-256 一致', online && online.version);
  const DATA = path.join(TMP, '更新自检 数据');
  fs.rmSync(DATA, { recursive: true, force: true }); resetCfg();
  const r = await run(path.resolve('src-tauri/target/release/ai-grading.exe'), { AIYJ_DATA_DIR: DATA, AIYJ_SELFTEST: 'upd' }, 180000);
  ok(r.code === 0, '新版自检 upd 正常退出', r);
  merge('upd', path.join(DATA, '_selftest', 'pupd.json'));
} catch (e) { ok(false, '读线上清单', String(e).slice(0, 300)); }
save();

// ---- 2：上一个 ≥0.2.0 的版本 → 自动更新到本版本 ----
try {
  const rels = JSON.parse(execSync(`gh api repos/${REPO}/releases?per_page=30`, { encoding: 'utf8' }));
  const prev = rels.map((x) => x.tag_name).filter((t) => cmp(t, VER) < 0 && cmp(t, '0.2.0') >= 0).sort((a, b) => cmp(b, a))[0];
  R.info.prev = prev || null;
  if (!prev) {
    skip('端到端自动更新', `没有比 v${VER} 早、又带自动更新的版本（自动更新从 v0.2.0 才有；v0.1.0 不会自动更新）。发 v0.2.1 时这一步会用 v0.2.0 跑。`);
  } else {
    const pver = prev.replace(/^v/, '');
    const setup = path.join(TMP, `old_${pver}_setup.exe`);
    execSync(`gh release download ${prev} -R ${REPO} -p "AI-Grading_${pver}_x64-setup.exe" -O "${setup}" --clobber`, { stdio: 'inherit' });
    ok(fs.existsSync(setup), `下载旧版 ${prev} 安装包`, fs.existsSync(setup) ? fs.statSync(setup).size : 0);
    execSync(`"${setup}" /S`, { stdio: 'inherit', timeout: 180000 });
    await sleep(3000);
    let ins = installed(); R.info.before = ins;
    ok(ins && ins.DisplayVersion === pver, `静默安装旧版 ${pver}`, ins);
    const dir = ins && ins.InstallLocation ? ins.InstallLocation.replace(/^"|"$/g, '') : path.join(process.env.LOCALAPPDATA || '', 'AI阅卷系统');
    const exe = path.join(dir, 'ai-grading.exe');
    ok(fs.existsSync(exe), '旧版程序在安装目录', exe);
    const DATA = path.join(TMP, '更新端到端 数据');
    fs.rmSync(DATA, { recursive: true, force: true }); resetCfg();
    const r = await run(exe, { AIYJ_DATA_DIR: DATA, AIYJ_SELFTEST: 'updi' }, 300000);
    ok(r.code === 0, '旧版自检 updi 退出（下载完交给安装包）', r);
    merge('updi', path.join(DATA, '_selftest', 'pupdi.json'));
    // 等静默安装装完（程序退出后约 6 秒才启动安装包）
    let after = null;
    for (let i = 0; i < 60; i++) { await sleep(3000); after = installed(); if (after && after.DisplayVersion === VER) break; }
    R.info.after = after;
    ok(after && after.DisplayVersion === VER, `自动更新后已装版本 = v${VER}`, after && after.DisplayVersion);
    try { const fv = ps(`(Get-Item '${exe}').VersionInfo.ProductVersion`); R.info.exeVersion = fv; ok(fv.startsWith(VER), '安装目录里的 exe 文件版本 = 新版', fv); } catch (e) { ok(false, '读 exe 版本', String(e).slice(0, 200)); }
    // 装好的新版能启动（自检 upd：清单 = 自己）
    const DATA2 = path.join(TMP, '更新后 数据'); fs.rmSync(DATA2, { recursive: true, force: true }); resetCfg();
    const r2 = await run(exe, { AIYJ_DATA_DIR: DATA2, AIYJ_SELFTEST: 'upd' }, 180000);
    ok(r2.code === 0, '更新后的程序能启动并自检', r2);
    merge('更新后', path.join(DATA2, '_selftest', 'pupd.json'));
  }
} catch (e) { ok(false, '端到端自动更新', String(e).slice(0, 400)); }
save();
log(`自动更新验证：通过 ${R.ok.length}，失败 ${R.fail.length}，跳过 ${R.skip.length}`);
