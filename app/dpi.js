'use strict';
/**
 * 主屏缩放决策 —— 必须在 app ready **之前**跑完。
 *
 * 背景（这段是原版踩出来的，照抄继承）：Windows 上多显示器异构缩放时，Electron 的
 * DIP 坐标系与物理像素在跨屏边界会有取整漂移，宠物被拖到另一块屏时尺寸/位置会跳。
 * 解法是把全局缩放线性化成 1（1 逻辑像素 = 1 物理像素），再用真实主屏 scaleFactor
 * 把宠物尺寸补偿回去。
 *
 * 两个硬约束决定了本文件必须独立存在：
 *   1. `force-device-scale-factor` 只能在 ready 前 appendSwitch —— 而窗口层（helper/main.js）
 *      是被入口在 ready 之后 require 的，那时再设已经无效；
 *   2. scaleFactor 在 ready 前拿不到 —— 只能 spawn 一个自己的探测子进程（只打印缩放就退出），
 *      结果落盘缓存，之后每次启动零开销。
 *
 * 所以：决策与 appendSwitch 在这里做，窗口层只从环境变量读结果
 * （YANGBIAO_DSF_DECIDED / YANGBIAO_PRIMARY_SCALE / YANGBIAO_FORCED_SCALE）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** 探测子进程的输出标记 */
const DPI_MARK = 'yangbiao-primary-scale:';

/**
 * 缓存文件路径。
 * @param {string} userDataDir
 */
function cacheFile(userDataDir) {
  return path.join(userDataDir, 'primary-scale.json');
}

/**
 * 读缓存的 scaleFactor（0 = 无缓存/坏文件）。
 * @param {string} userDataDir
 * @returns {number}
 */
function readCache(userDataDir) {
  try {
    const value = Number(JSON.parse(fs.readFileSync(cacheFile(userDataDir), 'utf8')).scaleFactor);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * 写缓存。
 * @param {string} userDataDir
 * @param {number} value
 */
function writeCache(userDataDir, value) {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(cacheFile(userDataDir), JSON.stringify({ scaleFactor: value }), 'utf8');
  } catch (error) {
    console.error('[dpi] 写缓存失败：', error && error.message);
  }
}

/**
 * 从探测输出里抓 scaleFactor。
 * @param {string} text
 * @returns {number}
 */
function parseProbeOutput(text) {
  const m = new RegExp(DPI_MARK + '([0-9.]+)').exec(String(text || ''));
  const value = m ? Number(m[1]) : 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 拉起探测子进程（同一个可执行文件 + 同一个入口，靠命令行开关走"只打印就退出"分支）。
 * @param {import('electron').App} app
 * @returns {number} 主屏 scaleFactor（0 = 探测失败）
 */
function probe(app, userDataDir) {
  const args = app.isPackaged
    ? ['--yangbiao-dpi-probe']
    : [app.getAppPath(), '--yangbiao-dpi-probe'];
  const options = {
    env: Object.assign({}, process.env, {
      YANGBIAO_DPI_PROBE: '1',
      YANGBIAO_BRIDGE: '0',
      YANGBIAO_SMOKE: '0',
      YANGBIAO_DSF_DECIDED: '0',
    }),
    timeout: 8000,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  let out = '';
  try {
    out = execFileSync(process.execPath, args, options);
  } catch (error) {
    // 只认 stdout，不认退出码：不开窗口的 Electron 进程 app.exit() 在 Windows 上偶发
    // 0xC0000005（退出期访问违例），但值早就打出来了，丢掉纯属浪费一次冷启动。
    out = error && error.stdout ? String(error.stdout) : '';
    if (!parseProbeOutput(out)) {
      console.error('[dpi] 探测失败：', String((error && error.message) || error).split('\n')[0]);
      return 0;
    }
  }
  const value = parseProbeOutput(out);
  if (value > 0) writeCache(userDataDir, value);
  return value;
}

/**
 * 决策：返回 {primary, forced}，并在需要时 appendSwitch。
 * `forced` = 实际生效的强制缩放（0 = 不启用线性化，退回 Electron 默认的逐屏 DIP）。
 *
 * @param {import('electron').App} app
 * @param {string} userDataDir
 * @returns {{primary: number, forced: number}}
 */
function decide(app, userDataDir) {
  // 排障开关：YANGBIAO_FORCE_DSF=0 关闭本机制；正数 = 强制该值
  if (process.env.YANGBIAO_FORCE_DSF === '0') return { primary: 0, forced: 0 };
  const cached = readCache(userDataDir);
  if (!cached && app.isPackaged) {
    // 打包后**不 spawn 探测子进程**：GUI 子进程在部分机器上会被安全软件卡住（实测挂死，
    // 表现是"双击没反应"且没有日志）。首次启动先用系统默认的逐屏 DIP 渲染，
    // ready 之后再把真实 scaleFactor 写进缓存，第二次启动自动用上线性化。
    return { primary: 0, forced: 0 };
  }
  const primary = cached || probe(app, userDataDir);
  console.log(`[dpi] ${cached ? '缓存命中' : '探测'} primary=${primary} 累计 ${Math.round(process.uptime() * 1000)}ms`);
  const override = Number(process.env.YANGBIAO_FORCE_DSF);
  const forced = Number.isFinite(override) && override > 0 ? override : primary > 0 ? 1 : 0;
  if (forced > 0) app.commandLine.appendSwitch('force-device-scale-factor', String(forced));
  return { primary, forced };
}

/**
 * ready 之后补写主屏缩放缓存（首次启动没有缓存时调用）。
 * 此时若线性化没启用（forced=0），screen API 报的就是真实缩放。
 * @param {import('electron').App} app
 * @param {string} userDataDir
 * @param {import('electron').Screen} screen
 */
function rememberPrimaryScale(app, userDataDir, screen) {
  if (readCache(userDataDir) > 0) return;
  try {
    const value = screen.getPrimaryDisplay().scaleFactor;
    if (Number.isFinite(value) && value > 0) {
      writeCache(userDataDir, value);
      console.log(`[dpi] 记录主屏缩放 ${value}（下次启动启用线性化）`);
    }
  } catch (error) {
    console.error('[dpi] 记录缩放失败：', error && error.message);
  }
}

module.exports = { DPI_MARK, decide, parseProbeOutput, readCache, writeCache, rememberPrimaryScale };
