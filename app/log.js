'use strict';
/**
 * 文件日志 —— 打包后 exe 是 Windows GUI 子系统程序，没有控制台，stdout 直接丢掉。
 * 用户报"双击没反应"时，唯一能拿到现场的就是这个文件。
 *
 * 位置：%APPDATA%\yangbiao\app.log（超过 1 MiB 滚成 app.log.1，只留一份旧的）
 * 开关：YANGBIAO_LOG=0 关闭
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;

/**
 * 把参数格式化成一行（对象走 JSON，错误取 stack 首行）。
 * @param {unknown[]} args
 * @returns {string}
 */
function format(args) {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

/**
 * 把 console 的四个通道同时写进日志文件。
 * @param {string} dir 用户数据目录
 * @returns {string} 日志文件路径
 */
function install(dir) {
  const file = path.join(dir, 'app.log');
  if (process.env.YANGBIAO_LOG === '0') return file;

  try {
    fs.mkdirSync(dir, { recursive: true });
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    /* 日志目录不可写就静默降级成只有控制台 */
  }

  const write = (level, args) => {
    try {
      // 错误日志默认不落盘（除非 YANGBIAO_VERBOSE=1）：用户无感知、不输出错误日志、不弹窗。
      // 正常的 I/W 信息日志仍照常保留，方便 owner 在需要时排查启动类问题。
      if (level === 'E' && process.env.YANGBIAO_VERBOSE !== '1') return;
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${level} ${format(args)}\n`);
    } catch {
      /* 写不进去就算了，绝不因为日志把应用搞崩 */
    }
  };

  for (const [name, level] of [
    ['log', 'I'],
    ['info', 'I'],
    ['warn', 'W'],
    ['error', 'E'],
  ]) {
    const original = console[name].bind(console);
    console[name] = (...args) => {
      original(...args);
      write(level, args);
    };
  }

  // 全局异常：打包运行且非 VERBOSE 时连内部错误日志都不写，确保用户无感知（详见 main.js 的处理）。
  process.on('uncaughtException', (error) => {
    if (process.env.YANGBIAO_VERBOSE === '1') write('E', ['未捕获异常：', error]);
  });
  process.on('unhandledRejection', (reason) => {
    if (process.env.YANGBIAO_VERBOSE === '1') write('E', ['未处理的 Promise 拒绝：', reason]);
  });

  return file;
}

module.exports = { install };
