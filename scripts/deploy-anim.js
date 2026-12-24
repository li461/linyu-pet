#!/usr/bin/env node
/**
 * 动画精修后「一键生效」。
 *
 * 背景：桌面上跑的是打包版 dist/yangbiao-win32-x64/yangbiao.exe，
 * 它从 resources/app.asar 里读 assets/**\/*.webm —— 不是项目源码目录。
 * 所以直接改 assets 下的 webm 不会生效，必须重打包 asar 并重启桌宠。
 *
 * 用法（在项目根目录执行）：
 *   node scripts/deploy-anim.js                 打包 + 校验 + 重启桌宠（最常用）
 *   node scripts/deploy-anim.js --list         只列出所有动画路径与引用状态，不改动任何东西
 *   node scripts/deploy-anim.js --check        只校验（源码/包内一致性 + 配置引用 404）
 *   node scripts/deploy-anim.js --no-restart   打包 + 校验，不重启（想自己挑时间重启）
 *   node scripts/deploy-anim.js --sync-config  额外把 config/default.config.jsonc 同步到
 *                                             %APPDATA%\yangbiao\yangbiao.config.jsonc
 *                                             （仅当新增/改名/删除动画时用；会先备份用户配置）
 *
 * 只替换同名 webm 的内容时，不需要 --sync-config，也不需要改配置。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'yangbiao-win32-x64');
const ASAR = path.join(DIST, 'resources', 'app.asar');
const EXE = path.join(DIST, 'yangbiao.exe');
const ASAR_CMD = path.join(ROOT, 'node_modules', '.bin', 'asar.cmd');
const TEMPLATE_CFG = path.join(ROOT, 'config', 'default.config.jsonc');
const USER_CFG = path.join(process.env.APPDATA || '', 'yangbiao', 'yangbiao.config.jsonc');
const STAGE = path.join(os.tmpdir(), 'yangbiao-deploy-stage');

const args = new Set(process.argv.slice(2));
const LIST_ONLY = args.has('--list');
const CHECK_ONLY = args.has('--check');
const NO_RESTART = args.has('--no-restart');
const SYNC_CONFIG = args.has('--sync-config');

const { parseJsonc } = require('../app/jsonc');
const animVault = require('../app/anim-vault');
const { sealTree } = require('./seal-anim');
const asar = require('@electron/asar');

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

/** assets 下全部 webm 的相对路径（POSIX 风格） */
function listWebms(base) {
  const out = [];
  const root = path.join(base, 'assets');
  function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.name.endsWith('.webm')) out.push('assets/' + r);
    }
  }
  if (fs.existsSync(root)) walk(root, '');
  return out.sort();
}

/** 从配置里抽出所有动画名，以及它们对应的素材目录 */
function configRefs(cfgPath) {
  const cfg = parseJsonc(fs.readFileSync(cfgPath, 'utf8'));
  const groups = [{ name: '阳飙', dir: 'assets/animation', a: cfg.animations || {} }];
  for (const [key, g] of Object.entries(cfg.cast || {})) {
    groups.push({ name: key, dir: 'assets/' + (g.assetDir || 'animation-' + key), a: g.animations || {} });
  }
  for (const g of groups) {
    const s = new Set();
    for (const k of ['idle', 'turn', 'drag']) (g.a[k] || []).forEach((x) => s.add(x));
    (g.a.clicks || []).forEach((x) => s.add(x));
    ((g.a.moves && g.a.moves.actions) || []).forEach((x) => s.add(typeof x === 'string' ? x : x.name));
    for (const cat of g.a.categories || []) (cat.actions || []).forEach((x) => s.add(x));
    for (const arr of Object.values(g.a.events || {})) arr.forEach((x) => s.add(x));
    g.refs = [...s].sort();
  }
  return groups;
}

function checkRefs() {
  let bad = 0;
  for (const cfgPath of [TEMPLATE_CFG, USER_CFG]) {
    if (!fs.existsSync(cfgPath)) continue;
    for (const g of configRefs(cfgPath)) {
      const miss = g.refs.filter((r) => !fs.existsSync(path.join(ROOT, g.dir, r + '.webm')));
      if (miss.length) {
        console.log('  ❌ ' + path.basename(cfgPath) + ' / ' + g.name + ' 引用了不存在的文件: ' + miss.join('、'));
        bad += miss.length;
      }
    }
  }
  return bad;
}

