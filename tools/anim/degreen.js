#!/usr/bin/env node
/**
 * ============================================================================
 * 抠绿幕去绿点 —— v7 管线的后处理增强
 * ============================================================================
 *
 * 【解决什么问题】
 * v7.js 把绿幕 mp4 抠成 VP9-alpha webm，但成品角色边缘常留一圈黄绿/暗绿的
 * 「绿点点」。两个原因叠加：
 *
 *  1) v7 的去溢色公式  spill = min(max(g,0),90) * (1-a) * 0.7  只在"像背景"
 *     的像素上生效；角色边缘那些 alpha 已很高、却仍带绿调的像素，spill 被
 *     乘没了，绿色原样留在可见画面上。
 *  2) 更根本的：透明区（alpha=0）的 RGB 仍是绿幕色。VP9 用 yuv420p（4:2:0
 *     色度下采样），一个 2x2 色度块里只要混进透明区的绿色，解码后就会渗到
 *     相邻的可见边缘像素上。光改去溢色压不住，必须让透明区不再是绿色。
 *
 * 【本脚本做法】
 * 复用 v7.js 生成「编码前的 640x360 RGBA 裸流」（它自带 YB_KEEP_RAW 钩子），
 * 在编码之前对裸流逐帧做两件事，再用与 v7 相同的参数编码成 webm：
 *
 *  A. 压绿偏：G = min(G, max(R,B) + allow)。对**所有**像素生效（含透明区），
 *     任何偏绿像素都被中和。allow 默认 8，留一点余量避免误伤黄/青色装饰。
 *  B. 颜色外扩（bleed）：把实心角色像素的颜色写给相邻的半透明/透明像素
 *     （只改 RGB，绝不动 alpha）。这样色度块里全是角色色，不再有绿色可渗。
 *     bleed 默认 1 层，可加到 2。
 *
 * 关键点：全程不改 alpha 平面，所以透明范围、边缘抗锯齿、动作位移全部保持
 * 与 v7 完全一致；只把颜色里多余的绿分量拿掉。
 *
 * 【用法】
 *   # 单段
 *   node tools/anim/degreen.js <绿幕mp4> <输出webm> [--allow=8] [--bleed=1]
 *
 *   # 批量：把 inDir 里所有 mp4 转成同名 webm 写入 outDir（串行，v7 用固定临时文件名）
 *   node tools/anim/degreen.js --batch <inDir> <outDir> [--allow=8] [--bleed=1]
 *
 *   # 拖拽段若源画面顶部带夹子/提线，加 --erase-clip 走 v7-drag.js（会抹掉那块）
 *   node tools/anim/degreen.js in.mp4 out.webm --erase-clip
 *
 * 【依赖】tools/ffmpeg.exe（项目自带），node。
 * 【注意】v7.js 内部用固定的临时文件名，批量/多进程必须串行，不要并发跑。
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FF = path.join(__dirname, '..', 'ffmpeg.exe');
const V7 = path.join(__dirname, 'v7.js');
const V7_DRAG = path.join(__dirname, 'v7-drag.js');

const W = 640;
const H = 360;
const FPS = 24;
const FRAME_BYTES = W * H * 4;
const NPIX = W * H;

// ------------------------------------------------------------------ 参数

function parseArgs(argv) {
  const o = { allow: 8, bleed: 1, eraseClip: false, batch: false, positional: [] };
  for (const a of argv) {
    if (a === '--erase-clip') o.eraseClip = true;
    else if (a === '--batch') o.batch = true;
    else if (a.startsWith('--allow=')) o.allow = Math.max(0, Number(a.slice(8)) || 0);
    else if (a.startsWith('--bleed=')) o.bleed = Math.max(0, Math.min(4, Number(a.slice(8)) || 0));
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else o.positional.push(a);
  }
  return o;
}

// ------------------------------------------------------- 单帧去绿（核心算法）

/**
 * 就地处理一帧 RGBA。返回本帧被压掉绿偏的像素数（用于效果统计）。
 *
 * @param {Buffer} buf 长度 = 640*360*4 的 RGBA 裸帧
 * @param {number} allow 允许保留的绿偏量
 * @param {number} bleedPasses 颜色外扩层数（0 = 不做）
 */
function degreenFrame(buf, allow, bleedPasses) {
  let green = 0;

  // A. 全局压绿偏：G 不得高于 max(R,B)+allow。含透明区——这是防色度渗色的关键。
  for (let p = 0; p < buf.length; p += 4) {
    const r = buf[p];
    const g = buf[p + 1];
    const b = buf[p + 2];
    const cap = (r > b ? r : b) + allow;
    if (g > cap) {
      buf[p + 1] = cap > 255 ? 255 : cap;
      green++;
    }
  }

  // B. 颜色外扩：实心像素 → 相邻非实心像素，只写 RGB。
  //    第 2 轮起把上轮新填的像素也当种子，向外再扩 1px。
  if (bleedPasses > 0) {
    let seed = new Uint8Array(NPIX);
    for (let i = 0; i < NPIX; i++) if (buf[i * 4 + 3] >= 200) seed[i] = 1;

    for (let pass = 0; pass < bleedPasses; pass++) {
      const src = Buffer.from(buf);
      const next = new Uint8Array(NPIX);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const si = y * W + x;
          if (!seed[si]) continue;
          const sp = si * 4;
          const r = src[sp];
          const g = src[sp + 1];
          const b = src[sp + 2];
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= H) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx < 0 || xx >= W) continue;
              const di = yy * W + xx;
              if (seed[di]) continue;
              const dp = di * 4;
              buf[dp] = r;
              buf[dp + 1] = g;
              buf[dp + 2] = b;
              // alpha 原封不动
              next[di] = 1;
            }
          }
        }
      }
      const merged = new Uint8Array(NPIX);
      for (let i = 0; i < NPIX; i++) merged[i] = seed[i] || next[i];
      seed = merged;
    }
  }

  return green;
}

