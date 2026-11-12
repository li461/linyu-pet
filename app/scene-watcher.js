'use strict';
/**
 * 阳飙 · 场景感知（场景感知回应，透明版）
 *
 * 设计原则（与需求对应的"合规等价实现"）：
 *   - 默认关闭：开关 `scene` 在 switches.js 里默认 false，绝不偷偷观察屏幕。
 *   - 可见：渲染端开启时显示「👁 观察中」角标，用户随时看得到它在看。
 *   - 数据默认不出本机：默认走本地启发式（只算缩略图的亮度/饱和/色相/变化，不联网、不上传）。
 *     只有用户在配置里显式填了 vision.endpoint + 自己的 key，才会把一张缩略图发往**该**端点——
 *     那是用户自己的模型服务，数据流向由用户掌控。
 *
 * 行为：每隔 intervalMs，对每张"在场且开了 scene 开关"的宠物，截一张小缩略图 →
 *   本地分析出一句吐槽/解说 → 通过 pet:scene-say 让宠物气泡+音效说出来（speak=true 时再加 TTS）。
 */

const fs = require('node:fs');
const { desktopCapturer } = require('electron');
const { parseJsonc } = require('./jsonc');

/** 默认配置（被配置文件 smart.scene 覆盖同名字段） */
const DEFAULT_CFG = {
  intervalMs: 60000,
  thumbnailW: 160,
  thumbnailH: 90,
  // 'heuristic' = 纯本地；'vision' = 把缩略图发往用户配置的视觉模型（需用户显式填写）
  mode: 'heuristic',
  // 是否用浏览器 TTS 把台词念出来（默认关：只弹气泡+合成音，避免突兀）
  speak: false,
  // 视觉模型（可选）：留空则用本地启发式。填了才会联网，且只发给 endpoint 这一个地址。
  vision: {
    endpoint: '',
    model: 'gpt-4o-mini',
    apiKey: '',
    prompt: '用一句话描述屏幕当前内容，中文，20字以内，不要标点。',
  },
  // 本地启发式的台词池（屏幕分析兜底 / 不联网时的全部来源）
  lines: [
    '唔，这一片的颜色挺安静的。',
    '你盯着的这个画面，我也能陪你看。',
    '屏幕亮着，我就知道你还在忙。',
    '这视角，看着像在看文档？',
    '我猜你这会儿正聚精会神呢。',
    '画面换了，你又切到别的事了？',
    '窗外的光打在屏幕上，有点好看。',
  ],
};

/** 兜底台词（配置 lines 为空时用） */
const FALLBACK_LINES = ['我在这儿陪你看屏幕呢。', '你忙你的，我看着就好。', '这屏幕，我也能看一会儿。'];

function pick(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)];
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 从一帧 RGBA 缓冲里算出：平均亮度、平均饱和度、平均色相、以及一张 32×18 的灰度小图（供变化检测）。
 * 步进取样，160×90 量级下开销极小。
 * @param {Buffer} buf RGBA
 * @param {number} w
 * @param {number} h
 * @returns {{brightness:number, saturation:number, hue:number, small:Float32Array}}
 */