function listAll() {
  const groups = fs.existsSync(TEMPLATE_CFG) ? configRefs(TEMPLATE_CFG) : [];
  const referenced = new Set();
  for (const g of groups) for (const r of g.refs) referenced.add(g.dir + '/' + r + '.webm');
  console.log('\n动画文件清单（项目根: ' + ROOT + '）\n');
  let lastDir = '';
  for (const rel of listWebms(ROOT)) {
    const dir = path.posix.dirname(rel);
    if (dir !== lastDir) { console.log('\n【' + dir + '】'); lastDir = dir; }
    const name = path.posix.basename(rel, '.webm');
    const used = referenced.has(rel);
    console.log('  ' + (used ? '✓' : '·') + ' ' + path.join(ROOT, rel.split('/').join(path.sep)) +
      (used ? '' : '   ← 未被配置引用，改了不会生效'));
  }
  console.log('\n✓ = 配置引用中（会生效）   · = 存在但未被引用');
  console.log('共 ' + listWebms(ROOT).length + ' 个 webm，' + referenced.size + ' 个被引用。');
  const bad = checkRefs();
  if (bad) console.log('\n⚠ 配置引用有 ' + bad + ' 处 404，请检查文件名是否与配置一致。');
  else console.log('配置引用检查: 全部有文件，无 404 ✓');
}

if (LIST_ONLY) { listAll(); process.exit(0); }

if (CHECK_ONLY) {
  console.log('=== 校验模式（不改动）===');
  const bad = checkRefs();
  if (fs.existsSync(ASAR)) {
    asar.uncacheAll();
    let diff = 0;
    const plainLeak = asar.listPackage(ASAR).filter((x) => /\.webm$/i.test(x));
    if (plainLeak.length) {
      console.log('  ❌ 包内仍有明文 webm: ' + plainLeak.length + ' 个（未加密封包）');
      diff += plainLeak.length;
    }
    for (const rel of listWebms(ROOT)) {
      const relWin = rel.replace(/\//g, '\\');
      let plain = null;
      try {
        const enc = asar.extractFile(ASAR, relWin + '.enc');
        plain = animVault.decryptBuffer(enc);
      } catch {
        plain = null;
      }
      if (!plain || md5(plain) !== md5(fs.readFileSync(path.join(ROOT, rel)))) {
        console.log('  ❌ 包内(加密)与源码不一致: ' + rel);
        diff++;
      }
    }
    console.log('  app.asar 加密动画与源码比对: ' + (diff ? diff + ' 个不一致' : '全部一致 ✓'));
  }
  process.exit(bad ? 1 : 0);
}

// ---------------- 正式部署 ----------------
function fail(msg) { console.error('\n❌ ' + msg); process.exit(1); }

for (const p of [ASAR_CMD, EXE, TEMPLATE_CFG]) {
  if (!fs.existsSync(p)) fail('缺少必要文件: ' + p);
}
if (!fs.existsSync(ASAR)) fail('找不到 app.asar: ' + ASAR);
if (checkRefs() > 0) fail('配置引用存在 404，请先修正文件名/配置再部署。');

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);

console.log('=== 1/5 备份现有 app.asar ===');
const backup = ASAR + '.bak-' + stamp;
fs.copyFileSync(ASAR, backup);
console.log('  -> ' + backup);

console.log('=== 2/5 暂存运行时文件（只含 app/ config/ assets/ package.json）===');
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
// 用户的 PR 工程/Auto-Save 不是运行时素材，别打进 app.asar（既增大体积也涉及隐私）
const SKIP_ASSET = /\.prproj$|Adobe Premiere Pro Auto-Save/i;
for (const item of ['app', 'config', 'assets']) {
  fs.cpSync(path.join(ROOT, item), path.join(STAGE, item), {
    recursive: true,
    filter: (src) => !SKIP_ASSET.test(src),
  });
}
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(STAGE, 'package.json'));
if (fs.existsSync(path.join(ROOT, '.gitignore'))) {
  fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(STAGE, '.gitignore'));
}
console.log('  暂存完成（' + listWebms(STAGE).length + ' 个 webm 已加密封包为 .enc）');
const sealedCount = sealTree(STAGE);

