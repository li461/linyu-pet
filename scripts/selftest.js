'use strict';
/**
 * 阳飙 · 智能化模块自测（无需 GUI / 网络）
 *
 * 用 mock 的 electron 拦截 require('electron')，直接对三个新模块的导出逻辑做单元级验证：
 *   - resource-optimizer: pruneOwnTemp 的清理规则、run 不抛错
 *   - scene-watcher v2:    状态机 / 冷却 / 零截屏 / 可选内容识别 / computeStats / classify / lineFor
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
  powerMonitor: { getSystemIdleTime: () => 0, on: () => {}, removeListener: () => {} },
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

// ---- 3) scene-watcher v2: 默认配置 / 状态机 / 冷却 / 零截屏 / 纯函数 ----
section('3) scene-watcher v2 行为');
const { SceneWatcher, computeStats, motionOf, classify, lineFor } = require('../app/scene-watcher');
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
check('scene 默认 contentAware=false（零截屏）', cfgLoaded.contentAware === false);
check('scene 默认 pollMs=30000', cfgLoaded.pollMs === 30000);
check('无目标时 activeTargets 为空', Array.isArray(sceneInst.activeTargets()) && sceneInst.activeTargets().length === 0);
let sceneStartOk = true;
try { sceneInst.start(); sceneInst.stop(); } catch (e) { sceneStartOk = false; console.log('  scene start/stop error: ' + e); }
check('SceneWatcher start/stop 不抛错', sceneStartOk);

// 注入时钟 / 空闲源 / 截屏计数器，验证状态机完全不依赖真实时间
let clock = 1700000000000;
let idleSec = 0;
let captures = 0;
const sent = [];
function mkWatcher() {
  return new SceneWatcher({
    app: {},
    helperApi: {
      visibilityMap: () => ({ p1: true }), petIds: () => ['p1'],
      sendToPet: (id, ch, p) => sent.push({ id, ch, p }),
    },
    configPath: path.join(ud, 'scene.config.jsonc'),
    readSwitches: () => ({ scene: true }),
    now: () => clock,
    powerMonitor: { getSystemIdleTime: () => idleSec, on: () => {}, removeListener: () => {} },
    desktopCapturer: { getSources: async () => { captures += 1; return []; } },
  });
}
function quietNight(w) { w.cfg.nightStartHour = 0; w.cfg.nightEndHour = 0; } // s==e → 恒不夜间

const w1 = mkWatcher();
w1.loadConfig();
w1.cfg.cooldownMs = 0;
w1.cfg.workBreakMs = 50 * 60000;
quietNight(w1);
captures = 0;
sent.length = 0;
w1.tick();
check('contentAware=false 时 tick 完全不截屏', captures === 0);
check('无事件时不刷屏（首轮零台词）', sent.length === 0);

clock += 51 * 60000;
sent.length = 0;
w1.tick();
check('连续工作超阈值触发久坐提醒', sent.some((x) => /51 分钟/.test(x.p.text)));
sent.length = 0;
w1.tick();
check('同一工作段久坐只提醒一次', sent.length === 0);

clock += 12 * 60000;
idleSec = 720;
w1.tick();
check('长时间空闲进入 away 状态', w1.state === 'away');
clock += 60000;
idleSec = 0;
sent.length = 0;
w1.tick();
check('离开回来带具体时长', sent.some((x) => /13 分钟/.test(x.p.text)));

w1.cfg.cooldownMs = 300000;
w1.state = 'away';
w1.lastActiveAt = clock - 5 * 60000;
clock += 1000;
sent.length = 0;
w1.tick();
check('冷却期内不重复开口', sent.length === 0);

const w2 = mkWatcher();
w2.loadConfig();
w2.cfg.cooldownMs = 0;
w2.cfg.nightStartHour = 0;
w2.cfg.nightEndHour = 24; // 全天算夜间
sent.length = 0;
w2.tick();
check('深夜时段触发一次提醒', sent.some((x) => /还不睡|夜里/.test(x.p.text)));
sent.length = 0;
w2.tick();
check('同一天深夜不重复提醒', sent.length === 0);

const w3 = mkWatcher();
w3.loadConfig();
w3.cfg.contentAware = true;
w3.cfg.contentIntervalMs = 60000;
w3.cfg.workBreakMs = 99999999;
quietNight(w3);
captures = 0;
w3.tick();
check('contentAware=true 时才按需截屏', captures === 1);
captures = 0;
w3.tick();
check('内容间隔内不重复截屏', captures === 0);

// 纯函数
const black = Buffer.alloc(160 * 90 * 4, 0);
const st = computeStats(black, 160, 90);
check('computeStats 全黑亮度为 0', st.brightness === 0);
check('classify 全黑 → dark', classify(st) === 'dark');
check('motionOf 相同小图为 0', motionOf(st.small, Float32Array.from(st.small)) === 0);
check('lineFor 支持 {min} 模板变量', /51/.test(lineFor(
  { linesByScene: { longWork: ['坐了 {min} 分钟'] }, lines: [] }, 'longWork', { min: 51 })));
check('台词带 petId 定向投递', sent.length === 0 || sent.every((x) => x.p.petId === 'p1'));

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
check('smart.scene.contentAware=false（默认零截屏）', realCfg.smart.scene.contentAware === false);
check('smart.scene.pollMs=30000', realCfg.smart.scene.pollMs === 30000);
check('smart.scene.linesByScene 存在', realCfg.smart.scene.linesByScene && typeof realCfg.smart.scene.linesByScene === 'object');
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

// ---- 9) host 碎碎念「活人感」+ 场景感知联动 ----
section('9) 活人感 / 去重 / 全隐藏停机');
const { PetHost, humanizeLine, afterglowLine, clampUnit } = require('../app/host');
const seq = (arr) => { let i = 0; return () => arr[Math.min(i++, arr.length - 1)]; };
check('clampUnit 夹到 0~1', clampUnit(2, 0.2) === 1 && clampUnit(-1, 0.2) === 0);
check('clampUnit 非法值用默认', clampUnit(undefined, 0.18) === 0.18);
check('humanizeLine 未命中保持原句', humanizeLine('你好。', () => 0.99, 0.22) === '你好。');
check('humanizeLine 命中加口癖', humanizeLine('你好。', seq([0.1, 0]), 0.22) === '嗯，你好。');
check('humanizeLine 命中改停顿', humanizeLine('你好。', seq([0.1, 0.7]), 0.22) === '你好……');
check('humanizeLine 命中「吧」', humanizeLine('你好。', seq([0.1, 0.9]), 0.22) === '你好吧。');
check('afterglowLine 带补话前缀', /^(……对了，|啊，还有，|唔，刚想起来，)/.test(afterglowLine('你好。', () => 0)));
check('whisper.humanize=true', rc2.whisper.humanize === true);
check('whisper.humanizeRate=0.22', rc2.whisper.humanizeRate === 0.22);
check('whisper.afterglowChance=0.18', rc2.whisper.afterglowChance === 0.18);

const hp = Object.create(PetHost.prototype);
hp.whisperLast = ''; hp.whisperLastByPet = {}; hp.recentByPet = {}; hp.lastSaidAt = 0;
hp.writeLeaf = () => {}; hp.log = () => {};
for (const t of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']) hp.noteSaid('p1', t);
check('noteSaid 去重窗口上限 8', hp.recentByPet.p1.length === 8);
check('noteSaid 记最近开口时间', hp.lastSaidAt > 0);
check('noteSaid 保留最新几句', hp.recentByPet.p1.includes('I') && !hp.recentByPet.p1.includes('A'));
hp.recentByPet.p1 = ['B'];
check('pickLine 避开最近说过的话', hp.pickLine(['A', 'B', 'C', 'D'], 'p1', seq([0.3, 0.8])) === 'D');
check('pickLine 只有一句时直给', hp.pickLine(['X'], 'p1', () => 0) === 'X');
hp.recentByPet.p1 = [];
hp.say('p1', '嗯，你好。', '你好。');
check('say 用原文记去重', hp.recentByPet.p1.includes('你好。') && !hp.recentByPet.p1.includes('嗯，你好。'));

const w4 = mkWatcher();
w4.loadConfig();
w4.cfg.cooldownMs = 0;
const said = [];
w4.onSay = (text, ids) => said.push({ text, ids });
w4.sayRaw('测试台词', ['p1']);
check('scene 说话会通知宿主去重', said.length === 1 && said[0].text === '测试台词' && said[0].ids[0] === 'p1');
const w5 = mkWatcher();
w5.loadConfig();
w5.helperApi.visibilityMap = () => ({ p1: false, p2: false });
let swCalls = 0;
w5.readSwitches = () => { swCalls += 1; return { scene: true }; };
w5.tick();
check('全隐藏时 tick 不读开关表', swCalls === 0);

// ---- 10) 互动记忆 / 本地对话 / 关系玩法 ----
section('10) 记忆 / 对话 / 关系玩法');
const { PetMemory, levelOfPoints } = require('../app/pet-memory');
const { reply, findAnim } = require('../app/chat-engine');
const { PlayModes } = require('../app/play-modes');

let pclock = 1700000000000;
let stored = {};
const mem = new PetMemory({
  read: () => stored,
  write: (d) => { stored = JSON.parse(JSON.stringify(d)); },
  now: () => pclock,
});
check('记忆初始化首次见面时间', mem.data.firstSeenAt === pclock);
const rec1 = mem.record('p1', 'click', { jealousyClicks: 5 });
check('点击事件计分 +2', rec1.points === 2);
check('首次点击解锁成就', rec1.achievements.includes('第一次摸到它'));
let jealous = false;
for (let i = 0; i < 5; i += 1) {
  if (mem.record('p1', 'click', { jealousyClicks: 5 }).jealous) jealous = true;
}
check('连点同一只触发争宠信号', jealous);
check('亲密度 60 点 = 亲近', levelOfPoints(60).name === '亲近');
check('心情不超过 +2', mem.mood('p1') <= 2);
mem.record('p1', 'throw');
check('被甩出去心情下降', mem.mood('p1') < 2);
mem.markBye(); // 模拟上次退出
pclock += 10 * 3600000;
check('久别间隔按分钟计', mem.sessionGap() >= 600);
mem.markHello();
check('会话开始刷新 lastSeenAt', mem.data.lastSeenAt === pclock);
const sum = mem.summary();
check('图鉴摘要含已解锁成就', Array.isArray(sum.unlocked) && sum.unlocked.some((a) => a.got));
mem.dirty = true;
check('写盘 10 秒节流', mem.flush(false) === false);
pclock += 20000;
check('节流过后真正落盘', mem.flush(false) === true && !!stored.byPet);

const chatCtx = {
  petName: '阳飙', animNames: ['转圈圈', '点击回应-开心跃动', '原地小憩沉眠'],
  address: '小伙伴', moodWord: '挺高兴', gapMinutes: 700, hour: 23, rnd: () => 0,
};
check('聊天：转圈点播真实动画', reply('转个圈', chatCtx).anim === '转圈圈');
check('聊天：别吵静音一小时', reply('别吵', chatCtx).silentMs === 3600000);
check('聊天：陪我十分钟', reply('陪我十分钟', chatCtx).promiseMin === 10);
check('聊天：捉迷藏指令', reply('捉迷藏', chatCtx).action === 'hide-seek');
check('聊天：久别带小时数', /小时/.test(reply('好久不见', chatCtx).text));
check('聊天：夸奖加心情', reply('你真可爱', chatCtx).moodDelta === 1);
check('聊天：挨骂减心情', reply('你真讨厌', chatCtx).moodDelta === -1);
check('聊天：兜底不为空', reply('随便说点什么', chatCtx).text.length > 0);
check('findAnim 按关键字命中', findAnim(['超大伸懒腰'], ['伸懒腰']) === '超大伸懒腰');
check('聊天：素材缺失时回退动画',
  reply('转个圈', Object.assign({}, chatCtx, { animNames: ['点击回应-开心跃动'] })).anim === '点击回应-开心跃动');

const playSaid = [], playAnims = [], playMsgs = [];
const fakeHost = {
  petsList: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }],
  isPetVisible: () => true,
  animNamesFor: () => ['转圈圈', '点击回应-开心跃动'],
  say: (id, text) => playSaid.push({ id, text }),
  playAnim: (id, n) => playAnims.push({ id, n }),
  publishMemory: () => {},
  silentUntil: 0,
  pauseWhisperUntil: () => {},
};
const mem2 = new PetMemory({ read: () => ({}), write: () => {}, now: () => pclock });
const helper = { petIds: () => ['a', 'b', 'c'], sendToPet: (id, ch, p) => playMsgs.push({ id, ch, p }) };
const play = new PlayModes({
  host: fakeHost, memory: mem2, helperApi: helper,
  cfg: { social: false }, now: () => pclock, rnd: () => 0.99,
});
check('聊天执行体返回 ok', play.handleChat('a', '转个圈').ok === true);
check('聊天真的点播了动画', playAnims.length === 1 && playAnims[0].n === '转圈圈');
check('聊天有回复台词', playSaid.some((x) => x.id === 'a'));
check('互动上报返回积分', play.handleEvent('a', 'click').ok === true);
check('捉迷藏每天只开一次', play.startHideSeek('a') === true && play.startHideSeek('a') === false);
mem2.data.lastSeenAt = pclock - 10 * 3600000;
check('久别问候被触发', play.greetIfLongAbsent() === true);
play.stop();

// ---- 节奏收敛：自动反应必须稀疏，别让动画/台词过密 ----
const gate = new PlayModes({
  host: fakeHost, memory: mem2, helperApi: helper,
  cfg: { socialCooldownSec: 300 }, now: () => pclock, rnd: () => 0.99,
});
check('自动社交闸门首次放行', gate.trySocial() === true);
check('冷却窗口内第二次被挡下', gate.trySocial() === false);
pclock += 301000;
check('冷却过后重新放行', gate.trySocial() === true);
gate.stop();

const mem3 = new PetMemory({ read: () => ({ lastSeenAt: pclock }), write: () => {}, now: () => pclock });
const quietPlay = new PlayModes({
  host: fakeHost, memory: mem3, helperApi: helper,
  cfg: {}, now: () => pclock, rnd: () => 0,
});
check('默认不自动开捉迷藏', quietPlay.greetIfLongAbsent() === false && quietPlay.timers.length === 0);
quietPlay.stop();

const spriteSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'helper', 'sprite.js'), 'utf8');
check('鼠标移动不再自动播动画（吓一跳已移除）', !spriteSrc.includes('this.startleUntil'));

check('config.play.social=true', rc2.play && rc2.play.social === true);
check('config.play.jealousyClicks=5', rc2.play.jealousyClicks === 5);
check('config.play 默认克制档 relay=0.025 / echo=0.05', rc2.play.relayChance === 0.025 && rc2.play.echoChance === 0.05);
check('config.play.socialCooldownSec=300', rc2.play.socialCooldownSec === 300);
check('config.play.autoHideSeek 默认关', rc2.play.autoHideSeek === false);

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
