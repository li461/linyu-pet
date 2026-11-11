#!/usr/bin/env node
/**
 * ============================================================================
 * 凌宇素材抠像管线（统一重做版）
 * ============================================================================
 *
 * 【为什么重写】
 * 旧的 ffmpeg 滤镜链是「colorkey=0x000000:0.14 → alpha 腐蚀」，有两类硬伤：
 *
 *  1) colorkey 是**逐像素**比颜色，角色内部的深色眉毛 / 眼线 / 阴影
 *     （RGB 如 30,10,34）跟黑底一样暗，被一起抠成透明；VP9 编码后这些
 *     透明像素的 RGB 残留成纯白，叠到浅色桌面就是一条白块。
 *     0.2.14 加过形态学闭运算打补丁，只能补住一部分帧，实测待机仍有
 *     232 个内部洞、挥手 127、跃动 80。
 *  2) 透明区 RGB 残留白色 / 绿幕色，yuv420p 的 4:2:0 色度下采样会把它
 *     渗到相邻可见边缘，表现为白边 / 黄绿点。
 *
 * 【本管线的做法】
 * A. `mode=key`（AI 生成的黑底 mp4）—— **连通域抠黑底**：
 *    粗抠只是候选，再从画面四边 flood fill，只有**与边缘连通**的近黑区
 *    才算背景。角色内部再暗的像素都被角色包围，永远判不成背景。
 *    之后腐蚀削掉 AI 画的最外圈描边，再定向削黄绿。
 *
 * B. `mode=alpha`（早期豆包素材，本身带真 VP9 alpha）—— **保留软边缘**：
 *    不二值化、不腐蚀（那会把 3900 个抗锯齿半透明像素砍掉），只把
 *    轮廓外圈确属黄绿描边的像素 alpha 压低，再做颜色外扩。
 *    ffmpeg 解不了 VP9 alpha，所以先用项目自带的 Electron(Chromium)
 *    逐帧导出带 alpha 的 PNG 序列。
 *
 * 两种模式最后都做「颜色外扩 + 透明区压黑」：把角色边缘色写进相邻透明
 * 像素（只改 RGB、绝不动 alpha），杜绝色度渗色与白色残影。
 *
 * 【编码】libvpx-vp9 / yuva420p / crf 18 / auto-alt-ref 0 / lag-in-frames 0 / g 8（关键帧密集，循环边界友好）。
 * 不加 `-metadata alpha_mode`（会覆盖 ffmpeg 自动检测，反而丢标记）。
 *
 * 【用法】
 *   # AI 黑底源（待机这类循环动画加 --loop 做前 60 帧往返，首尾无缝）
 *   node tools/anim/relinkyu.js <黑底.mp4> <输出.webm> --mode=key [--loop]
 *
 *   # 早期带 alpha 的 webm（走 Chromium 导出）
 *   node tools/anim/relinkyu.js <原素材.webm> <输出.webm> --mode=alpha
 *
 * 可调参数：--key-radius=62 --erode=1 --green=1 --bleed=2 --crf=18
 *           --wipe        源视频左上角带「AI生成」平台角标时加，抠像前抹黑该角落
 *
 * 【依赖】tools/ffmpeg.exe、node_modules/electron、node。
 * 【注意】Chromium 导出用固定临时目录，多段必须串行，不要并发跑。
 */
'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FF = path.join(__dirname, '..', 'ffmpeg.exe');
const ROOT = path.join(__dirname, '..', '..');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

const W = 640, H = 360, N = W * H;
const RGB_BYTES = N * 3, RGBA_BYTES = N * 4, FPS = 24;

// ------------------------------------------------------------------ 参数

function parseArgs(argv) {
  const o = {
    mode: 'key', loop: 'none', keyRadius: 62, erode: 1, green: 1, bleed: 2, crf: 18,
    wipe: false, positional: [],
  };
  for (const a of argv) {
    if (a.startsWith('--mode=')) o.mode = a.slice(7);
    else if (a === '--loop') o.loop = 'pingpong';
    else if (a.startsWith('--loop=')) o.loop = a.slice(7);
    else if (a === '--wipe') o.wipe = true;
    else if (a.startsWith('--key-radius=')) o.keyRadius = Number(a.slice(13));
    else if (a.startsWith('--erode=')) o.erode = Number(a.slice(8));
    else if (a.startsWith('--green=')) o.green = Number(a.slice(8));
    else if (a.startsWith('--bleed=')) o.bleed = Number(a.slice(8));
    else if (a.startsWith('--crf=')) o.crf = Number(a.slice(6));
    else if (a.startsWith('--')) throw new Error('未知参数：' + a);
    else o.positional.push(a);
  }
  if (o.positional.length !== 2) {
    console.error('用法: relinkyu.js <输入> <输出.webm> [--mode=key|alpha] [--loop]');
    process.exit(2);
  }
  return o;
}

