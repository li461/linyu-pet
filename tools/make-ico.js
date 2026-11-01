'use strict';
/**
 * 从 assets/icon.png 生成 Windows 用的多尺寸 .ico。
 *
 * 为什么自己拼：ICO 从 Vista 起就允许直接内嵌 PNG，而 Windows 只认几个约定尺寸
 * （16/24/32/48/64/128/256）。拼一个容器比引入图像库依赖轻得多——先把 icon.png
 * 用 ffmpeg 缩成各档 png，再由本脚本按 ICO 目录项格式包起来。
 *
 * 用法：node tools/make-ico.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'icon.png');
const OUT = path.join(ROOT, 'assets', 'icon.ico');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

/** ffmpeg 位置：环境变量优先，其次仓库内 tools/，最后 PATH */
function ffmpeg() {
  const candidates = [
    process.env.YANGBIAO_FFMPEG,
    path.join(ROOT, 'tools', 'ffmpeg.exe'),
    path.join(ROOT, 'tools', 'ffmpeg'),
    'ffmpeg',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error('找不到 ffmpeg：设 YANGBIAO_FFMPEG，或把 ffmpeg 放进 tools/');
}

function main() {
  const ff = ffmpeg();
  const tmpDir = path.join(ROOT, '.tmp', 'ico');
  fs.mkdirSync(tmpDir, { recursive: true });

  const images = SIZES.map((size) => {
    const file = path.join(tmpDir, `${size}.png`);
    execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-i', SRC, '-vf', `scale=${size}:${size}:flags=lanczos`, '-y', file]);
    return { size, data: fs.readFileSync(file) };
  });

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(images.length, 4);

  const dir = Buffer.alloc(16 * images.length);
  let offset = header.length + dir.length;
  images.forEach((img, i) => {
    const at = i * 16;
    dir.writeUInt8(img.size >= 256 ? 0 : img.size, at + 0); // 宽（256 记 0）
    dir.writeUInt8(img.size >= 256 ? 0 : img.size, at + 1); // 高
    dir.writeUInt8(0, at + 2); // 调色板数
    dir.writeUInt8(0, at + 3); // reserved
    dir.writeUInt16LE(1, at + 4); // color planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(img.data.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += img.data.length;
  });

  fs.writeFileSync(OUT, Buffer.concat([header, dir, ...images.map((i) => i.data)]));
  console.log(`已生成 ${path.relative(ROOT, OUT)}（${images.map((i) => i.size).join('/')}）`);
}

main();
