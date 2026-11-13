'use strict';
/**
 * 阳飙 · 内存优化（应用层，只管阳飙自己）
 *
 * 对应需求「内存优化模块」的**应用层合规实现**：
 *   - 只优化阳飙这一个 Electron 进程的内存，绝不碰别的进程、不调系统 API、不挂内核钩子。
 *   - 周期性读取 process.getProcessMemoryInfo() 监控自身工作集/堆；
 *     超过阈值（warnMb）就尽力强制 GC + 清会话缓存，把内存压下去。
 *   - 全部异常内部吞掉：优化失败也不该把桌宠搞崩、不该弹窗、不该打扰用户。
 *
 * 强制 GC 仅在进程以 --expose-gc 启动时 global.gc 才存在；没有就静默跳过（不影响功能）。
 */

const { session } = require('electron');

const DEFAULTS = {
  enabled: true,
  // 轮询间隔
  intervalMs: 60 * 1000,
  // 工作集内存（常驻）超过此值（MB）主动回收一次（带 30s 冷却避免每轮都 GC）
  warnMb: 350,
  // 是否强制 GC（需 --expose-gc；否则忽略）
  forceGc: true,
  // 是否顺带清会话 HTTP 缓存（clearCache 会释放磁盘缓存占用的内存映射）
  clearCache: true,
};

/** 读自身内存信息；失败返回 null（调用方静默跳过） */
async function readMem() {
  try {
    if (typeof process.getProcessMemoryInfo !== 'function') return null;
    return await process.getProcessMemoryInfo();
  } catch {
    return null;
  }
}

/** 尽力回收一次：GC + 清会话缓存。任何一步失败都静默忽略。 */
async function trimNow(opts) {
  const o = opts || {};
  if (o.clearCache !== false) {
    try {
      const s = session && session.defaultSession ? session.defaultSession : null;
      if (s && typeof s.clearCache === 'function') await s.clearCache();
    } catch {
      /* ignore */
    }
  }
  if (o.forceGc !== false) {
    try {
      if (typeof global.gc === 'function') global.gc();
    } catch {
      /* ignore */
    }
  }
}

class MemoryOptimizer {
  /**
   * @param {object} deps
   * @param {import('electron').App} [deps.app]
   * @param {string} [deps.configPath] 用户配置文件路径（smart.memory 段）
   */
  constructor(deps) {
    this.app = deps && deps.app;
    this.configPath = (deps && deps.configPath) || '';
    this.cfg = Object.assign({}, DEFAULTS);
    this.timer = null;
    this.lastTrimAt = 0;
  }

  loadConfig() {
    let cfg = {};
    try {
      const { parseJsonc } = require('./jsonc');
      const fs = require('node:fs');
      cfg = parseJsonc(fs.readFileSync(this.configPath, 'utf8')) || {};
    } catch {
      /* 配置损坏：用默认，不阻塞 */
    }
    const m = (cfg && cfg.smart && cfg.smart.memory) || {};
    this.cfg = Object.assign({}, DEFAULTS, m || {});
    return this.cfg;
  }

  start() {
    this.loadConfig();
    if (this.cfg.enabled === false) return;
    const iv = Math.max(15000, Number(this.cfg.intervalMs) || 60000);
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一轮：读内存 → 超阈值则回收。异常全部静默吞掉（用户无感知）。 */
  async tick() {
    try {
      const m = await readMem();
      if (!m) return;
      const workingSetMb = (m.workingSetSize || 0) / 1048576;
      const warn = Number(this.cfg.warnMb) || 350;
      if (workingSetMb > warn) {
        const now = Date.now();
        // 冷却：GC 本身有开销，避免每轮都触发
        if (now - this.lastTrimAt > 30000) {
          this.lastTrimAt = now;
          await trimNow(this.cfg);
        }
      }
    } catch {
      /* 静默跳过：内存优化失败不该影响桌宠其它功能 */
    }
  }
}

module.exports = { MemoryOptimizer, trimNow, readMem };
