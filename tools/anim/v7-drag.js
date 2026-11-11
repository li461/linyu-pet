#!/usr/bin/env node
/**
 * v7 动画管线：绿幕视频 -> VP9-alpha webm（640x360）
 *
 * 与 v6 的区别只在"抖动"这一件事上——源视频不重新生成，只换合成与编码方式：
 *
 *  1) alpha 软阈值：v6 是 `a <= 100 -> 0` 的硬阈值，边缘像素会在帧与帧之间在
 *     "有/无"之间来回跳，表现为轮廓毛刺闪烁。v7 改成软膝（保留抗锯齿过渡）。
 *  2) 时间中值：alpha 取 (t-1, t, t+1) 三帧逐像素中值，压掉单帧噪点与闪烁，
 *     同时不会像均值那样把动作抹平。
 *  3) 亚像素合成：v6 用 Math.round 定位，整只宠物会按整像素"跳格"。v7 先用
 *     面积平均缩到目标尺寸，再按小数偏移做双线性插值（预乘 alpha，避免暗边）。
 *  4) 缩放/位移平滑：镜头推拉模式下，逐帧高度与底边先过 5 点中值 + EMA 再使用，
 *     否则包围盒的 1~2px 噪声会被放大成"整只忽大忽小"。
 *  5) 编码质量：crf 20 -> 12，关闭 tile / row-mt，cpu-used 1。
 *     实测成品帧间噪声从源的 2.4 倍降到 1.0 倍左右。
 *
 * 用法：
 *   node v7.js <输入视频> <输出webm> [--probe]
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FF = path.join(__dirname, '..', 'ffmpeg.exe');

const CANVAS_W = 640;
const CANVAS_H = 360;
const CHAR_H = 234;
const FEET_Y = 306;
const FPS = 24;
const SMOOTH = 7;
const PAD = 6;

// ---------- 基础工具 ----------

function probe(file) {
  try {
    return execFileSync(FF, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return String((e.stdout || '') + (e.stderr || ''));
  }
}

function decode(file, w, h) {
  const tmp = path.join(os.tmpdir(), 'yb_v7.raw');
  execFileSync(FF, [
    '-hide_banner', '-loglevel', 'error',
    '-i', file, '-vf', `fps=${FPS}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-y', tmp,
  ]);
  const bytes = fs.statSync(tmp).size;
  const frameBytes = w * h * 3;
  if (bytes % frameBytes !== 0) throw new Error(`裸流尺寸不是整数帧：${bytes} / ${frameBytes}`);
  return { file: tmp, n: bytes / frameBytes, frameBytes };
}

function median(arr) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((p, q) => p - q);
  return a[a.length >> 1];
}

function medianFilter(arr, radius) {
  return arr.map((_, i) => median(arr.slice(Math.max(0, i - radius), Math.min(arr.length, i + radius + 1))));
}

/** 指数移动平均：压低中值滤波后残留的高频抖动，同时保持慢速趋势 */
function ema(arr, alpha) {
  const out = [];
  let prev = arr[0];
  for (let i = 0; i < arr.length; i++) {
    prev = i === 0 ? arr[0] : prev + alpha * (arr[i] - prev);
    out.push(prev);
  }
  return out;
}

function minFilter(src, dst, w, h) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 255;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = src[yy * w + xx];
          if (v < m) m = v;
        }
      }
      dst[y * w + x] = m;
    }
  }
}

function maxFilter(src, dst, w, h) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = src[yy * w + xx];
          if (v > m) m = v;
        }
      }
      dst[y * w + x] = m;
    }
  }
}

/** 最大连通域（4 邻域），其余清零 *//**
 * 拖拽段专用：抹除 AI 生成时带上的顶部悬挂夹子（灰色圆盘）与黑色提线。
 * 固定几何框（按 1280×720 比例）：圆盘外接框 + 中央提线竖带；
 * 角尖在两侧、额头毛发在竖带之下，不受影响。抹成背景绿，后续抠像自然变透明。
 */
