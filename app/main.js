'use strict';
/**
 * 阳飙 · 独立桌宠 —— 应用入口。
 *
 * 它只做四件事，剩下的都交给 forked 来的窗口层（app/helper/main.js）：
 *   1. 定名与用户目录（%APPDATA%\yangbiao：配置、state.json、DPI 缓存都在这）
 *   2. 起本地宿主（app/host.js）—— 取代 DSH 的 WebServer，提供 config / 素材 / state
 *   3. 用环境变量把"宠物清单 + 配置地址"交给窗口层，然后 require 它
 *   4. 托盘菜单（显隐 / 大小 / 固定 / 自启 / 重载 / 退出）
 *
 * 和原版的进程结构严格一致：单进程 + 每只宠物一个透明小窗。没有 node 侧常驻轮询，
 * 空闲时 CPU ≈ 0（只有渲染端的 rAF 和 1s 一次的 /state 拉取，都是本机回环）。
 */

const path = require('node:path');

const { app, BrowserWindow, dialog, screen } = require('electron');

const { PetHost } = require('./host');
const { ensureConfig, readState, readPositions, applyStateOverlay } = require('./settings');
const switches = require('./switches');
const trayApi = require('./tray');
const { install: installLog } = require('./log');

/** 包根（开发态 = 仓库根；打包后 = asar 根） */
const APP_ROOT = path.resolve(__dirname, '..');

/** DPI 探针子进程：由窗口层在 ready 前 spawn，只打印主屏缩放就退出，不能走完整启动 */
// 两个条件都要认：命令行开关（父进程 spawn 时传的）与环境变量（dpi.js 注入）。
// 只看命令行会漏：打包后 Chromium 可能吞掉未知的裸开关参数，子进程便会重新走完整启动，
// 而它又没有缓存 → 再 spawn 一个 → 递归。这是实测踩过的坑。
const IS_DPI_PROBE =
  process.argv.includes('--yangbiao-dpi-probe') || process.env.YANGBIAO_DPI_PROBE === '1';

// 必须在任何 getPath('userData') 之前定名：否则 Chromium profile 会落到 %APPDATA%\Electron
// （所有以脚本方式启动的 Electron 共用的公共目录）。名字用中文、路径用 ASCII，两边都要。
app.setName('阳飙');
app.setPath('userData', path.join(app.getPath('appData'), 'yangbiao'));

if (IS_DPI_PROBE) {
  // 交给窗口层的探针分支：它读 screen.getPrimaryDisplay().scaleFactor 打印后自行退出
  require('./helper/main.js');
} else {
  // Chromium 原生 stderr 噪音：每解码一次 VP9+alpha 素材就打一条
  //   `ffmpeg_common.cc(970) Unsupported pixel format: -1`
  // 动画是"一段一个文件"、随机链每 10 秒左右换一段，于是这条就成了每 10 秒一次的节拍器。
  // 它是无害的（画面、透明度都正常），而且**永远进不了 app.log**（app.log 只收我们自己 console 的输出；
  // 这条是 Chromium 的 native stderr，双击启动时根本没有终端接它）——但一从命令行跑就刷屏。
  // --log-level=3 只保留 FATAL，把 ERROR 档的这些噪音一起压掉。
  // 排障要看全量日志时置 YANGBIAO_VERBOSE=1 即可恢复。
  if (process.env.YANGBIAO_VERBOSE !== '1') app.commandLine.appendSwitch('log-level', '3');
  // 透明分层窗口在 Windows 的 DWM 硬件合成下有黑边/覆盖丢失的缺陷，改走软件合成。
  // 同 appendSwitch 一样，这条也只能在 ready 前调用。
  if (process.platform === 'win32') {
    app.disableHardwareAcceleration();
    process.env.YANGBIAO_GPU_DECIDED = '1';
  }
  // 主屏缩放决策必须赶在 ready 之前（appendSwitch 只在 ready 前有效）：
  // 结果经环境变量交给窗口层，它据此算宠物尺寸补偿。
  const dsf = require('./dpi').decide(app, app.getPath('userData'));
  process.env.YANGBIAO_DSF_DECIDED = '1';
  process.env.YANGBIAO_PRIMARY_SCALE = String(dsf.primary);
  process.env.YANGBIAO_FORCED_SCALE = String(dsf.forced);
  main();
}

