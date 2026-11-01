'use strict';
/**
 * 托盘菜单 —— 独立包必需的"门口"。
 *
 * 原版跑在 DSH 里，开关都在 DSH 的设置页上；阳飙独立之后没有宿主页面，
 * 所以把常用开关收进托盘：显隐 / 大小 / 固定不动 / 开机自启 / 重载配置 / 打开配置文件 / 退出。
 * 改动写 state.json，不碰用户手写的配置文件。
 */

const { Menu, Tray, nativeImage, shell } = require('electron');
const path = require('node:path');

const { SIZE_PRESETS, readState, writeState } = require('./settings');
const { DEFS: SWITCH_DEFS, readSwitches } = require('./switches');

/** @type {Tray | null} */
let tray = null;

/**
 * 建托盘并挂菜单。
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {string} deps.appRoot 包根（图标在这下面）
 * @param {() => void} deps.onReload 重载配置
 * @param {() => void} deps.onQuit 退出
 * @param {() => Electron.BrowserWindow[]} deps.petWindows 当前宠物窗口
 * @param {(size: number) => void} deps.onSizeChange
 * @param {(fixed: boolean) => void} deps.onFixedChange
 * @param {(key: string, value: boolean) => object} deps.onSwitchChange 逐项开关：写盘 + 即时下发
 * @param {string} deps.configPath 用户配置文件路径
 */
function createTray(deps) {
  const iconPath = path.join(deps.appRoot, 'assets', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 20, height: 20 }));
  tray.setToolTip('阳飙 · 桌宠');
  tray.on('click', () => toggleVisible(deps));
  refresh(deps);
  return tray;
}

/**
 * 重算菜单（状态变了就调一次）。
 * @param {object} deps 同 createTray
 */
function refresh(deps) {
  if (!tray || tray.isDestroyed()) return;
  const state = readState(deps.app);
  const sw = readSwitches(deps.app);
  const windows = deps.petWindows().filter((w) => w && !w.isDestroyed());
  const visible = windows.some((w) => w.isVisible());
  const currentSize = Number(state.size) || 420;

  const template = [
    {
      label: visible ? '隐藏阳飙' : '显示阳飙',
      click: () => toggleVisible(deps),
    },
    { type: 'separator' },
    {
      label: '大小',
      submenu: SIZE_PRESETS.map((preset) => ({
        label: `${preset.label}（${preset.size}px）`,
        type: 'radio',
        checked: Math.abs(currentSize - preset.size) < 1,
        click: () => {
          writeState(deps.app, { size: preset.size });
          deps.onSizeChange(preset.size);
          refresh(deps);
        },
      })),
    },
    {
      label: '固定不动（不主动走动）',
      type: 'checkbox',
      checked: state.fixed === true,
      click: (item) => {
        writeState(deps.app, { fixed: item.checked });
        deps.onFixedChange(item.checked);
        refresh(deps);
      },
    },
    {
      // 逐项开关：每一项独立、互不影响，点一下立刻生效（不重建窗口、不重载页面）
      label: '功能开关',
      submenu: SWITCH_DEFS.map((def) => ({
        label: def.label,
        type: 'checkbox',
        checked: sw[def.key] !== false,
        toolTip: def.hint,
        click: (item) => {
          const next = deps.onSwitchChange(def.key, item.checked);
          refresh(deps);
          if (next) console.log(`[tray] 开关 ${def.key} -> ${item.checked}`);
        },
      })),
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: state.autoStart === true,
      click: (item) => {
        writeState(deps.app, { autoStart: item.checked });
        applyAutoStart(deps.app, item.checked);
        refresh(deps);
      },
    },
    { type: 'separator' },
    { label: '重载配置', click: () => deps.onReload() },
    {
      label: '打开配置文件',
      click: () => {
        shell.showItemInFolder(deps.configPath);
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => deps.onQuit() },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

/**
 * 显示/隐藏。
 * @param {object} deps
 */
function toggleVisible(deps) {
  const windows = deps.petWindows().filter((w) => w && !w.isDestroyed());
  if (windows.length === 0) return;
  const visible = windows.some((w) => w.isVisible());
  for (const win of windows) {
    if (visible) win.hide();
    else win.showInactive();
  }
  refresh(deps);
}

/**
 * 开机自启开关（Windows 写注册表 Run 项，由 Electron 代劳）。
 * @param {import('electron').App} app
 * @param {boolean} enabled
 */
function applyAutoStart(app, enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      // 打包后 execPath 就是阳飙自己；开发态（electron.exe）带上入口参数才能起来
      args: app.isPackaged ? [] : [path.resolve(app.getAppPath())],
    });
  } catch (error) {
    console.error('[tray] 设置开机自启失败：', error && error.message);
  }
}

/** 退出时收摊 */
function destroyTray() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

module.exports = { createTray, refresh, applyAutoStart, destroyTray };
