'use strict';
/**
 * 阳飙 · 场景感知 v2（轻量状态感知 + 可选内容识别，透明版）
 *
 * 为什么重写 v1：
 *   v1 每 intervalMs 用 desktopCapturer 抓一次整屏缩略图（Windows 上是实打实的 DXGI/GDI
 *   抓帧 + 位图分配 + Electron 跨进程拷贝），再从亮度/饱和度随机挑一句「颜色挺安静的」。
 *   结果就是：卡、占资源，而且说出来的话没有任何信息量 —— 用户既不知道它看了什么，
 *   也得不到任何有用的东西。
 *
 * v2 的原则：
 *   1) 默认零截屏。常驻只剩一个 30s 定时器，循环体只调用
 *      powerMonitor.getSystemIdleTime()（读系统空闲计数器）+ 几次整数比较。
 *      无位图、无 GPU、无网络、无截图、无图像运算。
 *   2) 配置只读一次（fs.watch 变更才重读 + 去抖），不再每轮读盘 parseJsonc。
 *   3) 事件驱动，不再按周期唠叨：只在状态跃迁 / 达到阈值时开口，且全局带冷却、
 *      同类事件按段去重。
 *   4) 说有用的话：离开多久、连续坐了多久、现在几点、刚解锁/刚唤醒 —— 都是具体信息，
 *      不是随机废话。台词可用 smart.scene.linesByScene 覆盖，支持 {min}/{hh}/{mm} 变量。
 *   5) 想让它真的「看懂屏幕」：把 contentAware 置 true（可选，默认关）。即便开启，
 *      也只在 contentIntervalMs（默认 10 分钟）到了才截一张 96×54 小图做本地内容分类，
 *      且只在「画面类别发生变化」时开口；配了 vision.endpoint 才会把这张小图发给
 *      用户自己的模型服务。
 *   6) 透明：scene 开关默认关，开启时屏角显示「👁 状态感知」；默认不联网、不上传、
 *      不把屏幕内容写盘。任何异常静默跳过，不弹窗、不打断桌宠其它功能。
 *
 * 红线不变：不挂内核钩子、不读取其它进程内存、不静默安装任何软件、不动系统盘。
 */

const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
const { parseJsonc } = require('./jsonc');

/** 默认配置（被 smart.scene 覆盖同名字段） */
const DEFAULT_CFG = {
  // 状态轮询间隔：只是读一次系统空闲计数器，成本可忽略
  pollMs: 30000,
  // 多久没操作算「暂时没在用」/「离开」
  idleMs: 120000,
  awayMs: 600000,
  // 连续工作多久提醒一次（默认 50 分钟）
  workBreakMs: 3000000,
  // 两句话之间的最小间隔，避免连续事件刷屏
  cooldownMs: 300000,
  // 深夜时段（含头不含尾）
  nightStartHour: 23,
  nightEndHour: 6,
  // 是否允许截屏识别屏幕内容。默认 false —— 这是 v1 卡顿的根源，默认彻底不碰
  contentAware: false,
  // contentAware=true 时，最长多久截一次
  contentIntervalMs: 600000,
  thumbnailW: 96,
  thumbnailH: 54,
  // 'heuristic' = 纯本地；'vision' = 内容识别时把小图发给下方 endpoint
  mode: 'heuristic',
  speak: false,
  vision: {
    endpoint: '',
    model: 'gpt-4o-mini',
    apiKey: '',
    prompt: '用一句话描述屏幕当前内容，中文，20字以内，不要标点。',
  },
  // 兜底台词池（保留 7 条，兼容旧配置 / 用户自定义）
  lines: [
    '我在呢，你忙你的。',
    '有事儿就点我一下。',
    '屏幕还亮着，我陪你。',
    '这会儿安静，我也发会儿呆。',
    '不用管我，我看着就好。',
    '你忙完记得伸个懒腰。',
    '我在这儿，随时都在。',
  ],
  // 按场景覆盖台词：{ "longWork": ["已经坐了 {min} 分钟啦"], ... }
  linesByScene: {},
};

