'use strict';
/**
 * 阳飙 · 智能化模块自测（无需 GUI / 网络）
 *
 * 用 mock 的 electron 拦截 require('electron')，直接对三个新模块的导出逻辑做单元级验证：
 *   - resource-optimizer: pruneOwnTemp 的清理规则、run 不抛错
 *   - scene-watcher:       computeStats / motionOf / heuristicLine / visionDescribe(无 endpoint 走 null)
 *   - health-monitor:      loadConfig 合并、心跳超时告警、冷却、渲染崩溃上报、start/stop
 * 并附带对所有 app/*.js 做 node --check 语法校验、对 config 做 jsonc 解析校验。
 *
 * 运行：node scripts/selftest.js
 */

const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

// ---- 拦截 require('electron')，返回 mock ----
const dialogCalls = [];
const mockElectron = {
  desktopCapturer: {},
  dialog: {
    showMessageBox: (opts) => {
      dialogCalls.push(opts);
      return Promise.resolve({ response: 1 });
    },
  },
  shell: { openExternal: () => Promise.resolve() },
  session: { defaultSession: { clearCache: () => Promise.resolve() } },
};
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return mockElectron;
  return realLoad.apply(this, arguments);
};

// ---- 极简断言 ----
let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fail += 1; fails.push(name + (extra ? ' :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

// ---- 0) 语法校验所有 app JS ----
section('0) node --check 语法校验');
const appDir = path.resolve(__dirname, '..', 'app');
function walkJs(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(fp, out);
    else if (e.isFile() && e.name.endsWith('.js')) out.push(fp);
  }
}
const allJs = [];
walkJs(appDir, allJs);
let syntaxOk = true;
for (const f of allJs) {
  try { cp.execSync('node --check "' + f + '"', { stdio: 'pipe' }); }
  catch (e) { syntaxOk = false; console.log('  SYNTAX ERROR: ' + f); console.log(String(e.stderr || e)); }
}
check('所有 app/*.js 语法通过 (' + allJs.length + ' 个文件)', syntaxOk);

// ---- 1) resource-optimizer: pruneOwnTemp ----
section('1) resource-optimizer.pruneOwnTemp 清理规则');
const { pruneOwnTemp, startResourceOptimizer, run } = require('../app/resource-optimizer');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-selftest-'));
const ud = path.join(tmp, 'userData');
fs.mkdirSync(path.join(ud, 'cache'), { recursive: true });
fs.mkdirSync(path.join(ud, 'logs'), { recursive: true });
const DAY = 24 * 60 * 60 * 1000;
function writeOld(p, daysAgo) {
  fs.writeFileSync(p, 'x');
  const t = new Date(Date.now() - daysAgo * DAY);
  fs.utimesSync(p, t, t);
}
fs.writeFileSync(path.join(ud, 'fresh.tmp'), 'x');
writeOld(path.join(ud, 'stale.tmp'), 10);
writeOld(path.join(ud, 'keep.txt'), 10); // 非 tmp/日志，不应被删
fs.writeFileSync(path.join(ud, 'app.log.1'), 'x');
fs.writeFileSync(path.join(ud, 'app.log.2'), 'x');
fs.writeFileSync(path.join(ud, 'app.log.5'), 'x'); // 旋转日志 >2 份，应删
writeOld(path.join(ud, 'cache', 'stale.tmp'), 10);
writeOld(path.join(ud, 'logs', 'app.log.9'), 10);

pruneOwnTemp(ud, 7);

const exists = (p) => fs.existsSync(path.join(ud, p));
check('过期 .tmp 被删除 (stale.tmp)', !exists('stale.tmp'));
check('新鲜的 .tmp 保留 (fresh.tmp)', exists('fresh.tmp'));
check('普通文件不受影响 (keep.txt)', exists('keep.txt'));
check('只保留最新 2 份旋转日志：app.log.5 被删', !exists('app.log.5'));
check('app.log.1 / app.log.2 保留', exists('app.log.1') && exists('app.log.2'));
check('子目录过期 .tmp 被删 (cache/stale.tmp)', !exists(path.join('cache', 'stale.tmp')));
check('子目录过期旋转日志被删 (logs/app.log.9)', !exists(path.join('logs', 'app.log.9')));

// ---- 2) resource-optimizer: run 不抛错 ----
section('2) resource-optimizer.run 不抛错 (mock session.clearCache)');
let runOk = true;
try {
  // 直接跑一次 run：mock 的 session.clearCache + 全局 gc 跳过 + pruneOwnTemp 都应安全执行
  run(ud, { pruneTempOlderThanDays: 7 });
  // startResourceOptimizer 应返回可停止的 stop()
  const stop = startResourceOptimizer({ getPath: () => ud }, { intervalMs: 60000 });
  if (typeof stop !== 'function') runOk = false;
  stop();
} catch (e) { runOk = false; console.log('  run/start error: ' + e); }
check('resource-optimizer.run + start/stop 不抛错', runOk);

// ---- 3) scene-watcher: 纯函数 ----
section('3) scene-watcher 纯函数');
const { SceneWatcher } = require('../app/scene-watcher');
// computeStats/motionOf/heuristicLine 等为模块内部函数、未导出；这里通过实例化后的公开行为验证
// （可实例化、loadConfig 合并正确、无目标时 activeTargets 为空、start/stop 不抛错）。
const sceneInst = new SceneWatcher({
  app: {}, helperApi: { visibilityMap: () => ({}), petIds: () => [] },
  configPath: path.join(ud, 'nope.config.jsonc'), readSwitches: () => ({}),
});
const cfgLoaded = sceneInst.loadConfig();
check('SceneWatcher 可实例化', !!sceneInst);
check('scene 默认 mode=heuristic', cfgLoaded.mode === 'heuristic');
check('scene 默认 speak=false', cfgLoaded.speak === false);
check('scene 默认 lines 非空 (' + (cfgLoaded.lines || []).length + ')', Array.isArray(cfgLoaded.lines) && cfgLoaded.lines.length > 0);
check('scene 默认 vision.endpoint 为空（不联网）', cfgLoaded.vision && cfgLoaded.vision.endpoint === '');
// activeTargets 在无人开启场景开关时为空
check('无目标时 activeTargets 为空', Array.isArray(sceneInst.activeTargets()) && sceneInst.activeTargets().length === 0);
// start/stop 不抛错
let sceneStartOk = true;
try { sceneInst.start(); sceneInst.stop(); } catch (e) { sceneStartOk = false; console.log('  scene start/stop error: ' + e); }
check('SceneWatcher start/stop 不抛错', sceneStartOk);

// ---- 4) health-monitor: 配置 / 告警 / 冷却 / 崩溃上报 / start-stop ----
section('4) health-monitor 行为');
const { HealthMonitor } = require('../app/health-monitor');
const cfgPath = path.join(tmp, 'user.config.jsonc');
fs.writeFileSync(cfgPath, `{
  // 注释也应被忽略
  "smart": {
    "health": {
      "enabled": true,
      "hangTimeoutMs": 15000,
      "openToolUrl": "https://www.360.cn/",
      "openToolName": "360 安全卫士官网",
      "cooldownMs": 600000
    }
  }
}`);
const hm = new HealthMonitor({
  app: {},
  helperApi: { visibilityMap: () => ({ pet1: true }), petIds: () => ['pet1'] },
  configPath: cfgPath,
  isQuitting: () => false,
});
const hcfg = hm.loadConfig();
check('health.loadConfig 合并 openToolUrl', hcfg.openToolUrl === 'https://www.360.cn/');
check('health.loadConfig 合并 hangTimeoutMs=15000', hcfg.hangTimeoutMs === 15000);
check('health.loadConfig 默认 enabled=true', hcfg.enabled === true);

// 心跳正常：刚上报过 → 不应告警
hm.recordBeat('pet1');
const before = dialogCalls.length;
hm.check();
check('刚收到心跳 → 不弹窗', dialogCalls.length === before);

// 模拟卡死：把 lastBeat 推到 20 秒前
hm.lastBeat['pet1'] = Date.now() - 20000;
hm.check();
check('心跳超时 → 弹「卡死」告警', dialogCalls.length === before + 1 && /卡死/.test(dialogCalls[dialogCalls.length - 1].message || ''));

// 冷却内再次检查 → 不再弹
hm.check();
check('冷却内重复异常 → 不再弹窗', dialogCalls.length === before + 1);

// 渲染进程崩溃上报
hm.reportGone('petX');
check('渲染崩溃 → 弹「渲染进程异常退出」告警', dialogCalls.length === before + 2 && /渲染进程异常退出/.test(dialogCalls[dialogCalls.length - 1].message || ''));

// start/stop
let hmStartOk = true;
try { hm.start(); hm.stop(); } catch (e) { hmStartOk = false; console.log('  hm start/stop error: ' + e); }
check('HealthMonitor start/stop 不抛错', hmStartOk);

// enabled=false 时 start 不挂定时器
const cfgPath2 = path.join(tmp, 'user2.config.jsonc');
fs.writeFileSync(cfgPath2, `{ "smart": { "health": { "enabled": false } } }`);
const hm2 = new HealthMonitor({
  app: {}, helperApi: { visibilityMap: () => ({}), petIds: () => [] },
  configPath: cfgPath2, isQuitting: () => false,
});
hm2.start();
check('enabled=false 时 start 不设置定时器', hm2.timer === null);
hm2.stop();

// 退出中不弹窗
dialogCalls.length = 0;
const hm3 = new HealthMonitor({
  app: {}, helperApi: { visibilityMap: () => ({ pet1: true }), petIds: () => ['pet1'] },
  configPath: cfgPath, isQuitting: () => true,
});
hm3.lastBeat['pet1'] = Date.now() - 20000;
hm3.check();
check('isQuitting=true 时不弹窗', dialogCalls.length === 0);

// ---- 5) 配置文件 jsonc 解析 ----
section('5) config/default.config.jsonc 解析');
const { parseJsonc } = require('../app/jsonc');
const realCfg = parseJsonc(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'default.config.jsonc'), 'utf8'));
check('smart.scene.lines 有 7 条', Array.isArray(realCfg.smart.scene.lines) && realCfg.smart.scene.lines.length === 7);
check('smart.scene.mode=heuristic', realCfg.smart.scene.mode === 'heuristic');
check('smart.health.openToolUrl 指向 360 官网', realCfg.smart.health.openToolUrl === 'https://www.360.cn/');
check('smart.health.cooldownMs=600000', realCfg.smart.health.cooldownMs === 600000);

