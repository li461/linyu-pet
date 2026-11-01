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
const { DEFS: SWITCH_DEFS } = require('./switches');

/** @type {Tray | null} */
let tray = null;

/**
 * 建托盘并挂菜单。
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {string} deps.appRoot 包根（图标在这下面）
 * @param {() => void} deps.onReload 重载配置
 * @param {() => void} deps.onQuit 退出
 * @param {(petId: string, size: number) => void} deps.onPetSize 这只宠物的大小
 * @param {(petId: string, fixed: boolean) => void} deps.onPetFixed 这只宠物是否固定不动
 * @param {(key: string, value: boolean, petId: string) => object} deps.onSwitchChange 逐项开关：写盘 + 定向下发
 * @param {() => Array<{id: string, name: string, size: number, fixed: boolean, switches: object, visible: boolean}>} deps.petList 每只宠物的完整设置（托盘按它画子树）
 * @param {(petId: string, visible: boolean) => void} deps.onPetVisibilityChange 单只显隐
 * @param {(visible: boolean) => void} deps.onAllVisibilityChange 全部显隐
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
 * 一只宠物的子菜单：显示 / 大小 / 固定不动 / 六项功能开关。
 *
 * 为什么做成"每只一棵子树"：两个形象的需求完全不同——阳飙可以到处走、会说话，
 * 凌宇可以安静站着、不吭声。之前这些是全菜单共用一份，改一只必然连坐另一只。
 * 现在每一项都带 petId 下发（见 deps.onSwitchChange(key, value, petId)），互不串味。
 *
 * @param {object} p petList() 的一项
 * @param {object} deps
 * @returns {Electron.MenuItemConstructorOptions}
 */
function petSubmenu(p, deps) {
  const shown = p.visible !== false;
  const sw = p.switches && typeof p.switches === 'object' ? p.switches : {};
  const size = Number(p.size) > 0 ? Number(p.size) : 420;
  return {
    label: (shown ? '' : '（已隐藏）') + (p.name || p.id),
    submenu: [
      {
        label: '显示在桌面',
        type: 'checkbox',
        checked: shown,
        click: (item) => {
          if (typeof deps.onPetVisibilityChange === 'function') deps.onPetVisibilityChange(p.id, item.checked);
          refresh(deps);
        },
      },
      { type: 'separator' },
      {
        label: '大小',
        submenu: SIZE_PRESETS.map((preset) => ({
          label: `${preset.label}（${preset.size}px）`,
          type: 'radio',
          checked: Math.abs(size - preset.size) < 1,
          click: () => {
            if (typeof deps.onPetSize === 'function') deps.onPetSize(p.id, preset.size);
            refresh(deps);
          },
        })),
      },
      {
        label: '固定不动（不主动走动）',
        type: 'checkbox',
        checked: p.fixed === true,
        click: (item) => {
          if (typeof deps.onPetFixed === 'function') deps.onPetFixed(p.id, item.checked);
          refresh(deps);
        },
      },
      { type: 'separator' },
      {
        label: '功能开关',
        submenu: SWITCH_DEFS.map((def) => ({
          label: def.label,
          type: 'checkbox',
          checked: sw[def.key] !== false,
          toolTip: def.hint,
          click: (item) => {
            // 第三个参数 petId = 只改这一只，另一只一行不动
            if (typeof deps.onSwitchChange === 'function') deps.onSwitchChange(def.key, item.checked, p.id);
            refresh(deps);
          },
        })),
      },
    ],
  };
}

/**
 * 重算菜单（状态变了就调一次）。
 * @param {object} deps 同 createTray
 */
function refresh(deps) {
  if (!tray || tray.isDestroyed()) return;
  const state = readState(deps.app);
  // 显隐与各项设置都**按宠物**算，不再"所有窗口一起开关"。
  const petList = typeof deps.petList === 'function' ? deps.petList() : [];
  const isShown = (p) => p.visible !== false;
  const anyVisible = petList.some(isShown);

  const template = [
    {
      // 顶部保留一个"一锅端"的开关：想彻底清空桌面时不用一只只点
      label: anyVisible ? '全部隐藏' : '全部显示',
      click: () => {
        if (typeof deps.onAllVisibilityChange === 'function') deps.onAllVisibilityChange(!anyVisible);
        refresh(deps);
      },
    },
    { type: 'separator' },
    // 每只一棵子树：改阳飙的不会动到凌宇
    ...(petList.length ? petList.map((p) => petSubmenu(p, deps)) : [{ label: '（配置里没有宠物）', enabled: false }]),
    { type: 'separator' },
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
  // 托盘提示带上显隐状态：宠物全被藏起来时桌面上什么都看不到，唯一的线索就是这里
  // （否则用户会以为程序崩了，去开任务管理器）。
  const hiddenCount = petList.length - petList.filter(isShown).length;
  tray.setToolTip(
    hiddenCount === 0
      ? '阳飙 · 桌宠'
      : hiddenCount === petList.length
        ? '阳飙 · 桌宠（已全部隐藏，点这里恢复）'
        : `阳飙 · 桌宠（${hiddenCount} 只已隐藏）`,
  );
}

/**
 * 显示/隐藏（单击托盘图标）——"一锅端"语义，逐只控制在上面那个子菜单里。
 * @param {object} deps
 */
function toggleVisible(deps) {
  const petList = typeof deps.petList === 'function' ? deps.petList() : [];
  const anyVisible = petList.some((p) => p.visible !== false);
  if (typeof deps.onAllVisibilityChange === 'function') deps.onAllVisibilityChange(!anyVisible);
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
