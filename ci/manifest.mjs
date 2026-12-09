// 生成自动更新用的版本清单 latest.json（写到标准输出）
// 用法：node ci/manifest.mjs <版本号> <放安装包的目录> <owner/repo>
// 更新说明取 ci/release-notes/<版本号>.md（没有就写一句默认的）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [ver, dir, repo] = process.argv.slice(2);
if (!ver || !dir || !repo) { console.error('用法：node ci/manifest.mjs <版本号> <目录> <owner/repo>'); process.exit(2); }
const asset = (name) => {
  const f = path.join(dir, name);
  const buf = fs.readFileSync(f);
  return { url: `https://github.com/${repo}/releases/download/v${ver}/${name}`, sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
};
const nf = path.join('ci', 'release-notes', `${ver}.md`);
const notes = fs.existsSync(nf) ? fs.readFileSync(nf, 'utf8').trim() : `AI 阅卷系统桌面版 v${ver}。`;
const m = {
  app: 'AI阅卷系统桌面版',
  version: ver,
  date: new Date().toISOString().slice(0, 10),
  notes,
  setup: asset(`AI-Grading_${ver}_x64-setup.exe`),
  portable: asset(`AI-Grading_${ver}_x64_portable.exe`),
  commit: process.env.GITHUB_SHA || '',
};
process.stdout.write(JSON.stringify(m, null, 1) + '\n');