function computeStats(buf, w, h) {
  const step = 4;
  let r = 0, g = 0, b = 0, n = 0;
  let satSum = 0;
  let vx = 0, vy = 0, vz = 0, hueN = 0; // 色相向量平均（避免红/紫边界跳变）
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const R = buf[i], G = buf[i + 1], B = buf[i + 2];
      r += R; g += G; b += B; n += 1;
      const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      satSum += mx === 0 ? 0 : (mx - mn) / mx;
      if (mx - mn > 24) {
        let hue = 0;
        const d = mx - mn;
        if (mx === R) hue = ((G - B) / d) % 6;
        else if (mx === G) hue = (B - R) / d + 2;
        else hue = (R - G) / d + 4;
        hue *= 60;
        if (hue < 0) hue += 360;
        const rad = (hue * Math.PI) / 180;
        vx += Math.cos(rad); vy += Math.cos(rad - 2.094); vz += Math.cos(rad + 2.094);
        hueN += 1;
      }
    }
  }
  if (n === 0) return { brightness: 0, saturation: 0, hue: 0, small: new Float32Array(0) };
  r /= n; g /= n; b /= n;
  const brightness = (r + g + b) / (3 * 255);
  const saturation = satSum / n;
  let hue = 0;
  if (hueN > 0) {
    vx /= hueN; vy /= hueN; vz /= hueN;
    hue = (Math.atan2(Math.sqrt(3) * (vy - vz), 2 * vx - vy - vz) * 180) / Math.PI;
    if (hue < 0) hue += 360;
  }
  // 灰度小图（32×18）用于相邻帧变化检测
  const SW = 32, SH = 18;
  const small = new Float32Array(SW * SH);
  const cnt = new Float32Array(SW * SH);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const gray = (buf[i] + buf[i + 1] + buf[i + 2]) / 3;
      const bx = Math.min(SW - 1, Math.floor((x / w) * SW));
      const by = Math.min(SH - 1, Math.floor((y / h) * SH));
      const idx = by * SW + bx;
      small[idx] += gray; cnt[idx] += 1;
    }
  }
  for (let k = 0; k < small.length; k += 1) small[k] = cnt[k] ? small[k] / cnt[k] / 255 : 0;
  return { brightness, saturation, hue, small };
}

/** 两张小图的平均逐像素差（0~1） */
function motionOf(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

/** 本地启发式：把画面统计 + 时段 拼成一句（不联网） */
function heuristicLine(stats, lines) {
  const hour = new Date().getHours();
  if (hour >= 23 || hour < 6) return pick(['这么晚了还亮着屏，早点休息呀。', '夜深了，我陪你再撑一会儿。']);
  if (stats.brightness < 0.12) return pick(['屏幕暗下来了，是熄灯了吗？', '好黑，你还在吗？']);
  if (stats.brightness > 0.9) return pick(['好亮，是不是开灯了？', '这画面亮得有点晃眼。']);
  if (stats.motion > 0.12) return pick(['你动作好快，在忙什么？', '动来动去的，看得我眼花。']);
  if (stats.saturation > 0.5) return pick(['这颜色好鲜艳，在看画吗？', '画面花花绿绿的，挺热闹。']);
  if (stats.hue >= 200 && stats.hue <= 260 && stats.saturation > 0.2)
    return pick(['蓝蓝的，像在看海？', '一片蓝，心情也静下来了。']);
  if (stats.hue >= 0 && stats.hue <= 40 && stats.saturation > 0.3)
    return pick(['暖暖的颜色，像傍晚的光。', '橙黄一片，有点温馨。']);
  if (stats.motion > 0.04) return pick(['安安静静的，挺好。', '你也没动，我也发会儿呆。']);
  return pick(lines);
}

/**
 * 可选视觉模型：把缩略图（JPEG base64）发往用户配置的 endpoint，取回一句描述。
 * 任何失败都返回 null（调用方回退到本地启发式）。绝不抛错、绝不重试。
 * @param {object} vision 配置段
 * @param {import('electron').nativeImage} img
 * @returns {Promise<string|null>}
 */
async function visionDescribe(vision, img) {
  try {
    const endpoint = String(vision && vision.endpoint || '').trim();
    if (!/^https?:\/\//.test(endpoint)) return null;
    const b64 = img.toJPEG ? img.toJPEG(60).toString('base64') : Buffer.from(img.toBitmap()).toString('base64');
    const dataUrl = 'data:image/jpeg;base64,' + b64;
    const body = {
      model: String(vision.model || 'gpt-4o-mini'),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: String(vision.prompt || '用一句话描述屏幕当前内容，中文，20字以内。') },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      max_tokens: 80,
    };
    const headers = { 'content-type': 'application/json' };
    if (vision.apiKey) headers.authorization = 'Bearer ' + String(vision.apiKey);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    clearTimeout(to);
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => null);
    if (!json) return null;
    const text =
      (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) ||
      json.content ||
      json.text ||
      '';
    return typeof text === 'string' ? text.trim().slice(0, 120) : null;
  } catch {
    return null;
  }
}