// ------------------------------------------------------- 共用像素工具

/**
 * 抹掉 AI 视频平台打在左上角的「AI生成」角标（--wipe）。
 * 角标是浅灰色，连通域 flood fill 从四边的近黑区出发时绕不过它，
 * 会被留成前景，最终在桌面上显示成一个灰白小标签。
 * 源视频缩放到 640x360 后角标约在 x=4..50, y=4..22，这里留足余量；
 * 角色始终居中，抹这个角落不会碰到角色。
 */
function wipeCorner(rgb) {
  const X = 76, Y = 32;
  for (let y = 0; y < Y; y++) {
    const off = y * W * 3;
    rgb.fill(0, off, off + X * 3);
  }
}

/** 黄绿/灰绿描边色：角色本体青绿(b高)、金黄围脖(r>g)、蓝色(b>g)都不命中 */
function isOutlineColor(r, g, b) {
  return (r + g + b) > 60 && g > r * 1.02 && g > b * 1.10 && r > b * 1.05;
}

/** 轮廓像素：自身可见，2px 邻域内存在透明像素 */
function nearEdge(alpha, x, y, solid) {
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (!solid(alpha[ny * W + nx])) return true;
  }
  return false;
}

/** 3x3 最小值腐蚀（alpha 为 0/255 或 0..255 都适用） */
function erode(alpha) {
  const out = new Uint8Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 255;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      const a = (nx < 0 || ny < 0 || nx >= W || ny >= H) ? 0 : alpha[ny * W + nx];
      if (a < v) v = a;
    }
    out[y * W + x] = v;
  }
  return out;
}

/** 颜色外扩 + 透明区压黑：只改 RGB，绝不动 alpha */
function bleedColors(rgba, alpha, solid, passes) {
  let front = alpha;
  for (let pass = 0; pass < passes; pass++) {
    const next = Uint8Array.from(front);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (solid(front[i])) continue;
      let r = 0, g = 0, b = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || !solid(front[ny * W + nx])) continue;
        const q = (ny * W + nx) * 4;
        r += rgba[q]; g += rgba[q + 1]; b += rgba[q + 2]; c++;
      }
      if (!c) continue;
      const q = i * 4;
      rgba[q] = Math.round(r / c); rgba[q + 1] = Math.round(g / c); rgba[q + 2] = Math.round(b / c);
      next[i] = 255;
    }
    front = next;
  }
  // 离角色远的透明区统一压黑，杜绝白色 / 绿幕色残留
  for (let i = 0; i < N; i++) if (!solid(alpha[i])) {
    const q = i * 4;
    if (rgba[q] + rgba[q + 1] + rgba[q + 2] > 720) {
      rgba[q] = 0; rgba[q + 1] = 0; rgba[q + 2] = 0;
    }
  }
}

// ------------------------------------------------------- A: 连通域抠黑底

function keyFrame(rgb, o) {
  const alpha = new Uint8Array(N);
  const bg = new Uint8Array(N);
  const r2 = o.keyRadius * o.keyRadius;
  for (let i = 0; i < N; i++) {
    const p = i * 3, r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
    if (r * r + g * g + b * b < r2) bg[i] = 1;
  }
  // 只把「与画面四边连通」的近黑区当背景（角色内部深色因此保住）
  const outside = new Uint8Array(N);
  const q = new Int32Array(N);
  let head = 0, tail = 0;
  const seed = (i) => { if (bg[i] && !outside[i]) { outside[i] = 1; q[tail++] = i; } };
  for (let x = 0; x < W; x++) { seed(x); seed((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { seed(y * W); seed(y * W + W - 1); }
  while (head < tail) {
    const i = q[head++], x = i % W, y = (i / W) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const j = ny * W + nx;
      if (bg[j] && !outside[j]) { outside[j] = 1; q[tail++] = j; }
    }
  }
  for (let i = 0; i < N; i++) alpha[i] = outside[i] ? 0 : 255;

  for (let k = 0; k < o.erode; k++) alpha.set(erode(alpha));

  const solid = (a) => a >= 128;
  for (let pass = 0; pass < o.green; pass++) {
    const kill = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!solid(alpha[i]) || !nearEdge(alpha, x, y, solid)) continue;
      const p = i * 3;
      if (isOutlineColor(rgb[p], rgb[p + 1], rgb[p + 2])) kill.push(i);
    }
    for (const i of kill) alpha[i] = 0;
    if (kill.length < 5) break;
  }

  const out = Buffer.alloc(RGBA_BYTES);
  for (let i = 0; i < N; i++) {
    const p = i * 3, q = i * 4;
    out[q] = rgb[p]; out[q + 1] = rgb[p + 1]; out[q + 2] = rgb[p + 2];
    out[q + 3] = alpha[i];
  }
  bleedColors(out, alpha, solid, o.bleed);
  return out;
}