/** 内建台词：按事件分类，句句带信息，不随机拼废话 */
const BUILTIN_LINES = {
  back: ['你离开了 {min} 分钟，回来啦。', '刚才那 {min} 分钟我替你守着屏幕呢。'],
  backLate: ['这么晚才回来，先喝口水歇歇吧。', '夜深了还回来，别熬太久呀。'],
  longWork: ['已经连续坐了 {min} 分钟了，起来走两步吧。', '{min} 分钟没挪窝了，肩膀该松一松啦。'],
  lateNight: ['都 {hh}:{mm} 了，还不睡？', '夜里 {hh} 点多了，屏幕我先替你守着。'],
  unlock: ['解锁啦，我在这儿等你呢。'],
  resume: ['刚唤醒？我也缓过来了。'],
  contentCode: ['暗色编辑器里密密麻麻的，又在写代码吧。'],
  contentDoc: ['满屏的字，在读文档吗？'],
  contentVideo: ['画面动得挺欢，在看视频？'],
  contentImage: ['颜色挺丰富，在看图？'],
  contentDark: ['屏幕暗下来了，是熄灯了吗？'],
  contentOther: ['画面换了，切到别的事了？'],
};

const CONTENT_LINE_KIND = {
  code: 'contentCode', doc: 'contentDoc', video: 'contentVideo',
  image: 'contentImage', dark: 'contentDark', other: 'contentOther',
};

function clamp(n, lo, hi) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

function pick(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return '';
  return arr[Math.floor(Math.random() * arr.length)];
}

function render(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
}

/** 取一句台词：用户配置 > 内建分类台词 > 兜底池（仅当分类缺失时） */
function lineFor(cfg, kind, vars) {
  const custom = cfg && cfg.linesByScene && cfg.linesByScene[kind];
  const pool = Array.isArray(custom) && custom.length ? custom : BUILTIN_LINES[kind];
  const tpl = pick(pool);
  if (!tpl) return pick((cfg && cfg.lines) || []);
  return render(tpl, vars || {});
}

/**
 * 一帧 RGBA 的轻量统计：亮度/饱和度/平均色相/边缘密度/暗部占比 + 32×18 灰度小图（变化检测）。
 * 只在 contentAware=true 时调用，且输入只有 96×54 量级（约 5 千像素），开销可忽略。
 */
function computeStats(buf, w, h) {
  const step = 2;
  let r = 0, g = 0, b = 0, n = 0, satSum = 0, darkN = 0;
  let vx = 0, vy = 0, vz = 0, hueN = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const R = buf[i], G = buf[i + 1], B = buf[i + 2];
      r += R; g += G; b += B; n += 1;
      const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      satSum += mx === 0 ? 0 : (mx - mn) / mx;
      if ((R + G + B) / 3 < 40) darkN += 1;
      if (mx - mn > 24) {
        const d = mx - mn;
        let hue = mx === R ? ((G - B) / d) % 6 : mx === G ? (B - R) / d + 2 : (R - G) / d + 4;
        hue *= 60;
        if (hue < 0) hue += 360;
        const rad = (hue * Math.PI) / 180;
        vx += Math.cos(rad); vy += Math.cos(rad - 2.094); vz += Math.cos(rad + 2.094);
        hueN += 1;
      }
    }
  }
  if (n === 0) return { brightness: 0, saturation: 0, hue: 0, edge: 0, darkRatio: 0, small: new Float32Array(0) };
  const brightness = (r + g + b) / (3 * 255 * n);
  const saturation = satSum / n;
  let hue = 0;
  if (hueN > 0) {
    vx /= hueN; vy /= hueN; vz /= hueN;
    hue = (Math.atan2(Math.sqrt(3) * (vy - vz), 2 * vx - vy - vz) * 180) / Math.PI;
    if (hue < 0) hue += 360;
  }
  const SW = 32, SH = 18;
  const small = new Float32Array(SW * SH);
  const cnt = new Float32Array(SW * SH);
  let edgeSum = 0, edgeN = 0;
  for (let y = 0; y < h; y += 1) {
    let prevGray = -1;
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const gray = (buf[i] + buf[i + 1] + buf[i + 2]) / 3;
      if (prevGray >= 0) { edgeSum += Math.abs(gray - prevGray) / 255; edgeN += 1; }
      prevGray = gray;
      const bx = Math.min(SW - 1, Math.floor((x / w) * SW));
      const by = Math.min(SH - 1, Math.floor((y / h) * SH));
      const idx = by * SW + bx;
      small[idx] += gray; cnt[idx] += 1;
    }
  }
  for (let k = 0; k < small.length; k += 1) small[k] = cnt[k] ? small[k] / cnt[k] / 255 : 0;
  return {
    brightness, saturation, hue,
    edge: edgeN ? edgeSum / edgeN : 0,
    darkRatio: darkN / n,
    small,
  };
}