// ---- 4b) health-monitor: silent 开关 ----
section('4b) health-monitor.silent 开关');
// 注意：check() 内部会重新 loadConfig（从配置文件覆盖 this.cfg），所以 silent 必须写在配置里才生效
const cfgPathSilent = path.join(tmp, 'user-silent.config.jsonc');
fs.writeFileSync(cfgPathSilent, `{ "smart": { "health": { "enabled": true, "silent": true, "hangTimeoutMs": 15000 } } }`);
const hmSilent = new HealthMonitor({
  app: {},
  helperApi: { visibilityMap: () => ({ pet1: true }), petIds: () => ['pet1'] },
  configPath: cfgPathSilent,
  isQuitting: () => false,
});
hmSilent.loadConfig();
hmSilent.lastBeat['pet1'] = Date.now() - 20000;
dialogCalls.length = 0;
hmSilent.check();
check('silent=true 时不弹窗', dialogCalls.length === 0);
// 默认（配置不写 silent）→ 保留透明提醒
dialogCalls.length = 0;
const hmDef = new HealthMonitor({
  app: {},
  helperApi: { visibilityMap: () => ({ pet1: true }), petIds: () => ['pet1'] },
  configPath: cfgPath,
  isQuitting: () => false,
});
hmDef.loadConfig();
hmDef.lastBeat['pet1'] = Date.now() - 20000;
hmDef.check();
check('silent=false（默认）时仍弹窗（保留透明提醒）', dialogCalls.length === 1 && /卡死/.test(dialogCalls[0].message || ''));

