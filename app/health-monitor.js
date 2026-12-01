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
  // 系统唤醒后的宽限期：这段时间内一律不判死。
  // 睡眠期间整个进程被冻住，渲染端不可能发心跳，醒来后墙钟又一下跳几十分钟——
  // 不设宽限就会在每次休眠恢复后误报「疑似卡死」（实测就是这样）。
  resumeGraceMs: 30000,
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
    /** 上一轮检查的时间，用来识别「机器睡过/被冻过」造成的墙钟跳变 */
    this.lastCheckAt = 0;
    /** 上一轮各宠物的可见状态，用于识别 隐藏→显示 的切换 */
    this.prevVisible = Object.create(null);
    /** 宽限期截止时间（唤醒后短暂豁免判死） */
    this.graceUntil = 0;
    /** 当前是否处于系统挂起状态 */
    this.suspended = false;
    /** powerMonitor 监听器句柄，stop() 时解绑 */
    this.powerHandlers = null;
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
    this.attachPowerEvents(cfg);
    const iv = Math.max(5000, Number(cfg.memCheckMs) || 60000);
    this.timer = setInterval(() => {
      this.check().catch(() => {});
    }, iv);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.powerHandlers) {
      try {
        const { powerMonitor } = require('electron');
        powerMonitor.removeListener('suspend', this.powerHandlers.onSuspend);
        powerMonitor.removeListener('resume', this.powerHandlers.onResume);
        powerMonitor.removeListener('unlock-screen', this.powerHandlers.onResume);
      } catch {
        /* 解绑失败无所谓：进程都要退了 */
      }
      this.powerHandlers = null;
    }
  }

  /**
   * 订阅系统电源事件（Electron 33 在 Windows 上用 WM_POWERBROADCAST 实现，可用）。
   *
   * 为什么要这个：休眠时整个进程被冻住，渲染端心跳必然中断；恢复后 Date.now() 一下
   * 跳掉睡眠时长，`now - lastBeat` 立刻远超 15s 阈值 → 误报「宠物疑似卡死」。
   * 醒来先刷基准、再给 resumeGraceMs 宽限，宽限内一律不判死。
   */
  attachPowerEvents(cfg) {
    if (this.powerHandlers) return;
    let powerMonitor;
    try {
      ({ powerMonitor } = require('electron'));
    } catch {
      return; // 非 Electron 环境（单测/纯 node）直接跳过
    }
    if (!powerMonitor || typeof powerMonitor.on !== 'function') return;

    const graceMs = Math.max(5000, Number(cfg && cfg.resumeGraceMs) || DEFAULT_HEALTH.resumeGraceMs);
    const onSuspend = () => {
      this.suspended = true;
    };
    const onResume = () => {
      this.suspended = false;
      this.graceUntil = Date.now() + graceMs;
      this.resetBaselines();
      this.lastCheckAt = Date.now();
    };
    try {
      powerMonitor.on('suspend', onSuspend);
      powerMonitor.on('resume', onResume);
      // 锁屏解锁同理会有一段「计时器被降频」的窗口，给同样的宽限（不当作挂起）
      powerMonitor.on('unlock-screen', onResume);
      this.powerHandlers = { onSuspend, onResume };
    } catch {
      /* 事件注册失败不影响主流程：还有 check() 里的墙钟兜底 */
    }
  }

  /** 把所有「已经在打心跳」的宠物基准刷到此刻；从没打过心跳的不建条目（保留启动期不判死） */
  resetBaselines() {
    const now = Date.now();
    for (const id of Object.keys(this.lastBeat)) this.lastBeat[id] = now;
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
    const graceMs = Math.max(5000, Number(cfg.resumeGraceMs) || DEFAULT_HEALTH.resumeGraceMs);

    // ① 正在挂起 / 刚被唤醒：心跳断是必然的，刷基准后直接放弃这一轮
    if (this.suspended || now < this.graceUntil) {
      this.resetBaselines();
      this.lastCheckAt = now;
      return;
    }

    // ② 墙钟跳变兜底：电源事件没送到（快速启动、混合睡眠）时，两轮检查的间隔会被拉长。
    //    正常轮询是 memCheckMs 一次；间隔超过「1.5 轮 + 一个卡死阈值」说明主进程自己
    //    都没在跑（机器睡过/被系统冻过），这跟渲染端卡死是两件事，不能拿来判死。
    //    留 0.5 轮余量，是为了兜住「只睡了两分钟」这种短睡眠。
    const iv = Math.max(5000, Number(cfg.memCheckMs) || 60000);
    const jumpLimit = iv * 1.5 + Number(cfg.hangTimeoutMs || DEFAULT_HEALTH.hangTimeoutMs);
    if (this.lastCheckAt && now - this.lastCheckAt > jumpLimit) {
      this.resetBaselines();
      this.lastCheckAt = now;
      return;
    }
    this.lastCheckAt = now;

    const vis = typeof this.helperApi.visibilityMap === 'function' ? this.helperApi.visibilityMap() : {};
    const ids = typeof this.helperApi.petIds === 'function' ? this.helperApi.petIds() : [];
    const anyVisible = ids.some((id) => vis[id] !== false);
    if (!anyVisible) {
      // 用户主动全隐藏：不误报。但要把可见状态记下来，
      // 否则重新显示时识别不出「隐藏→显示」，会拿过期时间戳误判。
      for (const id of ids) this.prevVisible[id] = false;
      return;
    }

    for (const id of ids) {
      // ③ 隐藏→显示 的瞬间：隐藏期间 Chromium 会把定时器降频（后台节流，最慢 1 分钟一拍），
      //    旧时间戳已经过期，但宠物是好的。显示这一刻重新计时。
      if (vis[id] === false) {
        this.prevVisible[id] = false;
        continue;
      }
      if (this.prevVisible[id] === false && this.lastBeat[id]) this.lastBeat[id] = now;
      this.prevVisible[id] = true;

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
