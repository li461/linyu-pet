/**
 * yangbiao desktop helper renderer —— 启动入口。
 *
 * 依赖链（index.html 顺序加载）：shared-core.js → constants.js → sprite.js →
 * events.js → renderer.js（本文件）。本文件只做：配置加载 / 错误处理 / 启动装配 / 素材注入。
 *
 * 与浏览器 overlay 严格对齐（宠物行为/文案完全一致）：
 *   - 纯逻辑（常量/选择器/移动几何/余额折算/拍平）来自 shared-core.js
 *     （= src/shared 的构建产物，window.PetShared）——与浏览器 bundle 共用同一份源码；
 *   - 配置唯一来源 = 宿主 /yangbiao-7340/config 的**成品聚合**（host readAllConfig 合并，
 *     绝对正确、字段填满）：一步 fetch → S.flattenConfigPets 拍平，加载失败**大声报错**
 *     并显示红色错误条（每 5s 自动重试），绝无静默兜底池；
 *   - 动画素材经宿主 /yangbiao-7340/thumb/<素材根>/<name>.<webm|mov>（素材根 = 条目 key；扩展名由共享常量 ANIMATION_EXT 决定）；
 *   - 几何模型：窗口 = 宠物包围盒 + 四周外扩余量（WINDOW_MARGIN_RATIO，为气泡/弹窗预留空间）。
 *     sprite 固定在窗口内 (margin.l, margin.t) 处，宠物的"移动"由本页把目标屏幕位置
 *     逐帧上报（petBridge.setBounds）→ 主进程按 sprite 位置 + 外扩余量移动窗口；
 *     视口 = 全部显示器工作区外接矩形（workAreaX/Y/W/H 由主进程注入），漫游/抛掷/角落/位置换算
 *     都跨屏（#43，宠物可被甩/拖到其它显示器）；单显示器时即主屏工作区，行为不变。
 *     外扩区透明且点击穿透（只有身体命中区可交互），不挡下层应用。
 *   - 右键级联菜单（与浏览器共用同一份组件：树+渲染+样式来自 shared-core 的 menu 模块）：
 *     右键宠物弹出，桌面端工具根项「打开网站（系统默认浏览器）/ 查看余额 / 回到初始位置 / 重载配置」+ 动作点播；
 *     菜单开启期间整窗保持可交互（悬停菜单不触发穿透翻转），关闭/离开窗口即恢复穿透。
 *   - 系统通知不是宠物行为（浏览器半侧 notify.ts 负责），桌面端不重复实现。
 */
'use strict';

// ---------- 配置（大声报错；失败 5s 重试） ----------
function showError(message) {
  console.error('[yangbiao] ' + message);
  window.__yangbiaoDebug.configOk = false;
  errorEl.textContent = 'yangbiao 配置错误：' + message;
  errorEl.classList.add('visible');
}
function hideError() {
  errorEl.classList.remove('visible');
  errorEl.textContent = '';
}
function scheduleReboot() {
  if (bootTimer) return;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    void boot();
  }, 5000);
}

async function loadConfig() {
  // 唯一配置入口：宿主 /config 的成品聚合（host readAllConfig 已合并并保证绝对正确），
  // 一步拉取 → 拍平成渲染列表，零校验零兜底
  const res = await fetch(BASE + '/config', { cache: 'no-store' });
  if (!res.ok) throw new Error(`config http ${res.status}`);
  const merged = await res.json();
  return {
    pets: S.flattenConfigPets(merged),
    // 拖拽抛掷物理参数（顶层全局，所有宠物共用；合并器已填内置默认）
    physics: (merged && merged.main && merged.main.physics) || S.DEFAULT_PHYSICS,
    // 抛掷锁定在当前屏幕（根字段；合并器已填内置默认 false）
    confineToScreen: (merged && merged.main && merged.main.confineToScreen) === true,
    // 音效开关与音量（顶层全局；缺字段由 Sfx 自己按"开启/0.35"兜底）
    sound: (merged && merged.main && merged.main.sound) || null,
    // 逐项功能开关（全局；缺字段按开启处理）
    switches: (merged && merged.main && merged.main.switches) || {},
  };
}

/** 当前生效的开关表（启动时来自配置，运行期来自主进程推送） */
let switches = {};

/**
 * 音效要同时满足两个条件才出声：配置文件 `sound.enabled` 与开关「音效」。
 * 两者是"与"关系——配置文件关了就一直静音，开关打开也不会偷偷响。
 * @param {Record<string, boolean>} sw
 */
function applySoundSwitch(sw) {
  if (!window.Sfx) return;
  const base = (config && config.sound) || {};
  window.Sfx.configure({ enabled: base.enabled !== false && sw.sound !== false });
}

/**
 * 应用一份开关表到所有宠物（启动与热更新共用同一条路径）。
 * @param {Record<string, boolean>} sw
 */
function applySwitchesToSprites(sw) {
  switches = sw && typeof sw === 'object' ? sw : {};
  if (window.__yangbiaoDebug) window.__yangbiaoDebug.switches = switches;
  applySoundSwitch(switches);
  // 场景感知角标：「👁 状态感知」——开场景感知时显示，关掉即隐藏（让"它在看屏幕"对用户始终可见）
  updateObserveBadge(switches.scene === true);
  for (const s of sprites) s.applySwitches(switches);
}