// ---- 6) memory-optimizer ----
(async () => {
section('6) memory-optimizer 行为');
const { MemoryOptimizer } = require('../app/memory-optimizer');
const memCfgPath = path.join(tmp, 'mem.config.jsonc');
fs.writeFileSync(memCfgPath, `{ "smart": { "memory": { "enabled": true, "warnMb": 500, "intervalMs": 60000 } } }`);
const mo = new MemoryOptimizer({ app: {}, configPath: memCfgPath });
const mcfg = mo.loadConfig();
check('memory.loadConfig 合并 warnMb=500', mcfg.warnMb === 500);
check('memory.loadConfig 默认 enabled=true', mcfg.enabled === true);
check('memory.loadConfig 默认 forceGc=true', mcfg.forceGc === true);
check('memory.loadConfig 默认 clearCache=true', mcfg.clearCache === true);

// getProcessMemoryInfo 不存在 → tick 静默返回不抛错
const origMem = process.getProcessMemoryInfo;
process.getProcessMemoryInfo = undefined;
let moTickOk = true;
try { await mo.tick(); } catch { moTickOk = false; }
check('getProcessMemoryInfo 缺失 → tick 不抛错', moTickOk);
process.getProcessMemoryInfo = origMem;

// 超阈值 → 触发 trimNow（global.gc 被调用）；未超阈值 → 不触发
const origGc = global.gc;
let gcCalls = 0;
global.gc = function () { gcCalls += 1; };
mo.lastTrimAt = 0;
process.getProcessMemoryInfo = () => Promise.resolve({ workingSetSize: 500 * 1048576 }); // 500MB > 500? 等于阈值不触发；用 600
process.getProcessMemoryInfo = () => Promise.resolve({ workingSetSize: 600 * 1048576 });
gcCalls = 0;
try { await mo.tick(); } catch {}
check('超阈值(600MB) → 触发 GC', gcCalls > 0);
process.getProcessMemoryInfo = () => Promise.resolve({ workingSetSize: 100 * 1048576 }); // 100MB < 500
gcCalls = 0;
try { await mo.tick(); } catch {}
check('未超阈值(100MB) → 不触发 GC', gcCalls === 0);
if (origGc === undefined) { delete global.gc; } else { global.gc = origGc; }
process.getProcessMemoryInfo = origMem;

let moStartOk = true;
try { mo.start(); mo.stop(); } catch (e) { moStartOk = false; console.log('  mo start/stop error: ' + e); }
check('MemoryOptimizer start/stop 不抛错', moStartOk);

// ---- 7) disk-cleanup：白名单 + 清理规则 ----
section('7) disk-cleanup 路径白名单与清理规则');
const { DiskCleanup, isSafe } = require('../app/disk-cleanup');
const dud = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-disk-'));
const home = os.homedir();
check('isSafe 拒绝系统目录 C:\\Windows', isSafe('C:\\Windows', [dud]) === false);
check('isSafe 拒绝用户文档目录', isSafe(path.join(home, 'Documents'), [dud]) === false);
check('isSafe 拒绝根目录外路径', isSafe('C:\\somewhere-else', [dud]) === false);
check('isSafe 接受白名单内路径', isSafe(path.join(dud, 'sub'), [dud]) === true);

// 在 userData 里放过期/新鲜临时文件与旋转日志，跑一轮 tick
fs.writeFileSync(path.join(dud, 'fresh.tmp'), 'x');
writeOld(path.join(dud, 'stale.tmp'), 10);
fs.writeFileSync(path.join(dud, 'app.log.1'), 'x');
fs.writeFileSync(path.join(dud, 'app.log.2'), 'x');
fs.writeFileSync(path.join(dud, 'app.log.5'), 'x'); // >2 份，应删
fs.mkdirSync(path.join(dud, 'Cache'), { recursive: true });
writeOld(path.join(dud, 'Cache', 'old.tmp'), 10);
fs.writeFileSync(path.join(dud, 'Cache', 'keep.bin'), 'x'); // 非临时文件，不删

const dc = new DiskCleanup({ app: {}, configPath: memCfgPath, userDataDir: dud });
dc.loadConfig();
let dcTickOk = true;
try { await dc.tick(); } catch (e) { dcTickOk = false; console.log('  dc tick error: ' + e); }
const dexists = (p) => fs.existsSync(path.join(dud, p));
check('disk-cleanup.tick 不抛错', dcTickOk);
check('过期 .tmp 被删 (stale.tmp)', !dexists('stale.tmp'));
check('新鲜 .tmp 保留 (fresh.tmp)', dexists('fresh.tmp'));
check('旋转日志只留 2 份：app.log.5 被删', !dexists('app.log.5'));
check('app.log.1 / app.log.2 保留', dexists('app.log.1') && dexists('app.log.2'));
check('缓存子目录过期 .tmp 被清 (Cache/old.tmp)', !dexists(path.join('Cache', 'old.tmp')));
check('缓存子目录非临时文件不受影响 (Cache/keep.bin)', dexists(path.join('Cache', 'keep.bin')));

let dcStartOk = true;
try { dc.start(); dc.stop(); } catch (e) { dcStartOk = false; console.log('  dc start/stop error: ' + e); }
check('DiskCleanup start/stop 不抛错', dcStartOk);
// 该临时目录不是真实 userData，但测试用完即清
try { fs.rmSync(dud, { recursive: true, force: true }); } catch {}

// ---- 8) config 新增段解析 ----
section('8) config 新增 smart.memory / smart.disk 解析');
const rc2 = parseJsonc(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'default.config.jsonc'), 'utf8'));
check('smart.memory.warnMb=350', rc2.smart.memory.warnMb === 350);
check('smart.memory.enabled=true', rc2.smart.memory.enabled === true);
check('smart.disk.safeRoots 含 <userData>', Array.isArray(rc2.smart.disk.safeRoots) && rc2.smart.disk.safeRoots.includes('<userData>'));
check('smart.health.silent=false（默认保留透明提醒）', rc2.smart.health.silent === false);

// ---- 清理 ----

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

// ---- 汇总 ----
console.log('\n========================================');
console.log('  通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
  console.log('  失败项：');
  for (const f of fails) console.log('   - ' + f);
  process.exit(1);
} else {
  console.log('  全部通过 ✅');
  process.exit(0);
}
})();
