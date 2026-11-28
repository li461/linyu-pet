'use strict';
/**
 * 阳飙 · 智能化模块自测（无需 GUI / 网络）
 *
 * 用 mock 的 electron 拦截 require('electron')，直接对各后台模块的导出逻辑做单元级验证：
 *   - resource-optimizer: pruneOwnTemp 的清理规则、run 不抛错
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

// ---- 3) health-monitor: 配置 / 告警 / 冷却 / 崩溃上报 / start-stop ----
section('3) health-monitor 行为');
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

// ---- 4) 配置文件 jsonc 解析 ----
section('4) config/default.config.jsonc 解析');
const { parseJsonc } = require('../app/jsonc');
const realCfg = parseJsonc(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'default.config.jsonc'), 'utf8'));
check('smart.scene 已移除', realCfg.smart.scene === undefined);
check('smart.health.openToolUrl 指向 360 官网', realCfg.smart.health.openToolUrl === 'https://www.360.cn/');
check('smart.health.cooldownMs=600000', realCfg.smart.health.cooldownMs === 600000);

// ---- 5) health-monitor: silent 开关 ----
section('5) health-monitor.silent 开关');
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

// ---- 11) DeepSeek 对话（注入 fetch，不联网） ----
section('11) DeepSeek 对话与角色卡');
const { LlmChat, cleanReply, httpError, describeError } = require('../app/llm-chat');
const { CARDS, systemPrompt, cardSummary, clampToCard } = require('../app/character-cards');
const {
  estimateCostCny, isPeak, canChat, addUsage, normalizeUsage, summary: usageSummary, dayKey,
  availability, nextResetAt,
} = require('../app/chat-budget');
check('cleanReply 去掉加粗', cleanReply('**你好**') === '你好');
check('cleanReply 去掉首尾引号', cleanReply('"在的。"') === '在的。');
check('cleanReply 压成一行', cleanReply('第一行\n第二行') === '第一行 第二行');
check('cleanReply 超长截断到 80 字', cleanReply('啊'.repeat(200)).length <= 81);
check('httpError 401 → invalid-key', httpError(401) === 'invalid-key');
check('httpError 429 → rate-limit', httpError(429) === 'rate-limit');
check('httpError 500 → server-error', httpError(500) === 'server-error');
check('describeError 给中文原因', /API Key/.test(describeError('invalid-key')));

// 角色卡：三只齐全、各自不同、动态段可注入
check('三张角色卡齐全', ['yangbiao', 'lingyu', 'yunyi'].every((id) => !!CARDS[id]));
check('三只的说话上限不同（云逸最短）', CARDS.yunyi.speech.maxChars < CARDS.yangbiao.speech.maxChars &&
  CARDS.yangbiao.speech.maxChars <= CARDS.lingyu.speech.maxChars);
const pA = systemPrompt('yangbiao', { level: '亲近', address: '小伙伴', mood: 1, gapMinutes: 180, hour: 15, chats: 12 });
const pB = systemPrompt('lingyu', { level: '亲近', address: '小伙伴', mood: 1, gapMinutes: 180, hour: 15, chats: 12 });
const pC = systemPrompt('yunyi', { level: '亲近', address: '小伙伴', mood: -1, gapMinutes: 180, hour: 23, chats: 0 });
check('角色卡写入身份与外观', /阳飙/.test(pA) && /红蓝双色/.test(pA));
check('不同角色的 prompt 不串味', pA !== pB && /薄荷绿/.test(pB) && !/薄荷绿/.test(pA));
check('关系阶段写进 prompt', /亲近/.test(pA) && /小伙伴/.test(pA));
check('久别时长写进 prompt', /3 小时没见/.test(pA));
check('深夜提示只在夜间出现', /深夜/.test(pC) && !/深夜/.test(pA));
check('负数心情按角色卡演法走', /有点闷/.test(pC));
check('角色卡明确禁止自称 AI', /不要提 AI/.test(pA));
check('角色卡写明不会控制电脑', /不能打开网页/.test(pA));
check('clampToCard 按云逸 18 字收口', clampToCard('yunyi', '这句话明显超过了十八个字还在继续往下说').length <= 19);
check('clampToCard 短句原样返回', clampToCard('yunyi', '嗯。好。') === '嗯。好。');
const cardSum = cardSummary('lingyu');
check('cardSummary 只给展示字段', cardSum.name === '凌宇' && cardSum.species.includes('狐狸') && !('bond' in cardSum));

// 成本闸门：价格 / 峰谷 / 条数 / 预算 / 跨天
const offPeak = Date.parse('2026-11-28T11:00:00Z');   // 周六 19:00 北京时间
const peakMon = Date.parse('2026-11-30T01:30:00Z');   // 周一 09:30 北京时间
const noonMon = Date.parse('2026-11-30T04:30:00Z');   // 周一 12:30 北京时间
check('isPeak 周六晚 = 空闲', isPeak(offPeak) === false);
check('isPeak 周一 09:30 = 高峰', isPeak(peakMon) === true);
check('isPeak 周一 12:30 = 空闲', isPeak(noonMon) === false);
check('空闲价 1M 输入 + 1M 输出 = ¥5', estimateCostCny({ prompt_tokens: 1e6, completion_tokens: 1e6 }, 'deepseek-flash', offPeak).costCny === 5);
check('高峰同量 = ¥10', estimateCostCny({ prompt_tokens: 1e6, completion_tokens: 1e6 }, 'deepseek-flash', peakMon).costCny === 10);
check('缓存命中按 ¥0.02/M', estimateCostCny({ prompt_tokens: 1e6, prompt_cache_hit_tokens: 1e6 }, 'deepseek-flash', offPeak).costCny === 0.02);
check('v4-pro 单价更高', estimateCostCny({ prompt_tokens: 1e6, completion_tokens: 1e6 }, 'deepseek-v4-pro', offPeak).costCny === 18);
const budgetCfg = { dailyMessageLimit: 2, dailyBudgetCny: 1, minIntervalMs: 1200 };
const u0 = normalizeUsage(null, offPeak);
check('初始用量放行', canChat(u0, budgetCfg, offPeak).ok === true);
const uLimit = addUsage(u0, { messages: 2, costCny: 0.004 }, offPeak);
check('达到每日条数被拦', canChat(uLimit, budgetCfg, offPeak).reason === 'daily-limit');
const uBudget = addUsage(u0, { messages: 1, costCny: 1.1 }, offPeak);
check('达到每日预算被拦', canChat(uBudget, budgetCfg, offPeak).reason === 'daily-budget');
const uFast = addUsage(u0, { messages: 1, costCny: 0.002 }, offPeak);
check('间隔太短被拦', canChat(uFast, budgetCfg, offPeak + 1000).reason === 'too-fast');
check('间隔够了放行', canChat(uFast, budgetCfg, offPeak + 1300).ok === true);
check('跨天自动清零', normalizeUsage(uLimit, offPeak + 86400000).messages === 0);
check('用量摘要给 UI', usageSummary(uLimit, budgetCfg, offPeak).messages === 2 && usageSummary(uLimit, budgetCfg, offPeak).limit === 2);
check('dayKey 是本地自然日', /^\d{4}-\d{2}-\d{2}$/.test(dayKey(offPeak)));

// 入口闸门：到顶隐藏 / 零点恢复
check('未到顶时聊天入口可用', availability(u0, budgetCfg, offPeak).available === true);
check('到条数上限后入口隐藏', availability(uLimit, budgetCfg, offPeak).available === false &&
  availability(uLimit, budgetCfg, offPeak).reason === 'daily-limit');
check('到预算上限后入口隐藏', availability(uBudget, budgetCfg, offPeak).available === false &&
  availability(uBudget, budgetCfg, offPeak).reason === 'daily-budget');
const resetAt = nextResetAt(offPeak);
check('resetAt 是下一个本地零点', resetAt > offPeak && new Date(resetAt).getHours() === 0 &&
  new Date(resetAt).getMinutes() === 0);
check('零点后入口自动恢复', availability(uLimit, budgetCfg, resetAt + 1000).available === true);
// 边界：23:59:59 发布时 resetAt 必须落在次日零点；availability 永远不能返回 0/过期时间，
// 否则渲染端「available=false + resetAt=0」会把入口永久藏住（events.js 另有本地兜底）。
const nearMidnight = new Date(2026, 10, 28, 23, 59, 59, 400).getTime();
const nextMidnight = nextResetAt(nearMidnight);
check('23:59:59 的 resetAt 是次日零点', new Date(nextMidnight).getDate() === new Date(nearMidnight).getDate() + 1 &&
  new Date(nextMidnight).getHours() === 0 && new Date(nextMidnight).getMinutes() === 0);
check('availability 的 resetAt 始终在未来', availability(uLimit, budgetCfg, nearMidnight).resetAt > nearMidnight);
check('跨过 resetAt 一毫秒即放行', availability(uLimit, budgetCfg, nextMidnight + 1).available === true);

const llmNoKey = new LlmChat({ getApiKey: () => '' });
check('无 key 时 configured=false', llmNoKey.configured() === false);
check('无 key 直接返回 no-key', (await llmNoKey.reply('yangbiao', '在吗', {}, { source: 'chat' })).error === 'no-key');

let lastReq = null;
const okFetch = async (url, init) => {
  lastReq = { url, body: JSON.parse(init.body), auth: init.headers.authorization };
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      model: 'deepseek-flash',
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 400 },
      choices: [{ message: { content: '**在。**\n别吵。' } }],
    }),
  };
};
const llm = new LlmChat({
  getApiKey: () => 'sk-test-1234567890',
  fetch: okFetch,
  cfg: { historyTurns: 2 },
  now: () => offPeak,
});
const r1 = await llm.reply('yangbiao', '在吗', { name: '阳飙', level: '眼熟', address: '你', moodWord: '还行' }, { source: 'chat' });
check('成功回复被清洗成一句', r1.ok === true && r1.text === '在。 别吵。');
check('请求走 DeepSeek 端点', /api\.deepseek\.com/.test(lastReq.url));
check('请求带 Bearer key', lastReq.auth === 'Bearer sk-test-1234567890');
check('请求带角色 system prompt', lastReq.body.messages[0].role === 'system' && /阳飙/.test(lastReq.body.messages[0].content));
check('system prompt 用上完整角色卡', /红蓝双色/.test(lastReq.body.messages[0].content) && /语气示例/.test(lastReq.body.messages[0].content));
check('请求模型为 deepseek-flash', lastReq.body.model === 'deepseek-flash');
check('默认关闭思维链（省钱且快）', lastReq.body.thinking && lastReq.body.thinking.type === 'disabled');
check('输出上限压到 80 token', lastReq.body.max_tokens === 80);
check('按 usage 估算成本（空闲价）', r1.costCny > 0.0007 && r1.costCny < 0.0009 && r1.peak === false);

// 仅聊天硬约束：不传 source 一律拒绝
const llmOnly = new LlmChat({ getApiKey: () => 'sk-x', fetch: okFetch, now: () => offPeak });
check('非聊天来源拒绝调用 AI', (await llmOnly.reply('p', 'hi')).error === 'not-chat');
check('显式 chat 来源才放行', (await llmOnly.reply('p', 'hi', {}, { source: 'chat' })).ok === true);

// 输入截断：500 字只发 200 字
const llmTrim = new LlmChat({ getApiKey: () => 'sk-x', fetch: okFetch, cfg: { maxInputChars: 200 }, now: () => offPeak });
await llmTrim.reply('p', '字'.repeat(500), {}, { source: 'chat' });
const sentUser = lastReq.body.messages[lastReq.body.messages.length - 1];
check('超长输入按 maxInputChars 截断', sentUser.content.length === 200);

// 历史 TTL：隔太久自动忘掉上一段
let ttlClock = offPeak;
const llmTtl = new LlmChat({
  getApiKey: () => 'sk-x',
  fetch: okFetch,
  cfg: { historyTurns: 3, historyTtlMinutes: 1 },
  now: () => ttlClock,
});
await llmTtl.reply('p', '第一句', {}, { source: 'chat' });
check('首轮后历史有 2 条', llmTtl.history.get('p').length === 2);
ttlClock += 61000;
await llmTtl.reply('p', '第二句', {}, { source: 'chat' });
check('超过 TTL 清空旧上下文', llmTtl.history.get('p').length === 2);
ttlClock += 1000;
await llmTtl.reply('p', '第三句', {}, { source: 'chat' });
check('TTL 内继续累积', llmTtl.history.get('p').length === 4);

const llm401 = new LlmChat({
  getApiKey: () => 'sk-x',
  fetch: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
});
check('401 映射 invalid-key', (await llm401.reply('p', 'hi', {}, { source: 'chat' })).error === 'invalid-key');

const llmTimeout = new LlmChat({
  getApiKey: () => 'sk-x',
  fetch: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
});
check('中断映射 timeout', (await llmTimeout.reply('p', 'hi', {}, { source: 'chat' })).error === 'timeout');

const llmH = new LlmChat({ getApiKey: () => 'sk-x', fetch: okFetch, cfg: { historyTurns: 1 } });
await llmH.reply('p1', 'a', {}, { source: 'chat' });
await llmH.reply('p1', 'b', {}, { source: 'chat' });
await llmH.reply('p1', 'c', {}, { source: 'chat' });
check('历史按 historyTurns 裁剪', llmH.history.get('p1').length === 2);

check('config.chat.model=deepseek-flash（旧模型已下线）', rc2.chat && rc2.chat.model === 'deepseek-flash');
check('config.chat.thinking=false（默认关思维链）', rc2.chat && rc2.chat.thinking === false);
check('config.chat.onlyOnChat=true（仅聊天）', rc2.chat && rc2.chat.onlyOnChat === true);
check('config.chat.maxTokens=80', rc2.chat && rc2.chat.maxTokens === 80);
check('config.chat.historyTurns=3', rc2.chat && rc2.chat.historyTurns === 3);
check('config.chat.dailyMessageLimit=200', rc2.chat && rc2.chat.dailyMessageLimit === 200);
check('config.chat.dailyBudgetCny=1', rc2.chat && rc2.chat.dailyBudgetCny === 1);
check('config.chat.minIntervalMs=1200', rc2.chat && rc2.chat.minIntervalMs === 1200);
check('config.chat.endpoint 指向 deepseek', /api\.deepseek\.com/.test(rc2.chat.endpoint));

const ctxA = play.contextFor('a');
check('contextFor 带角色名', ctxA.name === '甲');
check('contextFor 带关系阶段', typeof ctxA.level === 'string' && ctxA.level.length > 0);
const ptsBefore = mem2.points('a');
play.noteChat('a');
check('noteChat 会涨积分', mem2.points('a') > ptsBefore);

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