function motionOf(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

/** 本地内容分类：不联网、不 OCR、不存图，只靠几个统计量粗分 */
function classify(s) {
  if (!s) return 'other';
  if (s.brightness < 0.08 || s.darkRatio > 0.9) return 'dark';
  if (s.motion > 0.10 && s.saturation > 0.30) return 'video';
  if (s.edge > 0.14 && s.saturation < 0.38) return s.brightness > 0.45 ? 'doc' : 'code';
  if (s.saturation > 0.45) return 'image';
  return 'other';
}

/**
 * 可选视觉模型：把小图（JPEG base64）发往用户自己配置的 endpoint。
 * 任何失败都返回 null，绝不抛错、绝不重试、绝不写盘。
 */
async function visionDescribe(vision, img) {
  try {
    const endpoint = String((vision && vision.endpoint) || '').trim();
    if (!/^https?:\/\//.test(endpoint)) return null;
    const b64 = img.toJPEG ? img.toJPEG(60).toString('base64') : Buffer.from(img.toBitmap()).toString('base64');
    const body = {
      model: String(vision.model || 'gpt-4o-mini'),
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: String(vision.prompt || '用一句话描述屏幕当前内容，中文，20字以内。') },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } },
        ],
      }],
      max_tokens: 80,
    };
    const headers = { 'content-type': 'application/json' };
    if (vision.apiKey) headers.authorization = 'Bearer ' + String(vision.apiKey);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 10000);
    let resp;
    try {
      resp = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    } finally {
      clearTimeout(to);
    }
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => null);
    if (!json) return null;
    const text = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) ||
      json.content || json.text || '';
    return typeof text === 'string' ? text.trim().slice(0, 120) : null;
  } catch {
    return null;
  }
}

class SceneWatcher {
  /**
   * @param {object} deps
   * @param {import('electron').App} deps.app
   * @param {object} deps.helperApi visibilityMap / petIds / sendToPet
   * @param {string} deps.configPath 用户配置文件路径
   * @param {(app, petId)=>Record<string,boolean>} deps.readSwitches
   * @param {()=>number} [deps.now] 可注入时钟（自测用）
   * @param {object} [deps.powerMonitor] 可注入（自测用）
   * @param {object} [deps.desktopCapturer] 可注入（自测用）
   */
  constructor(deps) {
    this.app = deps.app;
    this.helperApi = deps.helperApi;
    this.configPath = deps.configPath;
    this.readSwitches = deps.readSwitches || (() => ({}));
    // 说的每一句都告知宿主，让碎碎念避开刚说过的内容（避免两个通道撞话）
    this.onSay = typeof deps.onSay === 'function' ? deps.onSay : null;
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this.power = deps.powerMonitor || (electron && electron.powerMonitor) || null;
    this.capturer = deps.desktopCapturer || (electron && electron.desktopCapturer) || null;

    this.cfg = Object.assign({}, DEFAULT_CFG, { vision: Object.assign({}, DEFAULT_CFG.vision), lines: DEFAULT_CFG.lines.slice() });
    this.timer = null;
    this.watcher = null;
    this.cfgTimer = null;
    this.boundEvents = [];

    const t0 = this.now();
    this.state = 'active';           // active | idle | away
    this.activeSince = t0;           // 本段连续工作的起点
    this.lastActiveAt = t0;          // 最后一次「在用」的时刻
    this.lastSayAt = 0;
    this.lastContentAt = 0;
    this.contentKind = '';
    this.nightKey = '';
    this.breakKey = '';
    this.locked = false;
    this.suspended = false;
    this.capturing = false;
    this.prevSmall = null;
  }

  /** 读取并合并 smart.scene；读不到 / 配置损坏都用默认值，绝不阻塞 */
  loadConfig() {
    let cfg = {};
    try {
      cfg = parseJsonc(fs.readFileSync(this.configPath, 'utf8')) || {};
    } catch {
      /* 静默：用默认 */
    }
    const sc = (cfg && cfg.smart && cfg.smart.scene) || {};
    this.cfg = Object.assign({}, DEFAULT_CFG, sc || {});
    this.cfg.vision = Object.assign({}, DEFAULT_CFG.vision, (sc && sc.vision) || {});
    if (!Array.isArray(this.cfg.lines) || this.cfg.lines.length === 0) this.cfg.lines = DEFAULT_CFG.lines.slice();
    if (!this.cfg.linesByScene || typeof this.cfg.linesByScene !== 'object') this.cfg.linesByScene = {};
    return this.cfg;
  }

