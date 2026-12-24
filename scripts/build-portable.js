/**
 * 用 electron-packager 的 JS API 打包 Windows 免安装目录。
 * 不走 CLI，避免 Windows 上 npx.cmd 把 --ignore 里的 "|" 当管道解析。
 *
 * 离线优先：如果本机已有 Electron 的下载缓存（%LOCALAPPDATA%\electron\Cache），
 * 直接把它指给 packager，避免代理环境下重新下载时 ECONNRESET。
 * CI（全新 runner）没有缓存，会自动走正常下载。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const packager = require('electron-packager');

const ROOT = path.resolve(__dirname, '..');

const SKIP = [
  // dist / dist-pkg / dist-bak-* / dist-v03* / dist-bad-* 全是历史打包产物，绝不能进 asar
  /^\/(node_modules|dist[^/]*|_gen|\.tmp|\.git[^/]*)(\/|$)/,
  /^\/tools\/ffmpeg/,
  // 用户的 Premiere 工程与自动保存不是运行时素材：既增大体积，也属于隐私
  /\.prproj$|Adobe Premiere Pro Auto-Save/i,
];

/** 找到本机 electron 的 zip 缓存目录（不含文件名），找不到返回 null */
function findElectronZipDir() {
  let version;
  try {
    version = require('electron/package.json').version;
  } catch {
    return null;
  }
  const base = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'electron',
    'Cache',
  );
  const zipName = `electron-v${version}-win32-x64.zip`;
  try {
    for (const dir of fs.readdirSync(base)) {
      if (fs.existsSync(path.join(base, dir, zipName))) return path.join(base, dir);
    }
  } catch {
    /* 没缓存就走下载 */
  }
  return null;
}

(async () => {
  const zipDir = findElectronZipDir();
  console.log(zipDir ? '使用本地 Electron 缓存: ' + zipDir : '本地无 Electron 缓存，走下载');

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
    ...(zipDir ? { electronZipDir: zipDir } : {}),
    ignore: (p) => {
      const n = p.replace(/\\/g, '/');
      return SKIP.some((re) => re.test(n));
    },
  });
const { sealAsar } = require('./seal-anim');
for (const p of out) {
  // 先由 electron-packager 打出 app.asar，再把里面的动画 webm 加密封包并删掉明文，
  // 保证分发的压缩包/安装包里拿不到可直接播放的原始视频
  const asarPath = path.join(p, 'resources', 'app.asar');
  if (fs.existsSync(asarPath)) {
    const n = await sealAsar(asarPath);
    console.log('动画加密封包: ' + n + ' 个 -> ' + asarPath);
  }
  console.log('打包完成: ' + p);
}
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
