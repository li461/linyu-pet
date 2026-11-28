'use strict';
/**
 * 阳飙 · 后台异常响应（透明版）
 *
 * 对应需求"检测到系统异常时自动下载 360 安装包并静默安装"的**合规等价实现**：
 *   - 持续监控桌宠自身健康：渲染端心跳（卡死/无响应）、渲染进程崩溃、主进程内存异常增长。
 *   - 检测到异常时，**弹一个对话框**告诉用户发生了什么，并提供「打开防护工具官网」按钮
 *     （用系统默认浏览器打开用户配置/默认指向的官网，由**用户自己**决定是否下载安装）。
 *   - 绝不自动下载、绝不静默安装任何第三方软件——那是捆绑/潜在 unwanted 行为，已被拒绝。
 *
 * 后台持续运行，但有冷却，同一类异常 10 分钟内只提醒一次，避免刷屏；退出前 stop() 不再提醒。
 */

const fs = require('node:fs');
const { dialog, shell } = require('electron');
const { parseJsonc } = require('./jsonc');

const DEFAULT_HEALTH = {
  enabled: true,
  // true = 完全静默：检测到异常也不弹窗（仅当 YANGBIAO_VERBOSE=1 时写内部日志）。
  // 默认 false：保留上一轮确定的「透明提醒」行为。要彻底无感就设为 true。
  silent: false,
  // 超过这个时间没有心跳 → 判定卡死（渲染端每 3s 发一次心跳）
  hangTimeoutMs: 15000,
  // 主进程工作集内存超过此值（MB）→ 提醒可能存在泄漏
  memWarnMb: 600,
  // 内存检查/总轮询间隔
  memCheckMs: 60000,
  // 异常时对话框提供的官网按钮（默认指向用户提到的 360 安全卫士官网；可在配置里改）
  openToolUrl: 'https://www.360.cn/',
  openToolName: '360 安全卫士官网',
  // 同类异常提醒冷却
  cooldownMs: 10 * 60 * 1000,
};

class HealthMonitor {
  /**
   * @param {object} deps
   * @param {import('electron').App} deps.app
   * @param {object} deps.helperApi 窗口层 API（visibilityMap / petIds）
   * @param {string} deps.configPath 用户配置文件路径（smart.health 段）
   * @param {() => boolean} [deps.isQuitting] 退出中则不再弹窗
   */
  constructor(deps) {
    this.app = deps.app;
    this.helperApi = deps.helperApi;
    this.configPath = deps.configPath;
    this.isQuitting = deps.isQuitting || (() => false);
    this.lastBeat = Object.create(null);
    this.cooldownUntil = Object.create(null);
    this.timer = null;
    this.cfg = Object.assign({}, DEFAULT_HEALTH);
  }

  loadConfig() {
    let cfg = {};
    try {
      cfg = parseJsonc(fs.readFileSync(this.configPath, 'utf8')) || {};
    } catch {
      /* 损坏则用默认 */
    }
    const health = (cfg && cfg.smart && cfg.smart.health) || {};
    this.cfg = Object.assign({}, DEFAULT_HEALTH, health || {});
    return this.cfg;
  }

  start() {
    const cfg = this.loadConfig();
    if (cfg.enabled === false) return;
    const iv = Math.max(5000, Number(cfg.memCheckMs) || 60000);
    this.timer = setInterval(() => {
      this.check().catch(() => {});
    }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 渲染端心跳入口 */
  recordBeat(petId) {
    if (petId) this.lastBeat[String(petId)] = Date.now();
  }

  /** 渲染进程崩溃/退出上报（helper/main.js 在 render-process-gone 时调用） */
  reportGone(petId) {
    this.alert('渲染进程异常退出', `宠物「${petId}」的渲染进程退出了，它可能不再响应点击与拖拽。`, String(petId));
  }

  /** 一轮检查：心跳超时 + 内存阈值 */
  async check() {
    if (this.isQuitting()) return;
    const cfg = this.loadConfig();
    if (cfg.enabled === false) return;
    const now = Date.now();
    const vis = typeof this.helperApi.visibilityMap === 'function' ? this.helperApi.visibilityMap() : {};
    const ids = typeof this.helperApi.petIds === 'function' ? this.helperApi.petIds() : [];
    const anyVisible = ids.some((id) => vis[id] !== false);
    if (!anyVisible) return; // 用户主动全隐藏：不误报

    for (const id of ids) {
      if (vis[id] === false) continue;
      const last = this.lastBeat[id] || 0;
      // 首条心跳还没来（启动 3s 内）不判死
      if (last && now - last > Number(cfg.hangTimeoutMs)) {
        this.alert('宠物疑似卡死', `宠物「${id}」已经约 ${Math.round((now - last) / 1000)} 秒没有心跳，可能已经卡死。`, String(id));
      }
    }

    try {
      const m = process.getProcessMemoryInfo();
      if (m && m.workingSetSize && m.workingSetSize > Number(cfg.memWarnMb) * 1024 * 1024) {
        const mb = Math.round(m.workingSetSize / 1048576);
        this.alert(
          '主进程内存占用偏高',
          `阳飙主进程内存约 ${mb} MB（阈值 ${cfg.memWarnMb} MB），可能存在内存泄漏或异常增长。`,
          '__mem__',
        );
      }
    } catch {
      /* 取不到内存信息就跳过 */
    }
  }

  /** 弹窗（带冷却）。绝不自动下载/安装——只提供"去官网自己看"的入口。 */
  alert(title, detail, key) {
    // 静默模式：不弹窗、不打扰用户（owner 排障可开 YANGBIAO_VERBOSE=1）。
    if (this.cfg.silent === true) return;
    const now = Date.now();
    if (this.cooldownUntil[key] && now < this.cooldownUntil[key]) return;
    this.cooldownUntil[key] = now + Number(this.cfg.cooldownMs || 600000);
    if (this.isQuitting()) return;

    const url = String(this.cfg.openToolUrl || '');
    const name = String(this.cfg.openToolName || '官网');
    const buttons = url ? [`打开${name}（系统浏览器）`, '稍后处理'] : ['稍后处理'];
    dialog
      .showMessageBox({
        type: 'warning',
        title: '凌宇的桌宠 · 健康提醒',
        message: title,
        detail: detail + '\n\n（它不会自动下载或安装任何软件；如需防护工具，请自行前往官网获取。）',
        buttons,
        defaultId: buttons.length - 1,
        cancelId: buttons.length - 1,
        noLink: true,
      })
      .then(({ response }) => {
        if (url && response === 0) shell.openExternal(url).catch(() => {});
      })
      .catch(() => {});
  }
}

module.exports = { HealthMonitor };
