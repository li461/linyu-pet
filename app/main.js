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
const fs = require('node:fs');

const { app, BrowserWindow, dialog, screen } = require('electron');

const { PetHost } = require('./host');
const { PetMemory } = require('./pet-memory');
const { PlayModes } = require('./play-modes');
const { LlmChat } = require('./llm-chat');
const { normalizeUsage, canChat, addUsage, summary, availability } = require('./chat-budget');
const { parseJsonc } = require('./jsonc');
const {
  ensureConfig, readState, writeState, readPositions, readVisibility, setVisible, readPetSettings, writePetSetting, applyStateOverlay,
} = require('./settings');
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
app.setName('凌宇的桌宠');
// 注意：显示名改了，用户数据目录**必须**继续用 ASCII 的 yangbiao。
// 若跟着改名，老用户的配置/状态/显隐会全部读不到，等于重装。
app.setPath('userData', path.join(app.getPath('appData'), 'yangbiao'));

// 测试/并行调试用：YANGBIAO_USER_DATA 指向另一个目录时，整套用户数据（配置、state、日志、
// 单实例锁）都落到那里，于是可以和"正在运行的那一只"并存，互不抢锁、互不改状态。
// 正常双击启动不会设这个变量，行为完全不变；普通用户也接触不到它。
if (process.env.YANGBIAO_USER_DATA) {
  try {
    app.setPath('userData', path.resolve(process.env.YANGBIAO_USER_DATA));
  } catch {
    /* 路径非法时保持默认，不影响正常启动 */
  }
}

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
  /** 窗口层模块（require 后拿到它的显隐 API：窗口表是它私有的，外面不能按窗口列表无差别开关） */
  let helperApi = null;
  let quitting = false;

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    // 再双击一次 = "把宠物叫回来"。只叫回**没被显式隐藏**的那些：
    // 隐藏是用户明确的意图，不该被一次误双击推翻（要全部恢复走托盘「全部显示」）。
    if (helperApi && typeof helperApi.showVisiblePets === 'function') helperApi.showVisiblePets();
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
    // reload 之后渲染端是从头 boot 的：它会把"页面加载完"当成一次开工，重新起待机链。
    // 隐藏的那只必须再补一条可见性，否则它会在暗处空转解码（窗口本身仍是 hide 状态）。
    setTimeout(() => {
      if (!helperApi) return;
      for (const [petId, shown] of Object.entries(helperApi.visibilityMap())) {
        helperApi.setPetVisible(petId, shown);
      }
    }, 1200);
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
      dialog.showErrorBox('凌宇的桌宠 启动失败', `配置文件初始化失败：\n${error.message}`);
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
      getSwitches: (petId) => switches.readSwitches(app, petId),
      onReload: () => reloadWindows(),
      log: (line) => console.log(line),
    });

    try {
      await host.start(3080);
    } catch (error) {
      dialog.showErrorBox('凌宇的桌宠 启动失败', `本地服务起不来：\n${error.message}`);
      app.exit(1);
      return;
    }

    const pets = host.petsList;
    if (pets.length === 0) {
      dialog.showErrorBox('凌宇的桌宠 启动失败', `配置里没有宠物：\n${configPath}`);
      app.exit(1);
      return;
    }

    // 交给窗口层的三件东西：宠物清单、配置地址、宿主 PID（宿主没了窗口层会自己退）
    process.env.YANGBIAO_PETS = JSON.stringify(pets.map((pet) => ({ id: pet.id, size: pet.size })));
    // 上次运行留下的落点（每只宠物一条 {rx, ry} 比例）：窗口层塞进 URL query，渲染端首帧就按它摆，
    // 不再每次都回角落。空对象 / 缺字段时渲染端自动退回配置里的 corner。
    // 「记住位置」开关**按宠物**：关掉的那只整条不注入——不是"注入了再忽略"，连首帧都不会被旧记录拽走。
    process.env.YANGBIAO_RESTORE = JSON.stringify(
      Object.fromEntries(
        Object.entries(readPositions(app)).filter(
          ([petId]) => switches.readSwitches(app, petId).posMemory !== false,
        ),
      ),
    );
    process.env.YANGBIAO_CONFIG_URL = host.configUrl;
    process.env.YANGBIAO_HOST_PID = String(process.pid);
    process.env.YANGBIAO_SCALE = '1';
    // 上次被隐藏的宠物：窗口层据此**以隐藏态出生**，不用等首帧再 hide（否则会闪一下）。
    // 注意这里是"隐藏名单"而不是可见性表——不在名单里的宠物天然可见，新加宠物不必补配置。
    process.env.YANGBIAO_HIDDEN_PETS = JSON.stringify(
      Object.entries(readVisibility(app, pets.map((p) => p.id)))
        .filter(([, shown]) => shown === false)
        .map(([id]) => id),
    );
    // 独立包没有 DSH 的 bridge 管道：渲染端直接走 HTTP 访问本地宿主
    delete process.env.YANGBIAO_BRIDGE;
    process.env.YANGBIAO_BRIDGE = '0';

    // 窗口层：注册 /state 轮询、窗口跟随、点击穿透、多屏几何、托盘外的全部交互
    helperApi = require('./helper/main.js');
    // 宿主拿一份可见性：碎碎念不该排在看不见的宠物身上
    if (helperApi && typeof helperApi.visibilityMap === 'function') {
      host.setVisibility(helperApi.visibilityMap());
    }

    // ---------- 互动记忆 / 三只关系 / 本地对话 / 主动玩法 ----------
    // 全部事件驱动：只在点击、聊天、说话、回来时被唤醒，不新增任何常驻定时器。
    // state.json 沿用 settings.writeState 的原子替换，写盘按 10 秒节流。
    let playCfg = {};
    try { playCfg = parseJsonc(fs.readFileSync(configPath, 'utf8')).play || {}; } catch { /* 用代码内置默认 */ }
    const petMemory = new PetMemory({
      read: () => readState(app).petMemory || {},
      write: (data) => writeState(app, { petMemory: data }),
    });
    const playModes = new PlayModes({ host, memory: petMemory, helperApi, cfg: playCfg });
    host.attachPlay(petMemory, playModes);
    playModes.greetIfLongAbsent();

    // ---------- DeepSeek 对话（可选） ----------
    // 没填 key → 继续用本地关键词引擎，完全离线；
    // 填了 → /chat 先走 DeepSeek，失败自动回退本地。
    // key 存 state.json 的 chat.apiKey，不写进 yangbiao.config.jsonc——那个文件是给人看/分享的。
    let chatCfg = {};
    try { chatCfg = parseJsonc(fs.readFileSync(configPath, 'utf8')).chat || {}; } catch { /* 用内置默认 */ }
    const chatStore = {
      getApiKey: () => {
        try {
          const st = readState(app);
          return (st.chat && st.chat.apiKey) || '';
        } catch {
          return '';
        }
      },
      setApiKey: (k) => {
        const st = readState(app);
        writeState(app, { chat: Object.assign({}, st.chat, { apiKey: String(k || '') }) });
      },
      /** 今日用量（跨天自动清零） */
      getUsage: () => {
        try {
          const st = readState(app);
          return normalizeUsage(st.chat && st.chat.usage, Date.now());
        } catch {
          return normalizeUsage(null, Date.now());
        }
      },
      /** 发请求前的硬闸门：条数 / 预算 / 最短间隔 */
      canChat: (cfg) => canChat(chatStore.getUsage(), cfg, Date.now()),
      /** 成功回复后累加；失败或本地回复不调用 */
      addUsage: (delta) => {
        const st = readState(app);
        const chat = Object.assign({}, st.chat);
        chat.usage = addUsage(chat.usage, delta, Date.now());
        writeState(app, { chat });
        return chat.usage;
      },
      /** 给 /chat-config 的只读摘要 */
      summary: (cfg) => summary(chatStore.getUsage(), cfg, Date.now()),
      /** 聊天入口是否还该出现（条数/预算到顶就藏） */
      availability: (cfg) => availability(chatStore.getUsage(), cfg, Date.now()),
    };
    const llmChat = new LlmChat({ cfg: chatCfg, getApiKey: () => chatStore.getApiKey() });
    host.attachLlm(llmChat, chatStore);

    // ---------- 智能化模块（透明 / 可选 / 应用层；红线：不挂内核钩子、不静默安装第三方软件、不动系统盘） ----------
    // 场景感知（自动观察屏幕 / 久坐深夜提醒）已按用户要求整体移除，不再有任何屏幕读取路径。
    // 1) 后台异常响应（透明版）：持续监控桌宠自身健康（渲染端心跳 / 渲染进程崩溃 / 主进程内存），
    //    异常时弹窗提醒并给「去官网自己看」的入口 —— **绝不自动下载/静默安装任何软件**。
    // 2) 资源优化（应用层）：周期清自己的会话缓存、尽力 GC、清理自身过期临时文件/旧日志 —— 不碰系统级资源。
    // 3) 内存优化（应用层）：只监控阳飙自己进程的工作集，超阈值才尽力 GC + 清会话缓存 —— 不碰别的进程。
    // 4) 硬盘清理（应用层、自限）：只清理阳飙自己的用户数据目录（带严格路径白名单）—— 是「系统映像修复」的
    //    安全替代，**不做任何系统/磁盘修复**（不 chkdsk、不动引导扇区、不动系统文件、不碰别的盘）。
    // 全部后台模块循环体均 try/catch 静默跳过，异常不会弹窗、不会把桌宠搞崩（详见各模块文件头部注释）。
    const { HealthMonitor } = require('./health-monitor');
    const { startResourceOptimizer } = require('./resource-optimizer');
    const { MemoryOptimizer } = require('./memory-optimizer');
    const { DiskCleanup } = require('./disk-cleanup');

    /** 退订所有后台模块（退出前调用，避免弹窗/轮询打到已销毁的窗口） */
    function stopSmartModules() {
      try { healthMonitor.stop(); } catch {}
      try { if (typeof stopOptimizer === 'function') stopOptimizer(); } catch {}
      try { if (typeof memoryOptimizer !== 'undefined' && memoryOptimizer) memoryOptimizer.stop(); } catch {}
      try { if (typeof diskCleanup !== 'undefined' && diskCleanup) diskCleanup.stop(); } catch {}
    }

    const healthMonitor = new HealthMonitor({
      app,
      helperApi,
      configPath,
      isQuitting: () => quitting,
    });
    healthMonitor.start();

    const stopOptimizer = startResourceOptimizer(app);

    // 4) 内存优化（应用层）：只管阳飙自己进程的内存，超阈值主动回收，不碰别的进程
    const memoryOptimizer = new MemoryOptimizer({
      app,
      configPath,
    });
    memoryOptimizer.start();

    // 5) 硬盘清理（应用层、自限）：只清理阳飙自己的用户数据目录（带严格路径白名单），
    //    是「系统映像修复」的安全替代 —— 绝不做任何系统/磁盘修复
    const diskCleanup = new DiskCleanup({
      app,
      configPath,
    });
    diskCleanup.start();

    // 心跳来自渲染端（每 3s 一次）→ 作为「还活着」的证据喂给健康监控
    app.on('yangbiao:heartbeat', (petId) => {
      try { healthMonitor.recordBeat(petId); } catch {}
    });
    // 渲染进程崩溃/退出 → 健康监控弹窗提醒（绝不静默处理）
    app.on('yangbiao:renderer-gone', (petId) => {
      try { healthMonitor.reportGone(petId); } catch {}
    });

    // 托盘：依赖窗口层创建的窗口，所以放在 require 之后
    const trayDeps = {
      app,
      appRoot: APP_ROOT,
      configPath,
      onReload: () => reloadWindows(),
      onQuit: () => {
        quitting = true;
        app.quit();
      },
      // 逐项开关：**不重建窗口、不重载页面**，只写盘 + 定向广播，渲染端就地应用。
      // 这是"关掉一项不影响其他项"的关键——重载会打断其它正在进行的交互。
      // petId 为空 = 改全局默认（所有没单独设过的宠物跟着变）。
      onSwitchChange: (key, value, petId) => {
        const next = switches.setSwitch(app, key, value, petId || null);
        app.emit('yangbiao:switches', { petId: petId || null, switches: next });
        return next;
      },
      // 托盘要画每只宠物的子菜单：名称、当前大小、是否固定、开关表、是否可见
      petList: () =>
        pets.map((p) => {
          const ps = readPetSettings(app, p.id);
          return {
            id: p.id,
            name: p.name,
            size: Number(ps.size) > 0 ? Number(ps.size) : Number(p.size) || 0,
            fixed: ps.fixed === true,
            switches: switches.readSwitches(app, p.id),
            visible:
              helperApi && typeof helperApi.visibilityMap === 'function'
                ? helperApi.visibilityMap()[p.id] !== false
                : true,
          };
        }),
      // 每只的大小 / 固定不动：写进它自己的 petSettings，然后**只重载这一只**。
      // 不能走 host.reload()——它内部会触发 onReload → 全量重载，把另一只正在进行的
      // 拖拽/说话打断。改阳飙的大小本来就与凌宇无关。
      onPetSize: (petId, size) => {
        writePetSetting(app, petId, { size: Number(size) });
        host.loadConfig();
        if (helperApi && typeof helperApi.reloadPet === 'function') helperApi.reloadPet(petId);
      },
      onPetFixed: (petId, fixed) => {
        writePetSetting(app, petId, { fixed: fixed === true });
        host.loadConfig();
        if (helperApi && typeof helperApi.reloadPet === 'function') helperApi.reloadPet(petId);
      },
      // 按宠物显隐（与上面的功能开关分开：那些是行为，这个只管"这一只在不在场"）。
      // 两条入口（托盘逐只勾选 / 宠物右键「隐藏这只」）最终汇到同一个 app 事件，
      // 由下面的监听器统一写盘 + 执行 + 同步宿主 + 刷托盘——只有一个出口，不会出现两套行为。
      onPetVisibilityChange: (petId, visible) => app.emit('yangbiao:visibility', { petId, visible }),
      onAllVisibilityChange: (visible) => app.emit('yangbiao:visibility', { petId: null, visible }),
    };
    trayApi.createTray(trayDeps);
    if (state.autoStart === true) trayApi.applyAutoStart(app, true);

    // 开关变更的唯一出口（托盘勾选 / 宠物右键菜单都会发这个事件）：
    //   1) 宿主更新这一只（或全局）的开关快照 + 重排碎碎念
    //   2) **定向**推给对应窗口（只推给这只；改全局时逐只推各自的有效值）
    //   3) 刷新托盘勾选状态
    app.on('yangbiao:switches', (payload) => {
      const petId = payload && payload.petId ? String(payload.petId) : null;
      const next = payload && payload.switches ? payload.switches : payload;
      if (host) host.setSwitches(next, petId);
      if (helperApi && typeof helperApi.sendToPet === 'function') {
        if (petId) {
          helperApi.sendToPet(petId, 'pet:switches', { petId, switches: next });
        } else {
          for (const id of helperApi.petIds()) {
            helperApi.sendToPet(id, 'pet:switches', { petId: id, switches: switches.readSwitches(app, id) });
          }
        }
      }
      trayApi.refresh(trayDeps);
    });

    // 显隐的唯一出口（托盘逐只勾选 / 托盘「全部」 / 宠物右键「隐藏这只」都走这里）：
    //   1) 写盘（只记"隐藏"，见 settings.setVisible）
    //   2) 交窗口层 hide/show + 通知渲染端停机/恢复
    //   3) 宿主更新可见性（不给看不见的宠物排碎碎念）
    //   4) 刷托盘勾选
    // 只动窗口可见性，**不重建窗口、不重载页面**：藏一只不会打断另一只正在进行的拖拽/对话。
    app.on('yangbiao:visibility', (payload) => {
      const visible = !!(payload && payload.visible === true);
      const ids = payload && payload.petId ? [String(payload.petId)] : pets.map((p) => p.id);
      for (const petId of ids) {
        setVisible(app, petId, visible);
        if (helperApi && typeof helperApi.setPetVisible === 'function') {
          helperApi.setPetVisible(petId, visible);
        }
      }
      if (host && helperApi) host.setVisibility(helperApi.visibilityMap());
      trayApi.refresh(trayDeps);
      console.log(`[yangbiao] 显隐 ${ids.join(',')} -> ${visible ? '显示' : '隐藏'}`);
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

    // 托盘菜单要跟着窗口显隐刷新：显隐出口本身会刷新，这里只是低频兜底。
    // 原来 8s 一次，隐藏态也在空转；改 60s，资源占用几乎为零。
    app.on('browser-window-focus', () => trayApi.refresh(trayDeps));
    setInterval(() => {
      if (!quitting) trayApi.refresh(trayDeps);
    }, 60000).unref();

    app.on('before-quit', () => {
      quitting = true;
      // 先停后台智能模块：退订轮询/心跳监听，避免退出过程中再弹窗或访问已销毁窗口
      try { stopSmartModules(); } catch {}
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

  // 全局异常处理：保持静默执行，不弹窗、不打扰用户、确保用户无感知。
  // 仅当显式开启 YANGBIAO_VERBOSE=1（owner 排障用）时才把异常写进内部日志；平时连内部错误日志都不输出。
  // 后台任务异常已在各模块循环体内 try/catch 静默跳过；这里是最后兜底：记录（可选）后继续运行，不退出、不弹窗。
  process.on('uncaughtException', (error) => {
    if (process.env.YANGBIAO_VERBOSE === '1') console.error('[yangbiao] 未捕获异常（已静默跳过）：', error);
  });
  process.on('unhandledRejection', (reason) => {
    if (process.env.YANGBIAO_VERBOSE === '1') console.error('[yangbiao] 未处理的 Promise 拒绝（已静默跳过）：', reason);
  });
}