  /** 配置文件变更才重读（去抖），不再每轮读盘 */
  watchConfig() {
    try {
      this.watcher = fs.watch(this.configPath, { persistent: false }, () => {
        if (this.cfgTimer) clearTimeout(this.cfgTimer);
        this.cfgTimer = setTimeout(() => { try { this.loadConfig(); } catch { /* 静默 */ } }, 400);
        if (this.cfgTimer.unref) this.cfgTimer.unref();
      });
    } catch {
      this.watcher = null;
    }
  }

  /** 锁屏 / 休眠事件（Electron 内置，纯事件，无轮询） */
  registerPowerEvents() {
    const pm = this.power;
    if (!pm || typeof pm.on !== 'function') return;
    const on = (ev, fn) => {
      try { pm.on(ev, fn); this.boundEvents.push([ev, fn]); } catch { /* 平台不支持就跳过 */ }
    };
    on('lock-screen', () => { this.locked = true; });
    on('unlock-screen', () => {
      this.locked = false;
      this.activeSince = this.now();
      this.breakKey = '';
      this.say('unlock');
    });
    on('suspend', () => { this.suspended = true; });
    on('resume', () => {
      this.suspended = false;
      this.activeSince = this.now();
      this.breakKey = '';
      this.say('resume');
    });
  }

  start() {
    this.loadConfig();
    this.watchConfig();
    this.registerPowerEvents();
    const iv = clamp(this.cfg.pollMs, 5000, 300000);
    this.timer = setInterval(() => { try { this.tick(); } catch { /* 静默 */ } }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.cfgTimer) clearTimeout(this.cfgTimer);
    this.cfgTimer = null;
    if (this.watcher) { try { this.watcher.close(); } catch { /* 静默 */ } }
    this.watcher = null;
    if (this.power && typeof this.power.removeListener === 'function') {
      for (const [ev, fn] of this.boundEvents) {
        try { this.power.removeListener(ev, fn); } catch { /* 静默 */ }
      }
    }
    this.boundEvents = [];
  }

  /** 当前在场且开启 scene 开关的宠物 */
  activeTargets() {
    if (!this.helperApi) return [];
    const vis = typeof this.helperApi.visibilityMap === 'function' ? this.helperApi.visibilityMap() : {};
    const ids = typeof this.helperApi.petIds === 'function' ? this.helperApi.petIds() : [];
    return ids.filter((id) => vis[id] !== false && this.readSwitches(this.app, id).scene === true);
  }

  /** 系统空闲毫秒数；拿不到就当作「正在用」（不误报离开） */
  idleMs() {
    const pm = this.power;
    if (!pm || typeof pm.getSystemIdleTime !== 'function') return 0;
    try {
      const s = Number(pm.getSystemIdleTime());
      return Number.isFinite(s) && s >= 0 ? s * 1000 : 0;
    } catch {
      return 0;
    }
  }

  isNight(now) {
    const h = new Date(now).getHours();
    const s = clamp(this.cfg.nightStartHour, 0, 24);
    const e = clamp(this.cfg.nightEndHour, 0, 24);
    return s <= e ? h >= s && h < e : h >= s || h < e;
  }

  hhmm(now) {
    const d = new Date(now);
    return { hh: String(d.getHours()).padStart(2, '0'), mm: String(d.getMinutes()).padStart(2, '0') };
  }

  /** 投递一句（带全局冷却）；返回是否真的说了 */
  sayRaw(text, targets) {
    const list = targets && targets.length ? targets : this.activeTargets();
    if (!list.length || !text) return false;
    const now = this.now();
    if (now - this.lastSayAt < clamp(this.cfg.cooldownMs, 0, 86400000)) return false;
    for (const id of list) {
      try {
        if (typeof this.helperApi.sendToPet === 'function') {
          this.helperApi.sendToPet(id, 'pet:scene-say', { text, speak: !!this.cfg.speak, petId: id });
        }
      } catch { /* 单只失败不影响其它 */ }
    }
    this.lastSayAt = now;
    if (this.onSay) {
      try { this.onSay(text, list); } catch { /* 宿主不在/重载中：不影响说话本身 */ }
    }
    return true;
  }

