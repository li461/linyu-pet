/**
 * 用 electron-packager 的 JS API 打包 Windows 免安装目录。
 * 不走 CLI，避免 Windows 上 npx.cmd 把 --ignore 里的 "|" 当管道解析。
 */
const path = require('node:path');
const packager = require('electron-packager');

const ROOT = path.resolve(__dirname, '..');

const SKIP = [
  /^\/(node_modules|dist|dist-pkg|_gen|\.tmp|\.github)(\/|$)/,
  /^\/tools\/ffmpeg/,
];

(async () => {
  const out = await packager({
    dir: ROOT,
    name: 'yangbiao',
    platform: 'win32',
    arch: 'x64',
    out: path.join(ROOT, 'dist-pkg'),
    overwrite: true,
    icon: path.join(ROOT, 'assets', 'icon.ico'),
    asar: true,
    prune: true,
    quiet: false,
    ignore: (p) => {
      const n = p.replace(/\\/g, '/');
      return SKIP.some((re) => re.test(n));
    },
  });
  for (const p of out) console.log('打包完成: ' + p);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