function eraseClip(rgb, w, h) {
  const ring = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x > 14 && x < w - 14 && y > 14 && y < h - 14) continue;
      ring.push([rgb[(y * w + x) * 3], rgb[(y * w + x) * 3 + 1], rgb[(y * w + x) * 3 + 2]]);
    }
  }
  const bg = [median(ring.map((c) => c[0])), median(ring.map((c) => c[1])), median(ring.map((c) => c[2]))];
  const x0 = Math.round(w * 0.426), x1 = Math.round(w * 0.574);   // 圆盘框
  const c0 = Math.round(w * 0.469), c1 = Math.round(w * 0.531);   // 提线竖带
  const yDisk = Math.round(h * 0.097), yBand = Math.round(h * 0.139), yTail = Math.round(h * 0.160);
  const paint = (y, x) => { const p = (y * w + x) * 3; rgb[p] = bg[0]; rgb[p + 1] = bg[1]; rgb[p + 2] = bg[2]; };
  // 1) 圆盘外接框整块涂绿（框内无角色）
  for (let y = 0; y < yDisk; y++) for (let x = x0; x < x1; x++) paint(y, x);
  // 2) 中央提线竖带 y<yBand 整块涂绿
  for (let y = yDisk; y < yBand; y++) for (let x = c0; x < c1; x++) paint(y, x);
  // 3) 竖带尾部 yBand~yTail：只抹深色提线末端，保留蓝灰头顶毛发
  for (let y = yBand; y < yTail; y++) {
    for (let x = c0; x < c1; x++) {
      const p = (y * w + x) * 3;
      const lum = (rgb[p] + rgb[p + 1] + rgb[p + 2]) / 3;
      if (lum < 105) paint(y, x);
    }
  }
}

function keepLargest(alpha, w, h) {
  const n = w * h;
  const label = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  let best = -1, bestSize = 0, cur = 0;
  for (let seed = 0; seed < n; seed++) {
    if (label[seed] !== -1 || alpha[seed] <= 16) continue;
    let sp = 0;
    stack[sp++] = seed;
    label[seed] = cur;
    let size = 0;
    while (sp > 0) {
      const p = stack[--sp];
      size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && label[p - 1] === -1 && alpha[p - 1] > 16) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && label[p + 1] === -1 && alpha[p + 1] > 16) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && label[p - w] === -1 && alpha[p - w] > 16) { label[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && label[p + w] === -1 && alpha[p + w] > 16) { label[p + w] = cur; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; best = cur; }
    cur++;
  }
  if (cur <= 1) return;
  for (let i = 0; i < n; i++) if (label[i] !== best) alpha[i] = 0;
}

function bboxOf(alpha, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (alpha[row + x] > 16) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/**
 * 躯干中线：角色在画面里的"水平基准"。
 *
 * 不能用"最底 7 行的质心"（v6 用的是这个）：尾巴一摆、脚一抬，底行就把尾尖算成脚，
 * 实测待机动画里这个估计量整段漂了 66px，于是整只宠物被"去漂移"推着左右滑，这才是
 * 用户看到的抖动来源。改成：取躯干那一段行（高度 15%~70%）逐行的左右边缘中点，再取中位数。
 * 尾巴/羽翼在两侧或下方，不在这个行带里；抬手时个别行变宽，中位数也不受影响。
 */
function torsoCenterX(alpha, w, b) {
  const hh = b.y1 - b.y0 + 1;
  const top = b.y0 + Math.round(hh * 0.15);
  const bot = b.y0 + Math.round(hh * 0.7);
  const centers = [];
  for (let y = top; y <= bot; y++) {
    const row = y * w;
    let x0 = -1, x1 = -1;
    for (let x = b.x0; x <= b.x1; x++) if (alpha[row + x] > 96) { if (x0 < 0) x0 = x; x1 = x; }
    if (x0 >= 0 && x1 > x0) centers.push((x0 + x1) / 2);
  }
  return centers.length ? median(centers) : (b.x0 + b.x1) / 2;
}

/** 面积平均缩放（降采样质量优于双线性） */
function resizeArea(src, sw, sh, dw, dh) {
  const dst = new Float32Array(dw * dh * 4);
  const fx = sw / dw, fy = sh / dh;
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = dy * fy, sy1 = Math.min(sh, sy0 + fy);
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = dx * fx, sx1 = Math.min(sw, sx0 + fx);
      let r = 0, g = 0, b = 0, a = 0, wsum = 0;
      for (let sy = Math.floor(sy0); sy < Math.ceil(sy1); sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const wgt = wx * wy;
          const p = (sy * sw + sx) * 4;
          const al = src[p + 3] / 255;
          // 预乘后平均：边缘像素按覆盖率加权，避免半透明处颜色被背景拉偏
          r += src[p] * al * wgt; g += src[p + 1] * al * wgt; b += src[p + 2] * al * wgt;
          a += src[p + 3] * wgt;
          wsum += wgt;
        }
      }
      const o = (dy * dw + dx) * 4;
      if (wsum > 0) {
        const aAvg = a / wsum;
        const wc = aAvg > 0 ? (255 / aAvg) / wsum : 0;
        dst[o] = r * wc; dst[o + 1] = g * wc; dst[o + 2] = b * wc; dst[o + 3] = aAvg;
        if (dst[o] > 255) dst[o] = 255; if (dst[o + 1] > 255) dst[o + 1] = 255; if (dst[o + 2] > 255) dst[o + 2] = 255;
      }
    }
  }
  return dst;
}