// ------------------------------------------------------- B: 沿用真 alpha

function alphaFrame(rgba, o) {
  const alpha = new Uint8Array(N);
  for (let i = 0; i < N; i++) alpha[i] = rgba[i * 4 + 3];
  const solid = (a) => a >= 128;

  // 不腐蚀、不二值化、不动 alpha：完整保留早期素材的软边缘抗锯齿。
  // 曾试过把描边像素 alpha 压到 40（渐隐），结果半透明的黄绿/灰色残留变成
  // 一圈灰白锯齿虚线，比原来的平滑描边更脏。改为**只替换颜色**：
  // 把轮廓外圈确属黄绿描边的像素，染成邻近非描边的角色色，描边就融进角色了。
  // 多轮由内向外推进，外圈能借用上一轮已被染色的像素。
  for (let pass = 0; pass < o.green; pass++) {
    const changes = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, p = i * 4;
      if (alpha[i] < 128 || !nearEdge(alpha, x, y, solid)) continue;
      if (!isOutlineColor(rgba[p], rgba[p + 1], rgba[p + 2])) continue;
      let r = 0, g = 0, b = 0, c = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx, q = j * 4;
        if (!solid(alpha[j]) || isOutlineColor(rgba[q], rgba[q + 1], rgba[q + 2])) continue;
        r += rgba[q]; g += rgba[q + 1]; b += rgba[q + 2]; c++;
      }
      if (c) changes.push([p, Math.round(r / c), Math.round(g / c), Math.round(b / c)]);
    }
    for (const [p, r, g, b] of changes) { rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; }
    if (changes.length < 5) break;
  }
  bleedColors(rgba, alpha, solid, o.bleed);
  return rgba;
}

// ------------------------------------------------------- 统计

