'use strict';
/**
 * 阳飙 · 资源优化（应用层）
 *
 * 对应需求"编写内存与硬盘优化代码，提升系统资源利用率"的**应用层等价实现**：
 *   - 只优化阳飙自己，不碰系统级内存/磁盘（避免把系统搞不稳）。
 *   - 周期性（默认 5 分钟）做三件事：
 *       1) 清理会话 HTTP 缓存（session.clearCache）——空闲时不再占着磁盘缓存；
 *       2) 尽力触发一次 GC（仅当进程以 --expose-gc 启动；没有就静默跳过）；
 *       3) 清理本程序 userData 目录内的过期临时文件 / 旧日志（绝不递归到系统其它目录）。
 *
 * 返回 stop() 以便退出时停止。所有异常都在内部吞掉——优化永远不该把桌宠搞崩。
 */

const fs = require('node:fs');
const path = require('node:path');
const { session } = require('electron');

const DEFAULTS = {
  intervalMs: 5 * 60 * 1000,
  // 清理超过这么旧的 .tmp / 旋转日志（天）
  pruneTempOlderThanDays: 7,
};

/**
 * 清理 userData 内两类自己产生的临时文件：
 *   - 失败原子写留下的 *.tmp（settings state 写入时有 tmp 过渡）
 *   - 旧日志 app.log.N（轮转备份，超过 2 份就删最旧的）
 * 只扫描 userData 这一层 + 已知子目录，绝不向上或跨系统目录递归。
 * @param {string} userData
 */
function pruneOwnTemp(userData, maxAgeDays) {
  if (!userData || !fs.existsSync(userData)) return;
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const cleanDir = (dir) => {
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
        const st = fs.statSync(fp);
        if (now - st.mtimeMs > maxAgeMs) fs.unlinkSync(fp);
      } catch {
        /* 删除失败忽略 */
      }
    }
  };
  cleanDir(userData);
  // 已知的子目录（缓存/日志可能在这里），逐目录清，不盲目递归
  for (const sub of ['cache', 'logs', 'GPUCache', 'Code Cache']) {
    const d = path.join(userData, sub);
    if (fs.existsSync(d)) cleanDir(d);
  }
  // 旋转日志只保留最新 2 份（app.log.1 / app.log.2 序号最小=最新），更老的删掉
  try {
    const all = fs
      .readdirSync(userData)
      .filter((n) => /^app\.log\.\d+$/.test(n))
      .map((n) => ({ n, i: Number(n.slice('app.log.'.length)) }))
      .filter((x) => Number.isFinite(x.i))
      .sort((a, b) => a.i - b.i);
    for (const x of all.slice(2)) {
      try {
        fs.unlinkSync(path.join(userData, x.n));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

async function run(userData, opts) {
  // 1) 会话缓存：释放空闲时占着的磁盘缓存（bounded，不会无限涨）
  try {
    const s = session && session.defaultSession ? session.defaultSession : null;
    if (s && typeof s.clearCache === 'function') await s.clearCache();
  } catch {
    /* ignore */
  }
  // 2) 尽力 GC（仅当 --expose-gc 启动；没有该 flag 时 global.gc 不存在，跳过）
  try {
    if (typeof global.gc === 'function') global.gc();
  } catch {
    /* ignore */
  }
  // 3) 清理自己的过期临时文件 / 旧日志
  try {
    pruneOwnTemp(userData, opts.pruneTempOlderThanDays);
  } catch {
    /* ignore */
  }
}

/**
 * 启动周期性资源优化。
 * @param {import('electron').App} app
 * @param {{userDataDir?: string, intervalMs?: number, pruneTempOlderThanDays?: number}} [opts]
 * @returns {() => void} stop 函数
 */
function startResourceOptimizer(app, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const userData = o.userDataDir || (app && app.getPath ? app.getPath('userData') : '');
  const iv = Math.max(60000, Number(o.intervalMs) || DEFAULTS.intervalMs);
  // 启动后稍等一会儿先跑一次（让首次清理在桌宠稳定后发生）
  const kickoff = setTimeout(() => run(userData, o).catch(() => {}), 15000);
  if (kickoff.unref) kickoff.unref();
  const timer = setInterval(() => run(userData, o).catch(() => {}), iv);
  if (timer.unref) timer.unref();
  return () => {
    clearInterval(timer);
    clearTimeout(kickoff);
  };
}

module.exports = { startResourceOptimizer, pruneOwnTemp, run };