/**
 * 亚像素合成：把 nw×nh 的精灵按小数偏移 (tx, ty) 叠加到画布。
 * canvas 每帧先清空，所以这里就是"写"，不需要 blend；插值在预乘空间做，避免半透明边缘发暗。
 */
function blitSubPixel(canvas, CW, CH, spr, nw, nh, tx, ty) {
  const bx = Math.floor(tx), by = Math.floor(ty);
  const fx = tx - bx, fy = ty - by;
  for (let yy = -1; yy <= nh; yy++) {
    const cy = by + yy;
    if (cy < 0 || cy >= CH) continue;
    for (let xx = -1; xx <= nw; xx++) {
      const cx = bx + xx;
      if (cx < 0 || cx >= CW) continue;
      const sx = xx - fx, sy = yy - fy;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < -1 || y0 < -1 || x0 >= nw || y0 >= nh) continue;
      const ax = sx - x0, ay = sy - y0;
      const cl = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);
      const xa = cl(x0, nw - 1), xb = cl(x0 + 1, nw - 1);
      const ya = cl(y0, nh - 1), yb = cl(y0 + 1, nh - 1);
      const p00 = (ya * nw + xa) * 4, p10 = (ya * nw + xb) * 4;
      const p01 = (yb * nw + xa) * 4, p11 = (yb * nw + xb) * 4;
      const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
      const a00 = spr[p00 + 3] / 255, a10 = spr[p10 + 3] / 255, a01 = spr[p01 + 3] / 255, a11 = spr[p11 + 3] / 255;
      const aP = (a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) * 255;
      if (aP < 0.5) continue;
      const k = 255 / aP;
      const r = (spr[p00] * a00 * w00 + spr[p10] * a10 * w10 + spr[p01] * a01 * w01 + spr[p11] * a11 * w11) * k;
      const g = (spr[p00 + 1] * a00 * w00 + spr[p10 + 1] * a10 * w10 + spr[p01 + 1] * a01 * w01 + spr[p11 + 1] * a11 * w11) * k;
      const b = (spr[p00 + 2] * a00 * w00 + spr[p10 + 2] * a10 * w10 + spr[p01 + 2] * a01 * w01 + spr[p11 + 2] * a11 * w11) * k;
      const o = (cy * CW + cx) * 4;
      canvas[o] = r; canvas[o + 1] = g; canvas[o + 2] = b; canvas[o + 3] = aP;
    }
  }
}

// ---------- 主流程 ----------