function stat(rgba) {
  const outside = new Uint8Array(N), q = new Int32Array(N);
  let head = 0, tail = 0;
  const isBg = (i) => rgba[i * 4 + 3] < 80;
  const seed = (i) => { if (isBg(i) && !outside[i]) { outside[i] = 1; q[tail++] = i; } };
  for (let x = 0; x < W; x++) { seed(x); seed((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { seed(y * W); seed(y * W + W - 1); }
  while (head < tail) {
    const i = q[head++], x = i % W, y = (i / W) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const j = ny * W + nx;
      if (isBg(j) && !outside[j]) { outside[j] = 1; q[tail++] = j; }
    }
  }
  let inner = 0, white = 0, dark = 0, opaque = 0, visGreen = 0, transWhite = 0, partial = 0, brow = 0;
  for (let i = 0; i < N; i++) {
    const p = i * 4, a = rgba[p + 3], r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    if (a === 255) opaque++; else if (a > 0) partial++;
    if (a > 60 && Math.min(g - r, g - b) > 12 && r + g + b > 90) visGreen++;
    if (a < 80) {
      if (r > 235 && g > 235 && b > 235) transWhite++;
      if (!outside[i]) { inner++; if (r > 235 && g > 235 && b > 235) white++; if ((r + g + b) / 3 < 95) dark++; }
    }
  }
  for (let y = 130; y <= 145; y++) for (let x = 285; x <= 350; x++) {
    if (rgba[(y * W + x) * 4 + 3] > 200) brow++;
  }
  return { inner, white, dark, opaque, partial, visGreen, transWhite, brow };
}

// ------------------------------------------------------- Chromium 导出真 alpha

function exportAlphaFrames(webm, tmp) {
  const appDir = path.join(tmp, 'probe');
  fs.mkdirSync(path.join(appDir, 'out'), { recursive: true });
  const srcAbs = path.resolve(webm);
  fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"yb-probe","main":"main.js"}\n');
  fs.writeFileSync(path.join(appDir, 'main.js'), `
const { app, BrowserWindow, ipcMain } = require('electron');
app.disableHardwareAcceleration();
ipcMain.on('done', () => app.exit(0));
app.whenReady().then(() => {
  const w = new BrowserWindow({ show:false, width:800, height:600,
    webPreferences: { preload: __dirname + '/preload.js', sandbox:false,
      contextIsolation:true, nodeIntegration:false, webSecurity:false } });
  w.loadFile('probe.html');
});
`);
  fs.writeFileSync(path.join(appDir, 'preload.js'), `
const { contextBridge, ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const OUT = path.join(__dirname, 'out');
const LOG = path.join(__dirname, 'log.txt');
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(LOG, 'start\\n');
contextBridge.exposeInMainWorld('probe', {
  cfg: () => ({ src: pathToFileURL(${JSON.stringify(srcAbs)}).href, n: ${Number(process.env.YB_FRAMES || 121)} }),
  writePng: (name, b64) => fs.writeFileSync(path.join(OUT, name), Buffer.from(b64, 'base64')),
  done: () => ipcRenderer.send('done'),
  log: (s) => fs.appendFileSync(LOG, s + '\\n'),
});
`);
  fs.writeFileSync(path.join(appDir, 'probe.html'), `<!DOCTYPE html><html><body><video id="v" muted playsinline></video><script>
(function(){ const P=window.probe, v=document.getElementById('v'), c=P.cfg();
 function load(u){return new Promise((ok,no)=>{const t=setTimeout(()=>no(new Error('metadata timeout')),20000);
  v.addEventListener('loadedmetadata',()=>{clearTimeout(t);ok();},{once:true});
  v.addEventListener('error',()=>{clearTimeout(t);no(new Error('video error'));},{once:true});v.src=u;});}
 function seek(fr){return new Promise((ok,no)=>{const t=setTimeout(()=>no(new Error('seek timeout')),20000);
  v.addEventListener('seeked',()=>{clearTimeout(t);ok();},{once:true});v.currentTime=fr/24;});}
 (async()=>{ try{ await load(c.src); const cv=document.createElement('canvas');cv.width=640;cv.height=360;
  const ctx=cv.getContext('2d',{willReadFrequently:true});
  for(let f=0;f<c.n;f++){ await seek(f); ctx.clearRect(0,0,640,360); ctx.drawImage(v,0,0,640,360);
   P.writePng('f'+String(f).padStart(4,'0')+'.png', cv.toDataURL('image/png').split(',')[1]); }
  P.log('EXPORTED '+c.n); }catch(e){ P.log('ERROR '+e.message); } P.done(); })();
})();
</script></body></html>`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // 宿主注入会把 Electron 降级成纯 Node
  const r = spawnSync(ELECTRON, [appDir], { env, timeout: 300000, encoding: 'utf8' });
  const logPath = path.join(appDir, 'log.txt');
  const log = (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '') +
    '\n' + (r.stdout || '') + (r.stderr || '');
  if (!/EXPORTED \d+/.test(log)) throw new Error('Chromium 导出失败：' + log.slice(-600));
  // PNG 序列 -> rgba 裸流
  const raw = path.join(tmp, 'src.rgba');
  execFileSync(FF, ['-y', '-v', 'quiet', '-framerate', String(FPS),
    '-i', path.join(appDir, 'out', 'f%04d.png'), '-pix_fmt', 'rgba',
    '-f', 'rawvideo', raw], { stdio: 'pipe' });
  return raw;
}

// ------------------------------------------------------- 主流程

// ------------------------------------------------------- 循环构造
// 用不透明面积衡量身体大小（呼吸起伏更稳），用于自动找呼吸顶点/底点
function totalAlpha(buf) {
  let s = 0;
  for (let i = 3; i < buf.length; i += 4) s += buf[i];
  return s / 255;
}

/**
 * 构造输出帧序列。
 *  - 'pingpong'：前 60 帧正放 + 倒放（旧逻辑，往返无缝，但会把源里已有的
 *    一次呼吸再镜像一次 → 双呼吸，看着像“倒放”，不自然）。
 *  - 'breath'（推荐待机）：自动找呼吸顶点(top=身体最大/放松膨胀态)与底点
 *    (bottom=身体最小/收缩态)，输出 [top..bottom]+[bottom..top]。
 *    首尾都是放松态，整段是“呼气→吸气”的**单次**呼吸，循环自然。
 *  - 'none'：不循环，原样输出全部帧。
 */
function buildLoop(frames, mode) {
  if (mode !== 'breath') {
    const k = Math.min(60, frames.length);
    const order = [...Array(k).keys(), ...[...Array(k).keys()].reverse()];
    return order.map((i) => frames[i]);
  }
  const T = frames.length;
  const area = frames.map(totalAlpha);
  let bottom = 0;
  for (let i = 1; i < T; i++) if (area[i] < area[bottom]) bottom = i;
  let top = 0;
  for (let i = 0; i <= bottom; i++) if (area[i] > area[top]) top = i;
  const fwd = [];
  for (let i = top; i <= bottom; i++) fwd.push(frames[i]);
  const rev = [];
  for (let i = bottom - 1; i >= top; i--) rev.push(frames[i]);
  return [...fwd, ...rev];
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const [src, outWebm] = o.positional;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-relinkyu-'));
  let srcRaw;
  try {
    if (o.mode === 'alpha') {
      srcRaw = exportAlphaFrames(src, tmp);
    } else {
      srcRaw = path.join(tmp, 'src.rgb');
      execFileSync(FF, ['-y', '-v', 'quiet', '-i', src,
        '-vf', 'scale=640:360:flags=lanczos,setsar=1', '-pix_fmt', 'rgb24',
        '-f', 'rawvideo', srcRaw], { stdio: 'pipe' });
    }
    const bytesPerFrame = o.mode === 'alpha' ? RGBA_BYTES : RGB_BYTES;
    const total = Math.floor(fs.statSync(srcRaw).size / bytesPerFrame);
    if (total < 1) throw new Error('源帧数为 0');
    const inBuf = fs.readFileSync(srcRaw);

    const loopMode = o.loop === 'breath' ? 'breath' : (o.loop === 'pingpong' ? 'pingpong' : 'none');
    const take = loopMode === 'pingpong' ? Math.min(60, total) : total;
    const frames = [];
    for (let f = 0; f < take; f++) {
      const slice = Buffer.from(inBuf.subarray(f * bytesPerFrame, (f + 1) * bytesPerFrame));
      if (o.mode === 'key' && o.wipe) wipeCorner(slice);
      frames.push(o.mode === 'alpha' ? alphaFrame(slice, o) : keyFrame(slice, o));
    }
    const outFrames = loopMode === 'none' ? frames : buildLoop(frames, loopMode);
    const outRaw = path.join(tmp, 'out.rgba');
    const fd = fs.openSync(outRaw, 'w');
    for (const fr of outFrames) fs.writeSync(fd, fr);
    fs.closeSync(fd);

    execFileSync(FF, ['-y', '-v', 'quiet', '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-s', `${W}x${H}`, '-r', String(FPS), '-i', outRaw, '-an',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-g', '8', '-keyint_min', '8',
      '-lag-in-frames', '0', '-crf', String(o.crf), '-b:v', '0', outWebm], { stdio: 'pipe' });

    // breath 模式自检：输出只应出现「单次呼吸」（1 个面积峰值）
    if (loopMode === 'breath') {
      const area = frames.map(totalAlpha);
      const wf = outFrames.map(totalAlpha);
      const mx = Math.max(...wf), mn = Math.min(...wf);
      let peaks = 0;
      for (let i = 1; i < wf.length - 1; i++) {
        if (wf[i] > wf[i - 1] && wf[i] >= wf[i + 1] && wf[i] > mn + 0.5 * (mx - mn)) peaks++;
      }
      console.log(`  [breath] 源顶/底帧 area top=${area.indexOf(Math.max(...area))} bottom=${area.indexOf(Math.min(...area))} 输出=${outFrames.length}帧 呼吸峰值数=${peaks}(应=1)`);
    }

    const a = stat(outFrames[0]), z = stat(outFrames[outFrames.length - 1]);
    console.log(`[relinkyu] ${path.basename(outWebm)} mode=${o.mode} loop=${o.loop} 源帧=${total} 输出帧=${outFrames.length} 大小=${(fs.statSync(outWebm).size / 1024).toFixed(0)}KB`);
    console.log(`  首帧 内洞=${a.inner} 白洞=${a.white} 暗洞=${a.dark} 绿点=${a.visGreen} 透明白=${a.transWhite} 实心=${a.opaque} 眉毛=${a.brow}`);
    console.log(`  末帧 内洞=${z.inner} 白洞=${z.white} 暗洞=${z.dark} 绿点=${z.visGreen} 透明白=${z.transWhite} 实心=${z.opaque} 眉毛=${z.brow}`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
}

main();