function main() {
  /** @type {PetHost | null} */
  let host = null;
  let quitting = false;

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    for (const win of petWindows()) if (!win.isDestroyed()) win.showInactive();
  });

  /** 当前所有宠物窗口 */
  function petWindows() {
    return BrowserWindow.getAllWindows();
  }

  /** 重载全部宠物窗口（配置改动后由宿主 /reload 触发） */
  function reloadWindows() {
    for (const win of petWindows()) {
      if (!win.isDestroyed()) win.webContents.reload();
    }
  }

  app.whenReady().then(async () => {
    // 打包后没有控制台：日志落 %APPDATA%\yangbiao\app.log，出问题先看它
    installLog(app.getPath('userData'));
    // 首次启动（没有缩放缓存）时把真实主屏缩放记下来，下次启动才启用 DPI 线性化
    require('./dpi').rememberPrimaryScale(app, app.getPath('userData'), screen);
    console.log('[yangbiao] 启动 ' + app.getVersion() + (app.isPackaged ? ' (packaged)' : ' (dev)') + ' uptime=' + Math.round(process.uptime() * 1000) + 'ms');

    let configPath;
    try {
      configPath = ensureConfig(app, APP_ROOT);
    } catch (error) {
      dialog.showErrorBox('阳飙启动失败', `配置文件初始化失败：\n${error.message}`);
      app.exit(1);
      return;
    }

    const state = readState(app);

    host = new PetHost({
      configPath,
      appRoot: APP_ROOT,
      // 托盘改的尺寸/固定开关是 overlay：配置文件始终由用户掌握
      applyOverlay: (merged) => applyStateOverlay(merged, readState(app)),
      // 逐项开关：宿主每次生成配置时现读，托盘一改、重载一下就是新的
      getSwitches: () => switches.readSwitches(app),
      onReload: () => reloadWindows(),
      log: (line) => console.log(line),
    });

    try {
      await host.start(3080);
    } catch (error) {
      dialog.showErrorBox('阳飙启动失败', `本地服务起不来：\n${error.message}`);
      app.exit(1);
      return;
    }

    const pets = host.petsList;
    if (pets.length === 0) {
      dialog.showErrorBox('阳飙启动失败', `配置里没有宠物：\n${configPath}`);
      app.exit(1);
      return;
    }

    // 交给窗口层的三件东西：宠物清单、配置地址、宿主 PID（宿主没了窗口层会自己退）
    process.env.YANGBIAO_PETS = JSON.stringify(pets.map((pet) => ({ id: pet.id, size: pet.size })));
    // 上次运行留下的落点（每只宠物一条 {rx, ry} 比例）：窗口层塞进 URL query，渲染端首帧就按它摆，
    // 不再每次都回角落。空对象 / 缺字段时渲染端自动退回配置里的 corner。
    // 开关「记住位置」关掉时**整段不注入**——不是"注入了再忽略"，这样连首帧都不会被旧记录拽走。
    process.env.YANGBIAO_RESTORE = JSON.stringify(
      switches.readSwitches(app).posMemory === false ? {} : readPositions(app),
    );
    process.env.YANGBIAO_CONFIG_URL = host.configUrl;
    process.env.YANGBIAO_HOST_PID = String(process.pid);
    process.env.YANGBIAO_SCALE = '1';
    // 独立包没有 DSH 的 bridge 管道：渲染端直接走 HTTP 访问本地宿主
    delete process.env.YANGBIAO_BRIDGE;
    process.env.YANGBIAO_BRIDGE = '0';

    // 窗口层：注册 /state 轮询、窗口跟随、点击穿透、多屏几何、托盘外的全部交互
    require('./helper/main.js');

    // 托盘：依赖窗口层创建的窗口，所以放在 require 之后
    const trayDeps = {
      app,
      appRoot: APP_ROOT,
      configPath,
      petWindows,
      onReload: () => reloadWindows(),
      onQuit: () => {
        quitting = true;
        app.quit();
      },
      onSizeChange: () => {
        host.reload();
        reloadWindows();
      },
      onFixedChange: () => {
        host.reload();
        reloadWindows();
      },
      // 逐项开关：**不重建窗口、不重载页面**，只写盘 + 广播一份最新开关，
      // 渲染端就地应用。这是"关掉一项不影响其他项"的关键——重载会打断其它正在进行的交互。
      // 统一走 app 事件，托盘与右键菜单两条入口共用同一套下发逻辑。
      onSwitchChange: (key, value) => {
        const next = switches.setSwitch(app, key, value);
        app.emit('yangbiao:switches', next);
        return next;
      },
    };
    trayApi.createTray(trayDeps);
    if (state.autoStart === true) trayApi.applyAutoStart(app, true);

    // 开关变更的唯一出口（托盘勾选 / 宠物右键菜单都会发这个事件）：
    //   1) 宿主重排碎碎念定时器（关掉就不再冒泡）
    //   2) 广播给所有窗口，渲染端就地应用
    //   3) 刷新托盘勾选状态
    app.on('yangbiao:switches', (next) => {
      if (host) host.setSwitches(next);
      for (const win of petWindows()) {
        if (win && !win.isDestroyed()) win.webContents.send('pet:switches', next);
      }
      trayApi.refresh(trayDeps);
    });

    // 排障：设置 YANGBIAO_DEBUG_WIN=1 时打印窗口几何与可见性
    if (process.env.YANGBIAO_DEBUG_WIN === '1') {
      setTimeout(() => {
        for (const win of petWindows()) {
          console.log('[debug] bounds=' + JSON.stringify(win.getBounds()) + ' content=' + JSON.stringify(win.getContentBounds()) +
            ' visible=' + win.isVisible() + ' opacity=' + win.getOpacity() + ' show=' + win.isAlwaysOnTop() +
            ' destroyed=' + win.isDestroyed());
        }
      }, 6000);
    }

    // 托盘菜单要跟着窗口显隐刷新：窗口 show/hide 之后补一拍
    app.on('browser-window-focus', () => trayApi.refresh(trayDeps));
    setInterval(() => {
      if (!quitting) trayApi.refresh(trayDeps);
    }, 8000).unref();

    app.on('before-quit', () => {
      quitting = true;
      trayApi.destroyTray();
      if (host) {
        host.stop().catch(() => {});
        host = null;
      }
    });
  });

  // 宠物窗口是唯一窗口：关掉就退出（隐藏请走托盘，不是关窗）
  app.on('window-all-closed', () => {
    if (!quitting) app.quit();
  });

  process.on('uncaughtException', (error) => {
    console.error('[yangbiao] 未捕获异常：', error);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[yangbiao] 未处理的 Promise 拒绝：', reason);
  });
}