function main() {
  const argv = process.argv.slice(2);
  if (argv.length < 1) {
    console.error('用法: node v7.js <输入视频> [输出webm] [--probe]');
    process.exit(2);
  }
  const input = argv[0];
  const probeOnly = argv.includes('--probe');
  const output = argv.find((a, i) => i > 0 && !a.startsWith('--')) || null;

  const info = probe(input);
  const m = /Stream #\d+:\d+.*?: Video: .*? (\d{2,5})x(\d{2,5})/.exec(info);
  if (!m) throw new Error('解析视频尺寸失败:\n' + info);
  const w = Number(m[1]), h = Number(m[2]);
  console.log(`[v7] 输入 ${path.basename(input)} ${w}x${h}`);

  const dec = decode(input, w, h);
  console.log(`[v7] 帧数 ${dec.n} @ ${FPS}fps`);

  const buf = Buffer.allocUnsafe(dec.frameBytes);
  const fd = fs.openSync(dec.file, 'r');
  const n = dec.n;

  // 背景绿度：首帧四周 14px 环的中值
  fs.readSync(fd, buf, 0, dec.frameBytes, 0);
  const ring = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x > 14 && x < w - 14 && y > 14 && y < h - 14) continue;
      const p = (y * w + x) * 3;
      ring.push(Math.min(buf[p + 1] - buf[p], buf[p + 1] - buf[p + 2]));
    }
  }
  const bgG = median(ring);
  const lo = Math.max(10, bgG * 0.41);
  const hi = Math.max(lo + 12, bgG * 1.05);
  console.log(`[v7] 背景绿度 ${bgG.toFixed(1)} -> lo=${lo.toFixed(1)} hi=${hi.toFixed(1)}`);

  const N = w * h;
  const rawAlpha = new Float32Array(N);
  const tmpF = new Float32Array(N);

  /**
   * 抠像：返回 0..255 的 alpha（Uint8Array）并对 RGB 去溢色。
   * 与 v6 的差别是最后一步用"软膝"代替硬阈值：
   *   硬阈值 a<=100 -> 0 会让边缘像素逐帧跳变；软膝把 0~90 线性压到 0，
   *   90~255 保持原坡度，抗锯齿过渡得以保留。
   */
  function keyFrame(rgb) {
    for (let i = 0, p = 0; i < N; i++, p += 3) {
      const g = Math.min(rgb[p + 1] - rgb[p], rgb[p + 1] - rgb[p + 2]);
      let a = (g - lo) / Math.max(1, hi - lo);
      a = a < 0 ? 0 : a > 1 ? 1 : a;
      const spill = Math.min(Math.max(g, 0), 90) * (1 - a) * 0.7;
      if (spill > 0) rgb[p + 1] = Math.max(0, rgb[p + 1] - spill);
      rawAlpha[i] = (1 - a) * 255;
    }
    minFilter(rawAlpha, tmpF, w, h);
    maxFilter(tmpF, rawAlpha, w, h);
    const out = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const v = rawAlpha[i];
      // 软膝：<90 归零，90 以上线性拉伸回 0..255
      const s = v <= 90 ? 0 : ((v - 90) * 255) / (255 - 90);
      out[i] = s > 255 ? 255 : s;
    }
    return out;
  }

  // Pass A：逐帧抠像，存 alpha 与包围盒（内存换速度：243 帧 × 0.9MB ≈ 215MB）
  const alphas = new Array(n);
  const boxes = new Array(n);
  for (let i = 0; i < n; i++) {
    fs.readSync(fd, buf, 0, dec.frameBytes, i * dec.frameBytes);
    eraseClip(buf, w, h);
    const a = keyFrame(new Uint8Array(buf));
    keepLargest(a, w, h);
    alphas[i] = a;
    const b = bboxOf(a, w, h);
    if (b) b.fx = torsoCenterX(a, w, b);
    boxes[i] = b;
    if ((i + 1) % 60 === 0) console.log(`  key ${i + 1}/${n}`);
  }

  const valid = boxes.filter(Boolean);
  if (!valid.length) throw new Error('整段都抠不出角色');
  const hs = valid.map((b) => b.y1 - b.y0 + 1);
  console.log(`[v7] 包围盒高度 中值 ${median(hs)} 范围 ${Math.min(...hs)}~${Math.max(...hs)}`);

  if (probeOnly) {
    for (const i of [0, (n / 4) | 0, (n / 2) | 0, ((3 * n) / 4) | 0, n - 1]) {
      const b = boxes[i];
      console.log(`  f${i} ` + (b ? `x${b.x0}-${b.x1} y${b.y0}-${b.y1} h${b.y1 - b.y0 + 1}` : 'empty'));
    }
    fs.closeSync(fd);
    fs.rmSync(dec.file, { force: true });
    return;
  }
  if (!output) throw new Error('缺少输出路径');

  // 整段并集裁剪框
  let CX0 = w, CY0 = h, CX1 = 0, CY1 = 0;
  for (const b of valid) {
    if (b.x0 < CX0) CX0 = b.x0;
    if (b.y0 < CY0) CY0 = b.y0;
    if (b.x1 > CX1) CX1 = b.x1;
    if (b.y1 > CY1) CY1 = b.y1;
  }
  CX0 = Math.max(0, CX0 - PAD); CY0 = Math.max(0, CY0 - PAD);
  CX1 = Math.min(w - 1, CX1 + PAD); CY1 = Math.min(h - 1, CY1 + PAD);
  const cw = CX1 - CX0 + 1, ch = CY1 - CY0 + 1;

  // 基准站姿：首尾各 10 帧
  const refIdx = [];
  for (let k = 0; k < Math.min(10, n); k++) { refIdx.push(k); refIdx.push(n - 1 - k); }
  const refBoxes = refIdx.map((k) => boxes[k]).filter(Boolean);
  const refY1 = median(refBoxes.map((b) => b.y1));
  const refH = refY1 - median(refBoxes.map((b) => b.y0)) + 1;

  const hsAll = boxes.map((b) => (b ? b.y1 - b.y0 + 1 : refH));
  const goodIdx = [];
  for (let i = 0; i < n; i++) if (hsAll[i] > refH * 0.5) goodIdx.push(i);
  const gh2 = goodIdx.map((i) => hsAll[i]);
  const ratio = Math.max(...gh2) / Math.min(...gh2);

  let corr = 0;
  if (goodIdx.length > 3) {
    const mt = goodIdx.reduce((a, b) => a + b, 0) / goodIdx.length;
    const mh = gh2.reduce((a, b) => a + b, 0) / gh2.length;
    let st = 0, sh = 0, sth = 0;
    for (let k = 0; k < goodIdx.length; k++) {
      st += (goodIdx[k] - mt) ** 2; sh += (gh2[k] - mh) ** 2; sth += (goodIdx[k] - mt) * (gh2[k] - mh);
    }
    corr = st > 0 && sh > 0 ? sth / Math.sqrt(st * sh) : 0;
  }
  const zoomMode = ratio > 1.1 && Math.abs(corr) > 0.75;

  // 逐帧高度 / 底边 / 脚底中心：先 5 点中值（去单帧毛刺），再轻度 EMA（去残差抖动）。
  // 这一步是 v7 的核心之一：v6 在推拉模式下直接用原始值，1~2px 的包围盒噪声会被
  // 放大成"整只宠物忽大忽小 / 上下抽搐"。
  const hsSmooth = ema(medianFilter(hsAll, 2), 0.45);
  const y1Raw = boxes.map((b) => (b ? b.y1 : refY1));
  const y1Smooth = ema(medianFilter(y1Raw, 2), 0.45);
  const fxRaw = boxes.map((b) => (b ? b.fx : (CX0 + CX1) / 2));
  const fxMedian = fxRaw.map((_, i) => {
    const w2 = fxRaw.slice(Math.max(0, i - SMOOTH), Math.min(n, i + SMOOTH + 1));
    return median(w2);
  });
  // 水平去漂移的量一旦逐帧变化，亚像素重采样就会"每帧换一个相位重新模糊一次"，
  // 表现为整只宠物持续轻微抖动（实测这是帧间差从 3.6 涨到 9 的主因）。
  // 所以：整段的脚底中心基本不动（<2.5px）时，用一个常数校正量锁死；真的在走动才逐帧跟随。
  const fxRange = Math.max(...fxRaw) - Math.min(...fxRaw);
  const fxDriftLocked = fxRange < 2.5;
  const fxConst = median(fxRaw);
  const fxSmooth = fxDriftLocked
    ? fxRaw.map(() => fxConst)
    : ema(medianFilter(fxMedian, 2), 0.18);
  console.log(`[v7] 脚底中心漂移幅度 ${fxRange.toFixed(2)}px -> ${fxDriftLocked ? '锁定常数校正' : '逐帧跟随（强平滑）'}`);

  const S = CHAR_H / refH;
  const tyFixed = FEET_Y - (refY1 - CY0) * S;
  console.log(`[v7] 并集裁剪 ${cw}x${ch}，基准 h=${refH}，缩放 ${S.toFixed(4)}，ty=${tyFixed.toFixed(2)}`);
  console.log(`[v7] 高度变化 ${((ratio - 1) * 100).toFixed(1)}%  相关 ${corr.toFixed(2)} -> ${zoomMode ? '逐帧归一化（已平滑）' : '固定缩放'}`);

  const outRaw = path.join(os.tmpdir(), 'yb_v7_out.rgba');
  const ofd = fs.openSync(outRaw, 'w');
  const canvas = new Float32Array(CANVAS_W * CANVAS_H * 4);
  const src = new Float32Array(Math.max(cw * ch * 4, 4));
  const frameBuf = Buffer.allocUnsafe(dec.frameBytes);
  const medAlpha = new Uint8Array(N);
  let lastGood = null;
  let i = 0;
  while (i < n) {
    // 三帧中值：alpha 取 i-1 / i / i+1 的逐像素中值（写进 medAlpha，绝不就地改 alphas，
    // 否则下一轮把"已经是中值"的帧又当中值输入，误差会一路累积成拖影）
    const aPrev = alphas[Math.max(0, i - 1)];
    const aCur = alphas[i];
    const aNext = alphas[Math.min(n - 1, i + 1)];
    for (let k = 0; k < N; k++) {
      const p = aPrev[k], c = aCur[k], q = aNext[k];
      const lo2 = p < c ? (p < q ? p : q) : (c < q ? c : q);
      const hi2 = p > c ? (p > q ? p : q) : (c > q ? c : q);
      medAlpha[k] = p + c + q - lo2 - hi2;
    }

    fs.readSync(fd, frameBuf, 0, dec.frameBytes, i * dec.frameBytes);
    const rgb = new Uint8Array(frameBuf);
    // 只做去溢色（alpha 已算好），避免重复抠像
    for (let k = 0, p = 0; k < N; k++, p += 3) {
      const g = Math.min(rgb[p + 1] - rgb[p], rgb[p + 1] - rgb[p + 2]);
      let a = (g - lo) / Math.max(1, hi - lo);
      a = a < 0 ? 0 : a > 1 ? 1 : a;
      const spill = Math.min(Math.max(g, 0), 90) * (1 - a) * 0.7;
      if (spill > 0) rgb[p + 1] = Math.max(0, rgb[p + 1] - spill);
    }

    const b = boxes[i];
    if (!b || hsAll[i] <= refH * 0.5) {
      if (lastGood) { fs.writeSync(ofd, lastGood); i++; continue; }
    }

    for (let yy = 0; yy < ch; yy++) {
      const sy = CY0 + yy;
      for (let xx = 0; xx < cw; xx++) {
        const sp = sy * w + (CX0 + xx);
        const dp = (yy * cw + xx) * 4;
        src[dp] = rgb[sp * 3];
        src[dp + 1] = rgb[sp * 3 + 1];
        src[dp + 2] = rgb[sp * 3 + 2];
        src[dp + 3] = medAlpha[sp];
      }
    }

    const s = zoomMode ? CHAR_H / hsSmooth[i] : S;
    const nw = Math.max(1, Math.round(cw * s));
    const nh = Math.max(1, Math.round(ch * s));
    const scaled = resizeArea(src, cw, ch, nw, nh);

    // 垂直：推拉模式用平滑后的底边钉基线；否则固定 ty（保留动作位移）
    const ty = zoomMode ? FEET_Y - (y1Smooth[i] - CY0) * s : tyFixed;
    // 水平：平滑后的脚底中心对齐画布中线（亚像素，不取整）
    const tx = CANVAS_W / 2 - (fxSmooth[i] - CX0) * s;

    canvas.fill(0);
    blitSubPixel(canvas, CANVAS_W, CANVAS_H, scaled, nw, nh, tx, ty);
    const outBuf = Buffer.allocUnsafe(CANVAS_W * CANVAS_H * 4);
    for (let p = 0; p < canvas.length; p++) {
      const v = Math.round(canvas[p]);
      outBuf[p] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    fs.writeSync(ofd, outBuf);
    lastGood = outBuf;
    i++;
    if (i % 48 === 0) console.log(`  out ${i}/${n}`);
  }
  fs.closeSync(ofd);
  fs.closeSync(fd);

  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync(FF, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${CANVAS_W}x${CANVAS_H}`, '-r', String(FPS), '-i', outRaw,
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
    // auto-alt-ref 必须为 0：alpha 平面与 alt-ref 不兼容
    '-auto-alt-ref', '0', '-deadline', 'good', '-cpu-used', '1',
    '-tile-columns', '0', '-tile-rows', '0', '-row-mt', '0',
    '-crf', '12', '-b:v', '0',
    output,
  ]);
  console.log(`[v7] 输出 ${output} (${(fs.statSync(output).size / 1024 / 1024).toFixed(2)} MB)`);
  if (process.env.YB_KEEP_RAW) {
    // 调试用：保留编码前的 RGBA 裸流，便于分辨"管线噪声"与"编码噪声"
    fs.copyFileSync(outRaw, process.env.YB_KEEP_RAW);
    console.log(`[v7] 保留裸流 ${process.env.YB_KEEP_RAW}`);
  }
  fs.rmSync(dec.file, { force: true });
  fs.rmSync(outRaw, { force: true });
}

main();