// ---------- 启动（配置校验通过才建 sprite；失败大声报错 + 5s 自动重试） ----------
async function boot() {
  try {
    const cfg = await loadConfig();
    config = cfg;
    hideError();
    const pets = cfg.pets.filter((p) => S.isDesktopVisible(p.display));
    if (pets.length === 0) {
      showError('配置中没有 display 为 desktop/both 的宠物，桌面模式不显示宠物');
      scheduleReboot();
      return;
    }
    // 本窗口只承载一只宠物：petIndex 由主进程按 YANGBIAO_PETS 顺序注入
    const pet = pets[CONFIG.petIndex];
    if (!pet) {
      showError('petIndex=' + CONFIG.petIndex + ' 超出桌面宠物列表（共 ' + pets.length + ' 只），本窗口不创建宠物');
      scheduleReboot();
      return;
    }
    // 开关是**按宠物**的：本窗口只吃自己这一份（宿主已把"全局默认 + 这只的覆盖"合并好），
    // 另一只的开关无论如何都不会影响这里。缺字段回落到根部的全局那份。
    switches = pet.switches || cfg.switches || {};
    for (const s of sprites) s.dispose();
    sprites = [new PetSprite(pet)];
    window.__yangbiaoDebug.configOk = true;
    window.__yangbiaoDebug.spriteCount = sprites.length;
    applySwitchesToSprites(switches);
    for (const s of sprites) s.playIdle();
    startLoops();
  } catch (e) {
    showError('配置加载失败：' + (e && e.message ? String(e.message) : String(e)));
    scheduleReboot();
  }
}

// 注入打字资源：气泡字体 + 点击/拖拽光标图标（与浏览器 overlay 同一套素材，host 经 /yangbiao-7340/ 提供）
function injectAssets() {
  const style = document.createElement('style');
  style.textContent =
    '@font-face{font-family:"ShangshouSoftCandy";src:url("' +
    BASE +
    '/font/' +
    encodeURIComponent('上首软糖体') +
    '.ttf") format("truetype");font-display:swap;font-weight:400}' +
    '.pet-hit{cursor:url("' +
    BASE +
    '/pic/cursor-grab.png") 16 16, grab}' +
    '.pet-hit.dragging{cursor:url("' +
    BASE +
    '/pic/cursor-grabbing.png") 16 16, grabbing}';
  document.head.appendChild(style);
  // 统一右键菜单样式（与浏览器注入同一份 MENU_CSS）
  const menuStyle = document.createElement('style');
  menuStyle.textContent = S.MENU_CSS;
  document.head.appendChild(menuStyle);
  // 场景感知角标样式：「👁 状态感知」——开启场景感知时显示，提示用户桌宠正在看屏幕（透明化）
  const observeStyle = document.createElement('style');
  observeStyle.textContent =
    '.pet-observe-badge{position:absolute;top:2px;right:6px;font-size:11px;line-height:1;color:#9fe9ff;' +
    'opacity:.72;pointer-events:none;user-select:none;text-shadow:0 1px 2px #000;letter-spacing:1px;z-index:5}';
  document.head.appendChild(observeStyle);
}

/** 「👁 状态感知」角标：开场景感知时显示，关掉即隐藏（让"它在看屏幕"这件事对用户始终可见） */
let observeBadge = null;
function updateObserveBadge(on) {
  if (!rootEl) return;
  if (on) {
    if (!observeBadge) {
      observeBadge = document.createElement('div');
      observeBadge.className = 'pet-observe-badge';
      observeBadge.textContent = '👁 状态感知';
      rootEl.appendChild(observeBadge);
    }
    observeBadge.style.display = '';
  } else if (observeBadge) {
    observeBadge.style.display = 'none';
  }
}

// 逐项开关热更新：主进程改了哪只就只推给哪只（payload = {petId, switches}）。
// 这里再按 petId 校一次——绝不把别人的开关套到自己身上。
if (window.petBridge && window.petBridge.onSwitches) {
  window.petBridge.onSwitches((payload) => {
    if (!payload || typeof payload !== 'object') return;
    const toPet = payload.petId ? String(payload.petId) : null;
    const mine = sprites[0] && sprites[0].pet ? String(sprites[0].pet.id) : null;
    if (toPet && mine && toPet !== mine) return;
    const sw = payload.switches;
    if (!sw || typeof sw !== 'object') return;
    applySwitchesToSprites(sw);
  });
}

// 按宠物显隐（与上面的功能开关是两条独立通道）：隐藏时停机省 CPU，恢复时接着播。
// 起始值在 query 里（BOOT_VISIBLE），所以隐藏态出生的窗口首帧就不会起播。
if (window.petBridge && window.petBridge.onVisible) {
  window.petBridge.onVisible((visible) => {
    for (const s of sprites) s.setWindowVisible(visible);
  });
}

// 显示器几何变化（改分辨率/缩放、插拔屏、旋转）：主进程重算后推来，渲染端就地重挂视口与边界。
// 这条通道是必需的——桌面几何原先只在窗口创建时经 URL query 注入一次，运行期永不更新。
if (window.petBridge && window.petBridge.onDisplays) {
  window.petBridge.onDisplays((geo) => {
    if (!applyDeskGeometry(geo)) return;
    for (const s of sprites) s.relayout();
  });
}

// 窗口内容区尺寸异常时按当前位置重新规整。
// 守卫：拖拽/飞行/漫游中**绝不**重设位置——这三种状态下位置由输入或物理驱动，而 position()
// 会把宠物拉回 customPos（上一次的落点）。跨屏时 Windows 会因 WM_DPICHANGED 主动改窗口尺寸，
// 那正好落在拖拽/飞行过程中，不设防就会看到宠物瞬间跳回上一个落点。
window.addEventListener('resize', () => {
  for (const s of sprites) {
    if (s.dragState.active || s.throwRef !== null || s.moveRef !== null) continue;
    s.position();
  }
});

injectAssets();
void boot();