  say(kind, vars, targets) {
    return this.sayRaw(lineFor(this.cfg, kind, vars || {}), targets);
  }

  /**
   * 一轮状态检查。只有：读一次系统空闲计数 + 一次开关表 + 几次整数比较。
   * 默认不截屏、不解码、不联网、不读配置文件。
   */
  tick() {
    if (this.locked || this.suspended) return;
    const now = this.now();
    const cfg = this.cfg;
    // 全隐藏时连开关表都不必读：省掉每 30s 一次的 state.json 磁盘读。
    // 空表按「全部可见」处理（与 host 的可见性快照语义一致），不会误停。
    const vis0 = this.helperApi && typeof this.helperApi.visibilityMap === 'function'
      ? this.helperApi.visibilityMap() : {};
    const visVals = Object.values(vis0);
    if (visVals.length > 0 && visVals.every((v) => v === false)) return;
    const targets = this.activeTargets();
    if (!targets.length) return;
    const idle = this.idleMs();
    const wasAway = this.state === 'away';

    if (idle < clamp(cfg.idleMs, 1000, 3600000)) {
      if (wasAway) {
        const min = Math.max(1, Math.round((now - this.lastActiveAt) / 60000));
        this.say(this.isNight(now) ? 'backLate' : 'back', { min }, targets);
        this.activeSince = now;
        this.breakKey = '';
      }
      this.state = 'active';
      this.lastActiveAt = now;

      // 久坐：按「本段连续工作」计时，一段只提醒一次
      const workMs = now - this.activeSince;
      if (workMs >= clamp(cfg.workBreakMs, 60000, 86400000) && this.breakKey !== String(this.activeSince)) {
        if (this.say('longWork', { min: Math.floor(workMs / 60000) }, targets)) {
          this.breakKey = String(this.activeSince);
        }
      }

      // 深夜：每个自然日只提醒一次
      if (this.isNight(now)) {
        const key = new Date(now).toDateString();
        if (this.nightKey !== key && this.say('lateNight', this.hhmm(now), targets)) this.nightKey = key;
      }

      // 可选内容识别：默认根本不走这里
      if (cfg.contentAware === true && !this.capturing &&
          now - this.lastContentAt >= clamp(cfg.contentIntervalMs, 60000, 86400000)) {
        this.lastContentAt = now;
        this.captureAndSay(cfg, targets).catch(() => { /* 静默 */ });
      }
    } else {
      this.state = idle >= clamp(cfg.awayMs, 60000, 86400000) ? 'away' : 'idle';
      if (this.state === 'away') {
        // 真离开过：重置久坐段，回来时说「离开了 N 分钟」
        this.activeSince = now;
        this.breakKey = '';
      }
    }
  }

  /** 可选：截一张 96×54 小图 → 本地分类 / 用户自己的视觉模型 → 只在类别变化时开口 */
  async captureAndSay(cfg, targets) {
    if (this.capturing) return;
    this.capturing = true;
    try {
      const cap = this.capturer;
      if (!cap || typeof cap.getSources !== 'function') return;
      const sources = await cap.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: clamp(cfg.thumbnailW, 32, 320),
          height: clamp(cfg.thumbnailH, 18, 180),
        },
      });
      const src = sources && sources[0];
      if (!src || !src.thumbnail) return;
      const img = src.thumbnail;
      const buf = typeof img.getBitmap === 'function' ? img.getBitmap() : null;
      const size = typeof img.getSize === 'function' ? img.getSize() : null;
      if (!buf || !size || !size.width || !size.height) return;
      const stats = computeStats(buf, size.width, size.height);
      stats.motion = motionOf(stats.small, this.prevSmall);
      this.prevSmall = stats.small;

      let text = '';
      if (cfg.mode === 'vision' && cfg.vision && cfg.vision.endpoint) {
        text = (await visionDescribe(cfg.vision, img)) || '';
      }
      if (!text) {
        const kind = classify(stats);
        if (kind === this.contentKind) return; // 画面类别没变，别反复念叨
        this.contentKind = kind;
        text = lineFor(cfg, CONTENT_LINE_KIND[kind] || 'contentOther', {});
      }
      if (text) this.sayRaw(text, targets);
    } catch {
      /* 截屏 / 网络失败：安静跳过，绝不弹窗 */
    } finally {
      this.capturing = false;
    }
  }
}

module.exports = { SceneWatcher, computeStats, motionOf, classify, lineFor };
