/**
 * 用 NSIS 生成安装包。
 *
 *   node scripts/build-installer.js
 *
 * 依赖：dist-pkg/yangbiao-win32-x64 已由 build-portable + prepare-release 准备好。
 * makensis 查找顺序：环境变量 MAKENSIS → PATH → .tmp/nsis/**。
 * 输出：dist-pkg/LingyuDesktopPet-v<版本>-Setup.exe
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PAYLOAD = path.join(ROOT, 'dist-pkg', 'yangbiao-win32-x64');
const ICON = path.join(ROOT, 'assets', 'icon.ico');
const NSI = path.join(ROOT, 'installer', 'setup.nsi');
const pkg = require(path.join(ROOT, 'package.json'));
const OUT = path.join(ROOT, 'dist-pkg', `LingyuDesktopPet-v${pkg.version}-Setup.exe`);

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

function findMakensis() {
  if (process.env.MAKENSIS && fs.existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS;

  const where = spawnSync('where', ['makensis'], { encoding: 'utf8' });
  if (where.status === 0) {
    const first = (where.stdout || '').split(/\r?\n/).find((l) => l.trim());
    if (first && fs.existsSync(first.trim())) return first.trim();
  }

  // PATH 里没有时直接找标准安装位置（CI 上 choco 装完不会刷新后续步骤的 PATH）
  const wellKnown = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS', 'makensis.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NSIS', 'makensis.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\makensis.exe',
  ];
  for (const p of wellKnown) {
    if (fs.existsSync(p)) return p;
  }

  // 项目内的便携版（本地开发用）
  const portable = path.join(ROOT, '.tmp', 'nsis');
  if (fs.existsSync(portable)) {
    for (const d of fs.readdirSync(portable, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const rel of [['Bin', 'makensis.exe'], ['makensis.exe']]) {
        const p = path.join(portable, d.name, ...rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

for (const p of [PAYLOAD, ICON, NSI]) {
  if (!fs.existsSync(p)) fail('缺少必要文件: ' + p);
}

const makensis = findMakensis();
if (!makensis) fail('找不到 makensis（装 NSIS，或设置环境变量 MAKENSIS 指向 makensis.exe）');

// 旧包直接覆盖；删不掉也无所谓（makensis 会覆盖写）
try {
  if (fs.existsSync(OUT)) fs.rmSync(OUT, { force: true });
} catch {
  /* 忽略：交给 makensis 覆盖 */
}

console.log('makensis: ' + makensis);
console.log('payload : ' + PAYLOAD);
console.log('输出    : ' + OUT);

const r = spawnSync(
  makensis,
  [
    `/DPAYLOAD=${PAYLOAD}`,
    `/DOUTFILE=${OUT}`,
    `/DAPP_ICON=${ICON}`,
    NSI,
  ],
  { encoding: 'utf8', cwd: ROOT },
);

const log = (r.stdout || '') + (r.stderr || '');
// NSIS 的进度输出很吵，只保留警告/错误和统计行
for (const line of log.split(/\r?\n/)) {
  if (/warning|error|Error|Warning|Total size|Output:|Install code|Uninstall code/i.test(line)) {
    console.log('  ' + line.trim());
  }
}

if (r.status !== 0 || !fs.existsSync(OUT)) fail('makensis 失败（exit ' + r.status + '）');

const buf = fs.readFileSync(OUT);
const sha = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
console.log('✅ 安装包: ' + OUT);
console.log('   大小  : ' + (buf.length / 1048576).toFixed(1) + ' MB');
console.log('   SHA256: ' + sha);