class SceneWatcher {
  /**
   * @param {object} deps
   * @param {import('electron').App} deps.app
   * @param {object} deps.helperApi 窗口层 API（visibilityMap / petIds / sendToPet）
   * @param {string} deps.configPath 用户配置文件路径（smart.scene 段在这里）
   * @param {(app:import('electron').App, petId:string)=>Record<string,boolean>} deps.readSwitches 读取有效开关
   */
  constructor(deps) {
    this.app = deps.app;
    this.helperApi = deps.helperApi;
    this.configPath = deps.configPath;
    this.readSwitches = deps.readSwitches || (() => ({}));
    this.capturing = false;
    this.prevSmall = null;
    this.timer = null;
    this.cfg = Object.assign({}, DEFAULT_CFG);
  }

  /** 读取并合并 smart.scene 配置（读不到就退回默认） */
  loadConfig() {
    let cfg = {};
    try {
      cfg = parseJsonc(fs.readFileSync(this.configPath, 'utf8')) || {};
    } catch {
      /* 配置损坏：用默认，不阻塞 */
    }
    const smart = (cfg && cfg.smart) || {};
    const sc = (smart && smart.scene) || {};
    this.cfg = Object.assign({}, DEFAULT_CFG, sc || {});
    if (this.cfg.vision && typeof this.cfg.vision === 'object') {
      this.cfg.vision = Object.assign({}, DEFAULT_CFG.vision, sc.vision || {});
    } else {
      this.cfg.vision = Object.assign({}, DEFAULT_CFG.vision);
    }
    return this.cfg;
  }

  start() {
    this.loadConfig();
    const iv = Math.max(15000, Number(this.cfg.intervalMs) || 60000);
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 当前在场且开启 scene 开关的宠物 */
  activeTargets() {
    if (!this.helperApi) return [];
    const vis = typeof this.helperApi.visibilityMap === 'function' ? this.helperApi.visibilityMap() : {};
    const ids = typeof this.helperApi.petIds === 'function' ? this.helperApi.petIds() : [];
    return ids.filter((id) => vis[id] !== false && this.readSwitches(this.app, id).scene === true);
  }

  async tick() {
    if (this.capturing) return; // 截屏较慢，上一轮没结束就跳过这一轮
    const cfg = this.loadConfig();
    const targets = this.activeTargets();
    if (targets.length === 0) return;
    this.capturing = true;
    try {
      const text = await this.analyze(cfg);
      if (!text) return;
      for (const id of targets) {
        if (typeof this.helperApi.sendToPet === 'function') {
          this.helperApi.sendToPet(id, 'pet:scene-say', { text, speak: !!cfg.speak });
        }
      }
    } catch {
      /* 截屏/分析失败：安静跳过，不影响桌宠其它功能 */
    } finally {
      this.capturing = false;
    }
  }

  /** 截一张缩略图并出一句；优先 vision（若配置），否则本地启发式 */
  async analyze(cfg) {
    let sources;
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Number(cfg.thumbnailW) || 160, height: Number(cfg.thumbnailH) || 90 },
      });
    } catch {
      return null;
    }
    const src = sources && sources[0];
    if (!src || !src.thumbnail) return null;
    const img = src.thumbnail;
    const buf = img.getBitmap();
    const size = img.getSize();
    if (!buf || !size || !size.width || !size.height) return null;
    const stats = computeStats(buf, size.width, size.height);
    const motion = motionOf(stats.small, this.prevSmall);
    this.prevSmall = stats.small;
    stats.motion = motion;

    if (cfg.mode === 'vision' && cfg.vision && cfg.vision.endpoint) {
      const vtext = await visionDescribe(cfg.vision, img);
      if (vtext) return vtext;
    }
    return heuristicLine(stats, Array.isArray(cfg.lines) ? cfg.lines : []);
  }
}

module.exports = { SceneWatcher };
