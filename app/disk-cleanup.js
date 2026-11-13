'use strict';
/**
 * 阳飙 · 硬盘清理（应用层、自限）
 *
 * 这是需求「硬盘系统映像修复模块」的**安全替代实现**，明确拒绝真正的系统/磁盘修复：
 *   · 不碰磁盘结构、不做 chkdsk、不动引导扇区、不动系统文件、不处理分区、不碰别的盘。
 *   · 只清理阳飙自己的用户数据目录（及配置里显式 allowlist 的「应用相关」安全根目录）内的：
 *       - 过期临时文件 *.tmp
 *       - 旧日志 app.log.N（只留最新 2 份）
 *       - 已知缓存子目录（cache / logs / GPUCache / Code Cache / Cache）里的可丢弃临时文件
 *   · 严格路径白名单：任何待删路径都必须落在 safeRoots 之内；越界一律拒绝。
 *     系统/个人关键目录（C:\ / Windows / Program Files / 用户文档等）无论配置怎么写都禁止触碰。
 *
 * 异常处理：所有删除失败静默忽略——清理不该把桌宠搞崩、不该弹窗、不该打扰用户。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseJsonc } = require('./jsonc');

const DEFAULTS = {
  enabled: true,
  intervalMs: 10 * 60 * 1000,
  pruneTempOlderThanDays: 7,
  // 安全根目录：只允许清理这些目录「之内」的内容。占位符 <userData> 会在运行时解析为
  // 阳飙自己的用户数据目录（%APPDATA%\yangbiao）。要加别的「应用垃圾目录」必须显式写在这里，
  // 且只能是应用相关目录，绝不能写系统路径。
  safeRoots: ['<userData>'],
  cleanCacheSubdirs: ['cache', 'logs', 'GPUCache', 'Code Cache', 'Cache'],
};

// 系统/个人关键目录——无论配置怎么写，这些一律禁止触碰（最后一道防线）。
// 注意：不要写宽泛的 C:\Users 或「用户主目录」本身——阳飙自己的 userData 就落在
//   C:\Users\<user>\AppData\Roaming\yangbiao 之下，写太宽会把自己的合法清理也误伤。
// 这里只列「系统目录 + 三个个人文档目录 + 盘符根」，再配合下方 safeRoots 白名单 +
// 「只删 *.tmp / 旋转日志」的文件模式限制，误删面已被收敛到最小。
const FORBIDDEN = (() => {
  const home = os.homedir();
  const list = [
    process.env.SystemDrive || 'C:',
    'C:\\',
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
  ];
  return list;
})();

/**
 * 校验 p 是否落在某条安全根之内，且不命中任何禁止目录。
 * @param {string} p
 * @param {string[]} roots 已解析的绝对路径
 * @returns {boolean}
 */
function isSafe(p, roots) {
  if (!p) return false;
  const norm = path.resolve(p);
  for (const f of FORBIDDEN) {
    const fn = path.resolve(f);
    if (norm === fn || norm.startsWith(fn + path.sep)) return false;
  }
  return roots.some((r) => {
    const rn = path.resolve(r);
    return norm === rn || norm.startsWith(rn + path.sep);
  });
}

function resolveRoots(rawRoots, userData) {
  return (Array.isArray(rawRoots) ? rawRoots : []).map((r) =>
    String(r).trim() === '<userData>' ? userData : String(r),
  );
}

class DiskCleanup {
  /**
   * @param {object} deps
   * @param {import('electron').App} [deps.app]
   * @param {string} [deps.configPath]
   * @param {string} [deps.userDataDir] 显式传入时优先于 app.getPath('userData')
   */
  constructor(deps) {
    this.app = deps && deps.app;
    this.configPath = (deps && deps.configPath) || '';
    this.userData =
      (deps && deps.userDataDir) || (this.app && this.app.getPath ? this.app.getPath('userData') : '');
    this.cfg = Object.assign({}, DEFAULTS);
    this.roots = [];
    this.timer = null;
  }

  loadConfig() {
    let cfg = {};
    try {
      cfg = parseJsonc(fs.readFileSync(this.configPath, 'utf8')) || {};
    } catch {
      /* 损坏则用默认 */
    }
    const d = (cfg && cfg.smart && cfg.smart.disk) || {};
    this.cfg = Object.assign({}, DEFAULTS, d || {});
    this.roots = resolveRoots(this.cfg.safeRoots, this.userData);
    return this.cfg;
  }

  start() {
    this.loadConfig();
    if (this.cfg.enabled === false) return;
    const iv = Math.max(60000, Number(this.cfg.intervalMs) || 600000);
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一轮清理：自己的临时文件/日志 + 允许根内的缓存子目录。异常静默吞掉。 */
  async tick() {
    try {
      this.loadConfig();
      if (!this.roots || this.roots.length === 0) return;
      const maxAgeMs = Number(this.cfg.pruneTempOlderThanDays || 7) * 24 * 60 * 60 * 1000;
      const now = Date.now();
      for (const root of this.roots) {
        if (!root || !isSafe(root, this.roots)) continue;
        if (!fs.existsSync(root)) continue;
        this.cleanRoot(root, maxAgeMs, now);
      }
    } catch {
      /* 静默跳过 */
    }
  }

  cleanRoot(root, maxAgeMs, now) {
    // 1) 根目录层 *.tmp + 旋转日志（只删这两类，不动其它文件）
    this.cleanTransient(root, maxAgeMs, now);
    // 2) 旋转日志只留最新 2 份
    this.pruneRotatedLogs(root);
    // 3) 已知缓存子目录：只清其中的临时/过期文件（不整目录删除，避免误伤运行中缓存）
    for (const sub of this.cfg.cleanCacheSubdirs || []) {
      const d = path.join(root, sub);
      if (fs.existsSync(d) && isSafe(d, this.roots)) this.cleanTransient(d, maxAgeMs, now);
    }
  }

  /** 只删 *.tmp（过期）与 旋转日志（app.log.N）；其它文件一律不动。双保险再校验 isSafe。 */
  cleanTransient(dir, maxAgeMs, now) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      const name = e.name;
      const isTmp = name.endsWith('.tmp');
      const isRotatedLog = /^app\.log\.\d+$/.test(name);
      if (!isTmp && !isRotatedLog) continue;
      try {
        const fp = path.join(dir, name);
        if (!isSafe(fp, this.roots)) continue; // 双保险
        const st = fs.statSync(fp);
        if (isTmp && now - st.mtimeMs > maxAgeMs) fs.unlinkSync(fp);
      } catch {
        /* 删除失败忽略 */
      }
    }
  }

  /** 旋转日志只保留最新 2 份（序号最小 = 最新）：app.log.1 / app.log.2 留，更老的删 */
  pruneRotatedLogs(dir) {
    try {
      const all = fs
        .readdirSync(dir)
        .filter((n) => /^app\.log\.\d+$/.test(n))
        .map((n) => ({ n, i: Number(n.slice('app.log.'.length)) }))
        .filter((x) => Number.isFinite(x.i))
        .sort((a, b) => a.i - b.i); // 升序：.1 最新、.N 最旧
      for (const x of all.slice(2)) {
        try {
          const fp = path.join(dir, x.n);
          if (isSafe(fp, this.roots)) fs.unlinkSync(fp);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

module.exports = { DiskCleanup, isSafe };
