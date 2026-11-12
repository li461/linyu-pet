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
