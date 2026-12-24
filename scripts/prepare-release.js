/**
 * 给 electron-packager 的产物补上「分发用」的文件并做体检。
 *
 *   node scripts/prepare-release.js
 *
 * 输入：dist-pkg/yangbiao-win32-x64（由 scripts/build-portable.js 生成）
 * 产出：同一目录下多出「使用说明.txt」与 LICENSE，随后可直接压缩 / 交给 NSIS 打包。
 * 体检：版本号与 package.json 一致、31 个 webm 齐全、没有 PR 工程残留、没有用户存档。
 */
const fs = require('node:fs');
const path = require('node:path');
const asar = require('@electron/asar');
const animVault = require('../app/anim-vault');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'dist-pkg', 'yangbiao-win32-x64');
const ASAR = path.join(SRC, 'resources', 'app.asar');
const pkg = require(path.join(ROOT, 'package.json'));

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(SRC)) fail('找不到打包产物: ' + SRC + '（先跑 node scripts/build-portable.js）');
if (!fs.existsSync(ASAR)) fail('找不到 app.asar: ' + ASAR);

// ---------- 说明文件 ----------
const readme = [
  `凌宇的桌宠 v${pkg.version}（Windows x64 免安装版）`,
  '========================================',
  '',
  '【怎么运行】',
  '1. 解压整个文件夹到任意位置（不要在压缩包里直接双击）；',
  '2. 双击 yangbiao.exe 即可，三只宠物会出现在桌面。',
  '',
  '【Windows 提示"已保护你的电脑"】',
  '程序未做代码签名，SmartScreen 会拦截。点"更多信息" → "仍要运行"即可。',
  '',
  '【基本操作】',
  '· 左键拖动：拎起来；快速甩出会飞出去并回弹',
  '· 单击：摸一下，有反应和积分',
  '· 右键：聊一句 / 互动图鉴 / 功能开关 / 隐藏这只 / 重载配置',
  '· 托盘图标：显示或隐藏宠物、退出程序',
  '',
  '【AI 聊天（可选，默认离线）】',
  '右键 → 聊一句 → 右下角齿轮 → 填自己的 DeepSeek API Key。',
  '不填也能聊，走本地台词，不联网、不花钱。',
  '每天上限 200 条 / 估算 ¥1，到顶自动隐藏聊天入口，次日零点恢复。',
  '',
  '【配置与存档】',
  '%APPDATA%\\yangbiao\\yangbiao.config.jsonc   配置',
  '%APPDATA%\\yangbiao\\state.json              亲密度、成就、API Key、显隐',
  '',
  '【卸载】',
  '托盘右键退出，然后删除本文件夹即可。如需彻底清理，再删除 %APPDATA%\\yangbiao。',
  '',
  '【许可】MIT，见 LICENSE。',
  '',
].join('\r\n');
fs.writeFileSync(path.join(SRC, '使用说明.txt'), '\uFEFF' + readme, 'utf8');
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(SRC, 'LICENSE'));

// ---------- 体检 ----------
const list = asar.listPackage(ASAR);

const prproj = list.filter((x) => /prproj|Auto-Save/i.test(x));
if (prproj.length) fail('asar 内仍有用户 PR 素材: ' + prproj.join(', '));

const stash = list.filter((x) => /state\.json$|\.jsonc\.bak/i.test(x));
if (stash.length) fail('asar 内混进了用户存档: ' + stash.join(', '));

const plainWebm = list.filter((x) => /\.webm$/i.test(x));
if (plainWebm.length) fail('asar 内仍有明文 webm（未加密封包）: ' + plainWebm.join(', '));

const sealed = list.filter((x) => /\.webm\.enc$/i.test(x));
if (sealed.length !== 31) fail('asar 内加密动画数量异常: ' + sealed.length);

// 体检：随便抽一段 .enc 解密，确认密钥/格式能对上、解出来是合法 WebM（EBML 头 1A 45 DF A3）
let sample = null;
try {
  const samplePath = sealed[0].replace(/^[\\/]+/, '').replace(/\//g, '\\');
  sample = animVault.decryptBuffer(asar.extractFile(ASAR, samplePath));
} catch (e) {
  fail('加密动画解密体检失败: ' + (e && e.message ? e.message : e));
}
if (sample.length < 4 || sample[0] !== 0x1a || sample[1] !== 0x45 || sample[2] !== 0xdf || sample[3] !== 0xa3) {
  fail('解密后的动画不是合法 WebM');
}

const inPkg = JSON.parse(asar.extractFile(ASAR, 'package.json').toString('utf8'));
if (inPkg.version !== pkg.version) fail(`asar 内版本 ${inPkg.version} 与 package.json ${pkg.version} 不一致`);

const health = asar.extractFile(ASAR, 'app\\health-monitor.js').toString('utf8');
if (!health.includes('resumeGraceMs')) fail('asar 内的 health-monitor 不是修复版（缺 resumeGraceMs）');

function sizeOf(dir) {
  let s = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    s += e.isDirectory() ? sizeOf(p) : fs.statSync(p).size;
  }
  return s;
}

console.log('✅ 分发目录就绪: ' + SRC);
console.log('   版本=' + inPkg.version + '  asar 条目=' + list.length + '  加密webm=' + sealed.length + '（无明文）');
console.log('   体积=' + (sizeOf(SRC) / 1048576).toFixed(1) + ' MB');