// 运行中的 Electron 会锁住 app.asar；Windows 下 rename 替换会 EPERM。
// 所以先关掉桌宠释放文件锁，再让 asar 直接覆盖写入目标路径。
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
if (!NO_RESTART) {
  console.log('=== 3/5 先关闭桌宠（释放 app.asar 文件锁）===');
  spawnSync('taskkill', ['/IM', 'yangbiao.exe', '/F'], { stdio: 'ignore' });
  sleepSync(2000);
  console.log('  已关闭');
}

console.log(NO_RESTART ? '=== 3/5 重新打包 app.asar ===' : '=== 4/5 重新打包 app.asar ===');
const r = spawnSync(ASAR_CMD, ['pack', STAGE, ASAR], { shell: true, encoding: 'utf8' });
if (r.status !== 0) {
  const hint = NO_RESTART
    ? 'app.asar 可能被运行中的桌宠锁住：请先关闭 yangbiao.exe，或改用不带 --no-restart 的完整模式'
    : '桌宠已关闭，请手动双击 ' + EXE + ' 恢复';
  fail('asar pack 失败（' + hint + '）: ' + (r.stderr || r.stdout || '').trim());
}
asar.uncacheAll();
console.log('  ' + (fs.statSync(ASAR).size / 1024 / 1024).toFixed(1) + ' MB');

console.log('--- 校验包内加密动画与源码一致 ---');
let diff = 0;
const webms = listWebms(ROOT);
const plainLeak = asar.listPackage(ASAR).filter((x) => /\.webm$/i.test(x));
if (plainLeak.length) {
  console.log('  ❌ 包内出现明文 webm: ' + plainLeak.length + ' 个');
  diff += plainLeak.length;
}
if (sealedCount !== webms.length) {
  console.log('  ❌ 暂存加密数量不符: ' + sealedCount + ' / ' + webms.length);
  diff++;
}
for (const rel of webms) {
  let plain = null;
  try {
    const enc = asar.extractFile(ASAR, rel.replace(/\//g, '\\') + '.enc');
    plain = animVault.decryptBuffer(enc);
  } catch {
    plain = null;
  }
  if (!plain || md5(plain) !== md5(fs.readFileSync(path.join(ROOT, rel)))) {
    console.log('  ❌ 不一致: ' + rel); diff++;
  }
}
if (diff) fail(diff + ' 个动画没打进包里（可用备份回滚: ' + backup + '）');
console.log('  ' + webms.length + ' 个动画全部一致 ✓');

if (SYNC_CONFIG) {
  console.log('--- 同步配置到 %APPDATA% ---');
  if (!fs.existsSync(USER_CFG)) fail('找不到用户配置: ' + USER_CFG);
  const cfgBackup = USER_CFG + '.bak-' + stamp;
  fs.copyFileSync(USER_CFG, cfgBackup);
  fs.copyFileSync(TEMPLATE_CFG, USER_CFG);
  console.log('  已备份 -> ' + cfgBackup + '，并同步模板配置');
}

if (NO_RESTART) {
  console.log('\n完成（--no-restart，桌宠未重启）。手动重启 yangbiao.exe 后生效。');
  process.exit(0);
}

console.log('=== 5/5 启动桌宠 ===');
// 用 explorer 在交互会话里拉起，避开 Start-Process 的代理变量大小写冲突
const child = spawn('explorer.exe', [EXE], { detached: true, stdio: 'ignore', cwd: DIST });
child.unref();
sleepSync(9000);
const tl = spawnSync('tasklist', ['/FI', 'IMAGENAME eq yangbiao.exe'], { encoding: 'utf8' });
const count = (tl.stdout || '').split('\n').filter((l) => /yangbiao\.exe/i.test(l)).length;
console.log(count > 0 ? '  桌宠已启动（' + count + ' 个进程），新动画已生效 ✓' : '  ⚠ 未检测到进程，请手动双击 ' + EXE);
console.log('\n完成。回滚: 把 ' + backup + ' 复制回 ' + ASAR + ' 再重启即可。');