// --------------------------------------------------------------- 管线

/** 跑 v7，拿到编码前的 RGBA 裸流（YB_KEEP_RAW 钩子） */
function runV7(input, script, tmpRaw, tmpWebm) {
  const env = Object.assign({}, process.env, { YB_KEEP_RAW: tmpRaw });
  execFileSync(process.execPath, [script, input, tmpWebm], { env, stdio: 'inherit' });
}

/** 逐帧流式处理裸流（不整文件读进内存，9 段 x 120 帧约 1GB） */
function processRaw(rawFile, cleanFile, allow, bleed) {
  const size = fs.statSync(rawFile).size;
  if (size % FRAME_BYTES !== 0) throw new Error(`裸流大小不是整数帧：${size} / ${FRAME_BYTES}`);
  const frames = size / FRAME_BYTES;
  const fdIn = fs.openSync(rawFile, 'r');
  const fdOut = fs.openSync(cleanFile, 'w');
  const buf = Buffer.allocUnsafe(FRAME_BYTES);
  let totalGreen = 0;
  try {
    for (let f = 0; f < frames; f++) {
      fs.readSync(fdIn, buf, 0, FRAME_BYTES, f * FRAME_BYTES);
      totalGreen += degreenFrame(buf, allow, bleed);
      fs.writeSync(fdOut, buf, 0, FRAME_BYTES);
    }
  } finally {
    fs.closeSync(fdIn);
    fs.closeSync(fdOut);
  }
  console.log(`[degreen] ${frames} 帧，累计压掉偏绿像素 ${totalGreen} 个（平均每帧 ${Math.round(totalGreen / frames)}）`);
  return frames;
}

/** 与 v7.js 完全一致的编码参数，保证除颜色外一切不变 */
function encode(cleanRaw, output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync(FF, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(FPS), '-i', cleanRaw,
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
    // alpha 平面与 alt-ref 不兼容，必须为 0
    '-auto-alt-ref', '0', '-deadline', 'good', '-cpu-used', '1',
    '-tile-columns', '0', '-tile-rows', '0', '-row-mt', '0',
    '-crf', '12', '-b:v', '0',
    output,
  ], { stdio: 'inherit' });
}

function processOne(input, output, opts) {
  if (!fs.existsSync(input)) throw new Error(`输入不存在：${input}`);
  const tag = `${process.pid}_${Date.now()}`;
  const tmpDir = os.tmpdir();
  const tmpRaw = path.join(tmpDir, `yb_degreen_${tag}.rgba`);
  const tmpClean = path.join(tmpDir, `yb_degreen_${tag}_clean.rgba`);
  const tmpWebm = path.join(tmpDir, `yb_degreen_${tag}_v7.webm`);
  const script = opts.eraseClip ? V7_DRAG : V7;

  console.log(`\n=== ${path.basename(input)} -> ${path.basename(output)} ===`);
  console.log(`[degreen] 管线 ${path.basename(script)}  allow=${opts.allow} bleed=${opts.bleed}`);
  try {
    runV7(input, script, tmpRaw, tmpWebm);
    if (!fs.existsSync(tmpRaw)) throw new Error('v7 没有导出 RGBA 裸流（YB_KEEP_RAW 未生效？）');
    processRaw(tmpRaw, tmpClean, opts.allow, opts.bleed);
    encode(tmpClean, output);
    console.log(`[degreen] 完成 ${output} (${(fs.statSync(output).size / 1024).toFixed(0)} KB)`);
  } finally {
    for (const f of [tmpRaw, tmpClean, tmpWebm]) {
      try { fs.rmSync(f, { force: true }); } catch (_) { /* 临时文件清理失败不影响结果 */ }
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.batch) {
    const [inDir, outDir] = opts.positional;
    if (!inDir || !outDir) {
      console.error('用法: node degreen.js --batch <绿幕mp4目录> <输出webm目录> [--allow=8] [--bleed=1]');
      process.exit(2);
    }
    const files = fs.readdirSync(inDir).filter((f) => /\.(mp4|mov|mkv|avi)$/i.test(f));
    if (!files.length) throw new Error(`目录里没有视频：${inDir}`);
    fs.mkdirSync(outDir, { recursive: true });
    console.log(`[degreen] 批量 ${files.length} 段（串行）`);
    for (const f of files) {
      const out = path.join(outDir, f.replace(/\.[^.]+$/, '.webm'));
      processOne(path.join(inDir, f), out, opts);
    }
    console.log(`\n[degreen] 全部完成，输出目录 ${outDir}`);
  } else {
    const [input, output] = opts.positional;
    if (!input || !output) {
      console.error('用法: node degreen.js <绿幕mp4> <输出webm> [--allow=8] [--bleed=1] [--erase-clip]');
      console.error('      node degreen.js --batch <mp4目录> <webm目录>');
      process.exit(2);
    }
    processOne(input, output, opts);
  }
}

main();
