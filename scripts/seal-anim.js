#!/usr/bin/env node
/**
 * 动画素材加密封包。
 *
 *   node scripts/seal-anim.js [app.asar 或 含 assets/ 的目录]
 *
 * 不传参数时默认处理 dist-pkg/yangbiao-win32-x64/resources/app.asar。
 *
 * 做法：把 assets 下所有 *.webm 用 app/anim-vault.js 的 AES-256-GCM 加密成同名的
 * `*.webm.enc`，并删除明文 webm。宿主（app/host.js）运行时在内存里解密回报，
 * 分发包里不再有可直接拖进播放器/AI 工具的原始视频。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const asar = require('@electron/asar');
const vault = require('../app/anim-vault');

const ROOT = path.resolve(__dirname, '..');

/** 找出 root/assets 下所有明文 webm 的绝对路径 */
function listPlainWebms(root) {
  const assets = path.join(root, 'assets');
  const out = [];
  if (!fs.existsSync(assets)) return out;
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.webm')) out.push(p);
    }
  })(assets);
  return out.sort();
}

/**
 * 就地加密一个目录里的全部 webm（deploy-anim 的暂存目录、asar 解包目录用）。
 * @param {string} root 含 assets/ 的目录
 * @returns {number} 加密的文件数
 */
function sealTree(root) {
  const files = listPlainWebms(root);
  for (const abs of files) {
    const plain = fs.readFileSync(abs);
    const blob = vault.encryptBuffer(plain);
    fs.writeFileSync(abs + '.enc', blob);
    fs.rmSync(abs, { force: true });
  }
  return files.length;
}

/**
 * 解开 app.asar → 加密 assets 下的 webm → 重新打包覆盖原 asar。
 * 调用方需保证 asar 没有被运行中的程序锁住。
 * @param {string} asarPath
 * @returns {Promise<number>} 加密的文件数
 */
async function sealAsar(asarPath) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yangbiao-seal-'));
  const outTmp = asarPath + '.sealed';
  try {
    asar.uncacheAll();
    asar.extractAll(asarPath, tmp);
    const count = sealTree(tmp);
    fs.rmSync(outTmp, { force: true });
    await asar.createPackage(tmp, outTmp);
    fs.rmSync(asarPath, { force: true });
    fs.renameSync(outTmp, asarPath);
    asar.uncacheAll();
    return count;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outTmp, { force: true });
  }
}

module.exports = { sealTree, sealAsar, listPlainWebms };

if (require.main === module) {
  (async () => {
    const target = path.resolve(process.argv[2] || path.join(ROOT, 'dist-pkg', 'yangbiao-win32-x64', 'resources', 'app.asar'));
    if (!fs.existsSync(target)) {
      console.error('❌ 找不到目标: ' + target);
      process.exit(1);
    }
    if (fs.statSync(target).isDirectory()) {
      const n = sealTree(target);
      console.log('✅ 已加密 ' + n + ' 个 webm（' + target + '）');
      return;
    }
    const n = await sealAsar(target);
    console.log('✅ 已重新打包并加密 ' + n + ' 个 webm: ' + target);
  })().catch((e) => {
    console.error('❌ 加密封包失败: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}
