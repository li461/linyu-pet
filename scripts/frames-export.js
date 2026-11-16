#!/usr/bin/env node
/**
 * 把成品 WebM 导出成「一帧一张、带透明通道」的 PNG 序列，供逐帧精修。
 *
 * 为什么不能用 ffmpeg：这些动画是 VP9 + alpha 副流，项目自带的 ffmpeg 解码器
 * 不读 alpha 平面，直接抽帧会得到绿幕/黑底，透明信息全丢。只有 Chromium
 * 能正确解码 VP9 alpha，所以用 Electron 的 <video> + canvas 逐帧 drawImage。
 *
 * 用法（在项目根目录）：
 *   YB_INPUT="assets/animation/待机呼吸休闲.webm" YB_OUT=".tmp/frames/idle" \
 *     node_modules/.bin/electron scripts/frames-export.js
 *
 * 环境变量：
 *   YB_INPUT  必填，输入 webm（相对项目根或绝对路径）
 *   YB_OUT    必填，输出目录（会自动创建）
 *   YB_MAX    可选，只导出前 N 帧（调试用，默认全部 121 帧）
 *   YB_W/YB_H 可选，画布尺寸，默认 640x360
 *
 * 输出 000.png ~ 120.png（RGBA，透明背景），24fps，第 n 帧时间 = n/24 秒。
 * 改完用下列命令压回 WebM（参数来自 tools/anim/v7.js，-auto-alt-ref 0 不能省）：
 *   tools/ffmpeg.exe -hide_banner -loglevel error -y -framerate 24 -i "<OUT>/%03d.png" \
 *     -c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0 -deadline good -cpu-used 1 \
 *     -tile-columns 0 -tile-rows 0 -row-mt 0 -crf 12 -b:v 0 output.webm
 * 最后跑 node scripts/deploy-anim.js 让它生效。
 *
 * 注意：环境里若设了 ELECTRON_RUN_AS_NODE=1，必须用
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS node_modules/.bin/electron scripts/frames-export.js
 * 否则 require('electron') 拿不到 app（Windows 下可在 PowerShell 里用
 * [System.Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE',$null,'Process')）。
 */
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const IN = process.env.YB_INPUT ? path.resolve(ROOT, process.env.YB_INPUT) : null;
const OUT = process.env.YB_OUT ? path.resolve(ROOT, process.env.YB_OUT) : null;
const MAX = Number(process.env.YB_MAX || 0);
const W = Number(process.env.YB_W || 640);
const H = Number(process.env.YB_H || 360);
const FPS = 24;

if (!IN || !fs.existsSync(IN)) { console.error('缺少 YB_INPUT 或文件不存在: ' + IN); process.exit(1); }
if (!OUT) { console.error('缺少 YB_OUT'); process.exit(1); }
fs.mkdirSync(OUT, { recursive: true });

const { app, BrowserWindow } = require('electron');
app.disableHardwareAcceleration();

const HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0">
<video id="v" muted preload="auto" playsinline style="display:none"></video>
<canvas id="c" width="${W}" height="${H}"></canvas>
<script>
window.info = () => { const v=document.getElementById('v');
  return { w:v.videoWidth, h:v.videoHeight, dur:v.duration, ready:v.readyState }; };
window.grab = (t) => new Promise((resolve) => {
  const v=document.getElementById('v');
  const done=()=>{ v.removeEventListener('seeked',done);
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const c=document.getElementById('c'), x=c.getContext('2d');
      x.clearRect(0,0,${W},${H});           // 透明底，不填任何颜色
      x.drawImage(v,0,0,${W},${H});
      resolve(c.toDataURL('image/png').split(',')[1]);
    }));
  };
  v.addEventListener('seeked',done);
  v.currentTime=t;
  setTimeout(()=>{ v.removeEventListener('seeked',done); resolve(''); },8000);
});
</script></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: W, height: H, show: false, skipTaskbar: true,
    webPreferences: { webSecurity: false, backgroundThrottling: false },
  });
  try {
    const htmlPath = path.join(OUT, '_viewer.html');
    fs.writeFileSync(htmlPath, HTML);
    await win.loadFile(htmlPath);
    const url = pathToFileURL(IN).href;
    await win.webContents.executeJavaScript(`document.getElementById('v').src=${JSON.stringify(url)};document.getElementById('v').load();`);

    let info = null;
    for (let i = 0; i < 40; i++) {
      info = await win.webContents.executeJavaScript('window.info()');
      if (info && info.ready >= 2) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!info || info.ready < 2) throw new Error('视频元数据加载失败');

    const total = Math.min(MAX > 0 ? MAX : Math.round(info.dur * FPS), Math.round(info.dur * FPS));
    console.log(`输入 ${path.basename(IN)}  ${info.w}x${info.h}  ${info.dur.toFixed(2)}s  导出 ${total} 帧 -> ${OUT}`);

    for (let f = 0; f < total; f++) {
      // 取帧的时间中点而非起点：Chromium 对 VP9 的 seek 会舍入，用起点容易连续两帧拿到同一张
      const b64 = await win.webContents.executeJavaScript(`window.grab(${((f + 0.5) / FPS).toFixed(6)})`);
      if (!b64) { console.log('  ⚠ 第 ' + f + ' 帧超时，跳过'); continue; }
      fs.writeFileSync(path.join(OUT, String(f).padStart(3, '0') + '.png'), Buffer.from(b64, 'base64'));
      if (f % 24 === 0 || f === total - 1) console.log('  ' + (f + 1) + '/' + total);
    }
    fs.rmSync(htmlPath, { force: true });
    console.log('完成。PNG 为 RGBA 透明背景，可直接逐帧修改。');
  } catch (e) {
    console.error('ERROR ' + (e && e.stack ? e.stack : String(e)));
  }
  app.quit();
});
app.on('window-all-closed', () => app.quit());
