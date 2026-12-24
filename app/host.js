'use strict';
/**
 * 本地宿主 —— 阳飙自己的一半。
 *
 * 为什么需要它：渲染端（app/helper 下的 sprite.js / events.js）只认三条通道 ——
 *   GET  /yangbiao-7340/config             成品配置（合并完、字段填满）
 *   GET  /yangbiao-7340/thumb/<根>/<名>.webm  动画素材
 *   GET  /yangbiao-7340/state              统一状态（宠物说话 / 会话工作状态 / 点播动画）
 * 在 DSH 里这三条由 DSH 的 WebServer 提供；阳飙从 DSH 分叉出来之后，改由本文件在
 * 127.0.0.1 上自起一个 node:http 服务提供，于是不再需要任何宿主。
 *
 * 与原宿主的差别（有意为之，不是缺功能）：
 *   · 余额 / 对话 / 系统通知：绑的是 DSH 的凭证、模型与会话，独立包里没有对应能力，
 *     直接不提供（renderer 拿不到数据时保持静默，不会弹假数据）；
 *   · 碎碎念：原来是宿主调模型生成，这里换成**本地台词池**——按周期间隔随机抽一句，
 *     写进 `pets.<id>.say` 叶子，renderer 照旧弹气泡 + 播碎碎念动画。离线可用，零成本。
 *
 * 状态模型（与 renderer 的 S.fetchState 一一对应）：
 *   { sections: { <名>: { counter, data } }, pets: { <id>: { say|counter, anim|... } } }
 * 每个叶子写入时 counter 自增；renderer 只渲染 counter 变化过的叶子（首拉只记基线）。
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { parseJsonc } = require('./jsonc');
const { describeError } = require('./llm-chat');
const { cardSummary } = require('./character-cards');
const { nextResetAt } = require('./chat-budget');
// 打包版动画素材是加密的 *.webm.enc：只在内存解密后经本地 HTTP 回放，不落盘
const animVault = require('./anim-vault');

/** 路由前缀（renderer 的 BASE 常量写死了它，改这里必须同步改 app/helper/constants.js） */
const ROUTE_PREFIX = '/yangbiao-7340';

// ---------------------------------------------------------------- 一点「活人感」
// 原则：不新增任何常驻循环，只在原有碎碎念定时器上做节奏与语气的小改动。
//   1) 扩大去重窗口（最近 8 句），不再几分钟内复读同一句；
//   2) 说完一句后小概率隔 20~70 秒「补一句」，像人忽然想起什么；
//   3) 小概率加一个口癖/停顿，深夜把间隔拉长，别像计时器一样准时。
const HUMANIZE_PREFIX = ['嗯，', '唔，', '啊，'];
const AFTERGLOW_PREFIX = ['……对了，', '啊，还有，', '唔，刚想起来，'];

/** 把配置项夹到 0~1；没填/非法用默认值 */
function clampUnit(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : dflt;
}

/**
 * 小概率给台词加一个口癖或把句尾换成停顿。命中率默认 22%，多数句子原样输出。
 * @param {string} text
 * @param {() => number} [rnd] 可注入随机源（自测）
 * @param {number} [rate]
 */
function humanizeLine(text, rnd, rate) {
  const t = String(text || '');
  if (!t) return t;
  const R = typeof rnd === 'function' ? rnd : Math.random;
  if (R() >= clampUnit(rate, 0.22)) return t;
  const mode = Math.floor(R() * 5);
  if (mode < 3) return HUMANIZE_PREFIX[mode] + t;
  if (mode === 3) return t.replace(/[。！？!?]+$/, '') + '……';
  return t.replace(/[。！？!?]+$/, '') + '吧。';
}

/** 补话：接在上一句之后，带一点「刚想起来」的语气 */
function afterglowLine(text, rnd) {
  const R = typeof rnd === 'function' ? rnd : Math.random;
  return AFTERGLOW_PREFIX[Math.floor(R() * AFTERGLOW_PREFIX.length)] + String(text || '');
}

/** 物理参数的兜底值：与 shared-core 的 DEFAULT_PHYSICS 同源（配置缺字段时用它） */
const DEFAULT_PHYSICS = {
  gravity: 1400,
  restitution: 0.78,
  groundFriction: 2.5,
  ceilingBounce: true,
  throwPower: 1,
  petCollision: false,
};

const MIME = {
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

/**
 * 规范化一组动画编排（就地补最小骨架）。
 * renderer 的菜单与随机链会直接读 `animations.moves.actions` / `animations.idle[0]`，
 * 缺字段会抛错或让 playOnce(undefined) 卡住当前动画，所以每个字段都要有安全默认。
 * @param {object} animations
 * @returns {object} 同一个对象
 */
function normalizeAnimations(animations) {
  animations.moves =
    animations.moves && Array.isArray(animations.moves.actions)
      ? animations.moves
      : { default: { minDist: 60, maxDist: 220, margin: 20, leadSec: 2, tailSec: 2 }, actions: [] };
  if (!Array.isArray(animations.idle)) animations.idle = [];
  if (!Array.isArray(animations.turn)) animations.turn = [];
  if (!Array.isArray(animations.drag)) animations.drag = [];
  if (!Array.isArray(animations.clicks)) animations.clicks = [];
  if (!Array.isArray(animations.categories)) animations.categories = [];
  animations.events = animations.events && typeof animations.events === 'object' ? animations.events : {};
  return animations;
}

/**
 * 单只宠物的规范化：老的单个 `pet` 对象与新的 `pets[]` 数组元素走同一条路。
 * 只补默认值、不改语义——配置文件写什么就是什么。
 * @param {object} cfg 配置里的一只宠物
 * @param {number} index 在列表中的下标（用来生成 id/名字兜底）
 * @param {string} [group] 所属角色组（额外角色组用它做 id 兜底，避免两组都叫 yangbiao）
 * @returns {object} 渲染端认的成品 pets[] 元素
 */
function normalizePet(cfg, index, group) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const groupKey = group && group !== 'main' ? String(group) : '';
  const fallbackId = groupKey ? (index === 0 ? groupKey : `${groupKey}-${index + 1}`) : index === 0 ? 'yangbiao' : `yangbiao-${index + 1}`;
  const fallbackName = groupKey ? (index === 0 ? groupKey : `${groupKey}${index + 1}号`) : index === 0 ? '阳飙' : `阳飙${index + 1}号`;
  return {
    id: String(c.id || fallbackId),
    name: String(c.name || fallbackName),
    size: Number(c.size) > 0 ? Number(c.size) : 420,
    // 独立包没有余额/工作状态数据源：这两个开关恒为 false，避免菜单里出现点不开的项
    balanceEnabled: false,
    whisperEnabled: c.whisperEnabled !== false,
    workStatusEnabled: false,
    fixedEnabled: c.fixedEnabled === true,
    // 'desktop' = 只住在桌面；独立包没有网页端，但保留字段以兼容原配置的写法
    display: typeof c.display === 'string' ? c.display : 'desktop',
    position:
      c.position && typeof c.position === 'object'
        ? c.position
        : { corner: 'bottom-right', marginX: 24, marginY: 100 },
    // 逐宠物 CSS 滤镜（例如 "hue-rotate(200deg) saturate(1.2)"）。多只共用同一套动画素材时，
    // 用它做出可辨认的配色差异——真正换一只长相不同的角色需要另做一套动画视频。
    filter: typeof c.filter === 'string' ? c.filter : '',
  };
}

/**
 * 起一个只监听回环地址的静态 + 状态服务。
 *
 * @param {object} options
 * @param {string} options.configPath 用户配置文件（JSONC）
 * @param {string} options.appRoot    包根（assets 在这下面）
 * @param {(patch: object) => object} [options.applyOverlay] 运行期覆盖（托盘改大小等），在配置之上合一层
 * @param {() => void} [options.onReload] 收到 POST /reload 后通知外层重建窗口
 * @param {(line: string) => void} [options.log]
 */
class PetHost {
  constructor(options) {
    this.configPath = options.configPath;
    this.appRoot = options.appRoot;
    this.applyOverlay = options.applyOverlay || ((cfg) => cfg);
    // 逐项开关的读取口：主进程传进来（读 state.json）；没传就当"全开"，
    // 这样 host 单独拿来跑测试时不会因为缺开关而静默失能
    this.getSwitches = typeof options.getSwitches === 'function' ? options.getSwitches : () => ({});
    /** 托盘刚改过、还没落盘的开关快照（避免磁盘读写与菜单点击之间的竞态）——全局那一份 */
    this.switchOverride = null;
    /** 同样用途，但按宠物：petId -> 开关表 */
    this.switchOverrideByPet = {};
    this.onReload = options.onReload || (() => {});
    this.log = options.log || ((line) => console.log(line));

    this.server = null;
    this.port = 0;
    /** @type {Record<string, {counter:number, data:unknown}>} */
    this.sections = {};
    /** @type {Record<string, Record<string, {counter:number, data:unknown}>>} */
    this.pets = {};
    this.config = null;
    /** 素材根 → assets 下的子目录（loadConfig 填充；缺省全部回落 animation） */
    this.assetDirs = { main: 'animation' };
    /** 已解密的动画缓冲缓存（LRU 最近 4 段 / 最多 16MB），避免每段 Range 请求重复解密 */
    this.animCache = new Map();
    this.whisperTimer = null;
    this.whisperLast = '';
    /** 每只宠物各自记住上一句，避免"跨角色去重"把不同台词池搅在一起 */
    this.whisperLastByPet = {};
    /** 每只宠物最近说过的几句（去重窗口 8），避免几轮之内复读 */
    this.recentByPet = {};
    /** 最近一次开口时间：场景感知台词也经 noteSaid 写进来，避免两个通道撞话 */
    this.lastSaidAt = 0;
    /** 下一句是不是「补话」，以及该由哪只宠物补（不能换角色插嘴） */
    this.afterglow = false;
    this.afterglowPet = null;
    /**
     * 运行期可见性快照（petId → 是否显示），由主进程推来（托盘勾选 / 右键隐藏）。
     * 只用于一件事：**不给看不见的宠物排碎碎念**。空表 = 全部可见，行为与从前一致。
     * @type {Record<string, boolean>}
     */
    this.visibility = {};
    /** 互动记忆 / 玩法（由主进程注入，见 attachPlay） */
    this.memory = null;
    this.play = null;
    /** DeepSeek 对话客户端与 key 存取（由主进程注入，见 attachLlm） */
    this.llm = null;
    this.chatStore = null;
    /** 同一时刻只允许一个 AI 请求在飞，防连点/并发把预算打穿 */
    this.chatBusy = false;
    /** 跨天恢复聊天入口的一次性定时器（到点重发 state，不常驻轮询） */
    this.chatResetTimer = null;
    /** 「别吵」指令的静音截止时刻 */
    this.silentUntil = 0;
  }

  /** 服务基址（renderer 用它拼 BASE） */
  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** 供主进程/CONFIG_URL 用的完整 config 地址 */
  get configUrl() {
    return `${this.origin}${ROUTE_PREFIX}/config`;
  }

  /**
   * 当前生效的逐项开关（缺字段按"开"处理）。
   * 优先用内存快照：托盘点完立刻生效，不等磁盘；没有快照读主进程给的读取口。
   * @param {string} [petId] 传了就返回这只宠物的有效开关（未单独设过 = 全局那一份）
   * @returns {Record<string, boolean>}
   */
  currentSwitches(petId) {
    if (petId) {
      const mine = this.switchOverrideByPet[petId];
      if (mine && typeof mine === 'object') return mine;
      // 读盘路径：主进程传进来的 getSwitches(petId) 已经合并了"全局默认 + 这只的覆盖"
      const per = this.getSwitches(petId);
      if (per && typeof per === 'object' && Object.keys(per).length > 0) return per;
    }
    const raw = this.switchOverride || this.getSwitches() || {};
    return raw && typeof raw === 'object' ? raw : {};
  }

  /**
   * 应用一份新的开关表（主进程在托盘点击后调用）。
   * 只做两件事：记住快照、重排碎碎念定时器——关掉就真的不再冒泡，
   * 不用等重启或重载配置。其余项的即时效果由渲染端负责（它收到 IPC 就地应用）。
   * @param {Record<string, boolean>} next
   * @param {string} [petId] 传了表示只改这一只
   * @returns {Record<string, boolean>}
   */
  setSwitches(next, petId) {
    if (petId) this.switchOverrideByPet[petId] = next && typeof next === 'object' ? next : {};
    else this.switchOverride = next && typeof next === 'object' ? next : null;
    this.scheduleWhisper();
    return this.currentSwitches(petId);
  }

  /**
   * 更新可见性快照并重排碎碎念。
   *
   * 为什么碎碎念要管这个：气话是说到某只宠物身上的（`say(pet.id, ...)`），被隐藏的那只
   * 收不到任何展示——定时器照跑就是纯粹的空转，而且会把台词浪费在看不见的宠物上。
   * 全部隐藏时干脆不排下一次，恢复可见时再排。
   *
   * @param {Record<string, boolean>} map petId → 是否显示
   */
  setVisibility(map) {
    this.visibility = map && typeof map === 'object' ? map : {};
    this.scheduleWhisper();
    return this.visibility;
  }

  /** 这只宠物此刻是否可见（没有记录 = 可见） */
  isPetVisible(petId) {
    return this.visibility[petId] !== false;
  }

  /** 主进程注入记忆与玩法模块（本地对话 / 关系 / 主动玩法都挂在这里） */
  attachPlay(memory, play) {
    this.memory = memory;
    this.play = play;
    this.publishMemory();
  }

  /**
   * 注入 DeepSeek 对话。
   * @param {object|null} llm LlmChat 实例（null = 只用本地引擎）
   * @param {{getApiKey:()=>string, setApiKey:(k:string)=>void}|null} store key 的存取（落在 state.json）
   */
  attachLlm(llm, store) {
    this.llm = llm;
    this.chatStore = store;
    // 启动即把「聊天入口是否可用」写进 /state，右键菜单据此决定显不显示
    this.publishChatUsage();
    this.scheduleChatReset();
  }

  /**
   * 把聊天额度状态写进 /state 的 sections.chatUsage，供右键菜单决定是否显示「聊一句」。
   * 只写叶子，不新增轮询；跨天由一次性定时器重发。
   */
  publishChatUsage() {
    if (!this.chatStore) return;
    try {
      const cfg = (this.llm && this.llm.cfg) || {};
      const a = this.chatStore.availability(cfg);
      // 没填 key 时聊天走本地、不花钱，额度到顶也不该藏入口
      const configured = !!(this.llm && this.llm.configured && this.llm.configured());
      this.writeLeaf('sections', '_', 'chatUsage', {
        available: configured ? a.available === true : true,
        reason: configured && a.reason ? a.reason : '',
        resetAt: a.resetAt,
        messages: a.usage.messages,
        limit: a.limit,
        costCny: Math.round(a.usage.costCny * 10000) / 10000,
        budgetCny: a.budgetCny,
      });
    } catch { /* 静默：状态发不出去不影响聊天本身 */ }
  }

  /** 到本地零点重发一次状态，让「聊一句」自动回到菜单；一次性 setTimeout，不常驻 */
  scheduleChatReset() {
    if (this.chatResetTimer) clearTimeout(this.chatResetTimer);
    const now = Date.now();
    const wait = Math.max(1000, nextResetAt(now) - now + 1000);
    this.chatResetTimer = setTimeout(() => {
      this.chatResetTimer = null;
      this.publishChatUsage();
      this.scheduleChatReset();
    }, wait);
    if (this.chatResetTimer.unref) this.chatResetTimer.unref();
  }

  /** 把记忆摘要发布到 /state 的 sections.petMemory，供右键图鉴页读取 */
  publishMemory() {
    if (!this.memory) return;
    try { this.writeLeaf('sections', '_', 'petMemory', this.memory.summary()); } catch { /* 静默 */ }
  }

  /** 「别吵」：暂停自动碎碎念，到点用一次性定时器恢复（不新增常驻循环） */
  pauseWhisperUntil(ts) {
    if (this.whisperTimer) clearTimeout(this.whisperTimer);
    this.whisperTimer = null;
    this.whisperTimer = setTimeout(() => {
      this.whisperTimer = null;
      this.scheduleWhisper();
    }, Math.max(0, ts - Date.now()));
    if (this.whisperTimer.unref) this.whisperTimer.unref();
  }

  /** 某只宠物可用的动画名（供本地对话点播，避免点到不存在的素材） */
  animNamesFor(petId) {
    const out = new Set();
    for (const conf of Object.values(this.config || {})) {
      if (!conf || !Array.isArray(conf.pets) || !conf.pets.some((p) => p && p.id === petId)) continue;
      const a = conf.animations || {};
      for (const k of ['idle', 'turn', 'drag', 'clicks']) {
        (a[k] || []).forEach((x) => { const n = typeof x === 'string' ? x : x && x.name; if (n) out.add(n); });
      }
      ((a.moves && a.moves.actions) || []).forEach((x) => { const n = typeof x === 'string' ? x : x && x.name; if (n) out.add(n); });
      for (const cat of a.categories || []) (cat.actions || []).forEach((x) => { const n = typeof x === 'string' ? x : x && x.name; if (n) out.add(n); });
      for (const arr of Object.values(a.events || {})) {
        if (Array.isArray(arr)) arr.forEach((x) => { if (x) out.add(x); });
      }
    }
    return [...out].filter(Boolean);
  }

  /** 当前宠物实例列表（拍平所有角色组，顺序 = 配置里 main → cast 的键顺序） */
  get petsList() {
    if (!this.config) return [];
    const out = [];
    for (const conf of Object.values(this.config)) {
      if (conf && Array.isArray(conf.pets)) out.push(...conf.pets);
    }
    return out;
  }

  /**
   * 启动服务。端口被占用时自动向后顺延（最多试 20 个），全失败才抛错。
   * @param {number} preferredPort
   */
  async start(preferredPort = 3080) {
    this.loadConfig();
    for (let i = 0; i < 20; i += 1) {
      const port = preferredPort + i;
      try {
        this.server = await this.listen(port);
        this.port = port;
        break;
      } catch (error) {
        if (error && error.code !== 'EADDRINUSE') throw error;
      }
    }
    if (!this.server) throw new Error(`本地服务起不来：${preferredPort} 起 20 个端口都被占用`);
    this.log(`[host] 监听 ${this.origin}${ROUTE_PREFIX}/`);
    this.scheduleWhisper();
    return this;
  }

  /**
   * 在指定端口上建服务；监听成功才 resolve。
   * @param {number} port
   * @returns {Promise<import('node:http').Server>}
   */
  listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((error) => {
          this.send(res, 500, { error: String((error && error.message) || error) });
        });
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        server.on('error', (error) => this.log(`[host] 服务错误：${error && error.message}`));
        resolve(server);
      });
    });
  }

  /** 关服务与定时器 */
  async stop() {
    if (this.whisperTimer) clearTimeout(this.whisperTimer);
    this.whisperTimer = null;
    if (this.chatResetTimer) clearTimeout(this.chatResetTimer);
    this.chatResetTimer = null;
    // 清掉所有一次性玩法定时器，并把互动记忆强制落盘
    if (this.play) { try { this.play.stop(); } catch { /* 静默 */ } }
    if (this.memory) { try { this.memory.markBye(); this.memory.flush(true); } catch { /* 静默 */ } }
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  // ---------------------------------------------------------------- 配置

  /**
   * 读配置并规范成 renderer 认得的成品形状：
   * `{ main: { pets[], animations, animationWeights, physics, confineToScreen, eventsRefreshSec } }`。
   * flattenConfigPets 就按这层结构拍平，assetRoot 取键名（这里恒为 'main'）。
   */
  loadConfig() {
    const raw = fs.readFileSync(this.configPath, 'utf8');
    let cfg;
    try {
      cfg = parseJsonc(raw);
    } catch (error) {
      throw new Error(`配置文件解析失败（${this.configPath}）：${error.message}`);
    }
    if (!cfg || typeof cfg !== 'object') throw new Error(`配置文件内容不是对象：${this.configPath}`);

    const petCfg = cfg.pet && typeof cfg.pet === 'object' ? cfg.pet : {};
    const animations = cfg.animations && typeof cfg.animations === 'object' ? cfg.animations : {};
    normalizeAnimations(animations);

    // 多宠物：配置可以写 `pets: [ {...}, {...} ]`（每只一套外观/尺寸/角落/滤镜）；
    // 老配置只有单个 `pet` 对象，等价于只有一只的列表。两种写法都认，谁在 `pets` 里谁生效。
    const petList =
      Array.isArray(cfg.pets) && cfg.pets.length > 0
        ? cfg.pets.filter((p) => p && typeof p === 'object')
        : [petCfg];
    const pets = petList.map((item, index) => normalizePet(item, index));

    const merged = {
      main: {
        pets,
        animations,
        animationWeights: cfg.animationWeights || { idle: 50, turn: 10, move: 20 },
        physics: Object.assign({}, DEFAULT_PHYSICS, cfg.physics || {}),
        confineToScreen: cfg.confineToScreen === true,
        // 音效（全局，所有宠物共用）：渲染端 Sfx.configure 直接吃这个对象
        sound: cfg.sound && typeof cfg.sound === 'object' ? cfg.sound : { enabled: true, volume: 0.35 },
        eventsRefreshSec: { whisper: Number(cfg.whisper && cfg.whisper.intervalSec) || 300 },
        // 逐项功能开关（state.json 的 switches）：渲染端启动时据此初始化，
        // 运行期变化由主进程经 IPC 直接推给窗口，不重建窗口、不重载页面
        switches: this.currentSwitches(),
      },
    };

    // 额外角色组（`cast`）：每组自带一套动画素材目录与自己的动画池。
    // 为什么需要它：不同的角色是**两套不同的视频素材**（阳飙灰白狐 / 凌宇薄荷绿狐），
    // 渲染端按 assetRoot（= 本层键名）拼 `/thumb/<root>/<name>.webm`，宿主据此映射到不同目录。
    // 组内不写 animations 就继承 main 的编排；但继承来的动作名如果在这组素材里没有，会 404，
    // 所以自带素材的角色**必须显式写自己的 animations**（只列它真有的那几段）。
    /** @type {Record<string, string>} 素材根 → assets 下的子目录名 */
    const assetDirs = { main: 'animation' };
    if (cfg.cast && typeof cfg.cast === 'object') {
      for (const [key, rawGroup] of Object.entries(cfg.cast)) {
        const group = rawGroup && typeof rawGroup === 'object' ? rawGroup : {};
        const list = Array.isArray(group.pets) ? group.pets.filter((p) => p && typeof p === 'object') : [];
        if (list.length === 0) continue;
        const groupAnims = group.animations && typeof group.animations === 'object' ? group.animations : animations;
        normalizeAnimations(groupAnims);
        merged[key] = {
          pets: list.map((item, index) => normalizePet(item, index, key)),
          animations: groupAnims,
          animationWeights: group.animationWeights || merged.main.animationWeights,
          physics: merged.main.physics,
          confineToScreen: merged.main.confineToScreen,
          eventsRefreshSec: merged.main.eventsRefreshSec,
        };
        assetDirs[key] = String(group.assetDir || `animation-${key}`);
      }
    }
    this.assetDirs = assetDirs;

    this.config = this.applyOverlay(merged, cfg);
    // 每只宠物自己那份开关（全局默认 + 它的覆盖）：渲染端启动时据此初始化这一只的行为，
    // 运行期变化由主进程**按窗口定向**推送（两只互不影响）。
    for (const section of Object.values(this.config)) {
      if (!section || !Array.isArray(section.pets)) continue;
      for (const pet of section.pets) {
        if (pet && pet.id) pet.switches = this.currentSwitches(pet.id);
      }
    }
    this.whisperConfig = Object.assign(
      { enabled: true, minSec: 180, maxSec: 420, lines: [] },
      cfg.whisper && typeof cfg.whisper === 'object' ? cfg.whisper : {},
    );
    return this.config;
  }

  /** 重载配置：重读文件 + 通知外层重建窗口 */
  reload() {
    this.loadConfig();
    this.scheduleWhisper();
    this.onReload();
    this.log('[host] 配置已重载');
    return this.config;
  }

  // ---------------------------------------------------------------- 状态叶子

  /**
   * 写一个叶子（counter 自增）。
   * @param {'sections'|'pets'} kind
   * @param {string} petId sections 时传 '_'
   * @param {string} name
   * @param {unknown} data
   */
  writeLeaf(kind, petId, name, data) {
    if (kind === 'sections') {
      const prev = this.sections[name];
      this.sections[name] = { counter: (prev ? prev.counter : 0) + 1, data };
      return;
    }
    const bucket = this.pets[petId] || (this.pets[petId] = {});
    const prev = bucket[name];
    bucket[name] = { counter: (prev ? prev.counter : 0) + 1, data };
  }

  /**
   * 让宠物说一句话（弹气泡 + 播碎碎念动画）。
   * @param {string} petId
   * @param {string} text
   */
  say(petId, text, raw) {
    if (!text) return;
    const t = String(text);
    this.writeLeaf('pets', petId, 'say', { text: t });
    // 去重/记忆记「原文」：加过口癖前缀的句子不该污染台词池的比对
    this.noteSaid(petId, raw === undefined ? t : String(raw));
    this.log(`[host] ${petId} 说：${t}`);
    // 社交钩子：另一只偶尔接一句 / 三只接力（play-modes 内部防递归）
    if (this.play) { try { this.play.afterSay(petId, t); } catch { /* 静默 */ } }
  }

  /**
   * 记一句「已经说过的话」。碎碎念与场景感知共用这个窗口，
   * 免得刚提醒完久坐、转头又来一句「我在这儿陪你」。
   * @param {string} petId
   * @param {string} text
   */
  noteSaid(petId, text) {
    if (!text) return;
    const key = petId || '_';
    const t = String(text);
    const arr = this.recentByPet[key] || (this.recentByPet[key] = []);
    arr.push(t);
    if (arr.length > 8) arr.shift();
    this.whisperLastByPet[key] = t;
    this.whisperLast = t;
    this.lastSaidAt = Date.now();
  }

  /**
   * 点播一个动画（等价于在右键菜单里点同名项）。
   * @param {string} petId
   * @param {string} name
   */
  playAnim(petId, name) {
    if (!name) return;
    this.writeLeaf('pets', petId, 'anim', { name: String(name) });
    this.log(`[host] ${petId} 点播动画：${name}`);
  }

  // ---------------------------------------------------------------- 碎碎念

  /** 排下一次碎碎念（随机间隔；关掉就不再排） */
  scheduleWhisper() {
    if (this.whisperTimer) clearTimeout(this.whisperTimer);
    this.whisperTimer = null;
    const cfg = this.whisperConfig;
    if (!cfg || cfg.enabled === false) return;
    if (Date.now() < this.silentUntil) return; // 「别吵」期间不排下一句，恢复定时器到点会再调
    // 逐项开关「自动碎碎念」：按宠物各自判断——某只关掉，就不再把台词排到它身上；
    // 两只都关掉时干脆不排下一次（手动右键「说句话」走 /whisper，不经过这里，所以那条路径不受影响）。
    // 多宠物：在**开启了碎碎念且有台词**的宠物里随机挑一只说话（原来恒取第一只，
    // 第二只就只能干站着）。只有一只时行为与从前完全一致。
    // 被隐藏的排除在外：它不在屏幕上，说了也没人看见，只是白排一次定时器。
    // 台词按角色分流：whisper.linesByPet[pet.id] 优先，没配的角色回落全局 lines。
    // 三只外观性格不同，共用一套会串味（云逸不该说"我翅膀今天有点痒"）。
    const candidates = this.petsList.filter(
      (p) =>
        p &&
        p.whisperEnabled !== false &&
        this.isPetVisible(p.id) &&
        this.currentSwitches(p.id).whisper !== false &&
        this.linesFor(p.id).length > 0,
    );
    if (candidates.length === 0) return;
    let pet = candidates[Math.floor(Math.random() * candidates.length)];
    // 补话必须接在同一只宠物身上，不然像别人插嘴
    if (this.afterglowPet) {
      const same = candidates.find((p) => p.id === this.afterglowPet);
      if (same) pet = same;
      this.afterglowPet = null;
    }

    const isAfterglow = this.afterglow === true;
    this.afterglow = false;
    const hour = new Date().getHours();
    const late = hour >= 23 || hour < 6;
    let waitMs;
    if (isAfterglow) {
      // 刚说完又想起什么：隔 20~70 秒补一句，补话不再连锁
      waitMs = (20 + Math.random() * 50) * 1000;
    } else {
      const min = Math.max(20, Number(cfg.minSec) || 180);
      const max = Math.max(min, Number(cfg.maxSec) || 420);
      // 夜里人也不爱说话，间隔拉长一点
      waitMs = (min + Math.random() * (max - min)) * 1000 * (late ? 1.6 : 1);
    }
    // 无论哪个通道刚开过口，至少隔 25 秒再说，别两句叠在一起
    const since = Date.now() - (this.lastSaidAt || 0);
    waitMs = Math.max(waitMs, Math.max(0, 25000 - since));

    this.whisperTimer = setTimeout(() => {
      this.whisperTimer = null;
      const base = this.pickLine(this.linesFor(pet.id), pet.id);
      const spoken = isAfterglow
        ? afterglowLine(base)
        : cfg.humanize !== false
          ? humanizeLine(base, Math.random, cfg.humanizeRate)
          : base;
      this.say(pet.id, spoken, base);
      if (!isAfterglow && !late && Math.random() < clampUnit(cfg.afterglowChance, 0.18)) {
        this.afterglow = true;
        this.afterglowPet = pet.id;
      }
      this.scheduleWhisper();
    }, waitMs);
    // 别让定时器把进程钉住（窗口全关时 node 仍能退出）
    if (this.whisperTimer.unref) this.whisperTimer.unref();
  }

  /**
   * 取某只宠物的台词池：优先 whisper.linesByPet[petId]，没配就回落全局 lines。
   * @param {string} petId
   * @returns {string[]}
   */
  linesFor(petId) {
    const cfg = this.whisperConfig || {};
    const own = cfg.linesByPet && cfg.linesByPet[petId];
    const pool = Array.isArray(own) && own.length ? own : cfg.lines;
    return (Array.isArray(pool) ? pool : []).filter((l) => typeof l === 'string' && l.trim());
  }

  /**
   * 抽一句台词：避开这只宠物最近说过的 8 句（原来只避上一句，几轮内就会复读）。
   * 记录交给 say → noteSaid，避免加过口癖的文本污染台词池比对。
   * @param {string[]} lines
   * @param {string} [petId] 传了就按角色分别去重
   * @param {() => number} [rnd] 可注入随机源（自测）
   * @returns {string}
   */
  pickLine(lines, petId, rnd) {
    if (lines.length === 1) return lines[0];
    const R = typeof rnd === 'function' ? rnd : Math.random;
    const key = petId || '_';
    const recent = this.recentByPet[key] || [];
    let pick = lines[0];
    for (let i = 0; i < 12; i += 1) {
      pick = lines[Math.floor(R() * lines.length)];
      if (!recent.includes(pick)) break;
    }
    return pick;
  }

  // ---------------------------------------------------------------- HTTP

  /**
   * 路由分发。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async handle(req, res) {
    const url = new URL(req.url || '/', this.origin);
    const pathname = decodeURIComponent(url.pathname);

    if (!pathname.startsWith(ROUTE_PREFIX)) {
      return this.send(res, 404, { error: 'not found' });
    }
    const route = pathname.slice(ROUTE_PREFIX.length) || '/';
    const method = (req.method || 'GET').toUpperCase();

    if (route === '/config' && method === 'GET') {
      return this.send(res, 200, this.config);
    }
    if (route === '/state' && method === 'GET') {
      return this.send(res, 200, { sections: this.sections, pets: this.pets });
    }
    if (route === '/health' && method === 'GET') {
      return this.send(res, 200, { ok: true, port: this.port, pets: this.petsList.map((p) => p.id) });
    }
    if (route === '/reload' && method === 'POST') {
      try {
        this.reload();
        return this.send(res, 200, { ok: true });
      } catch (error) {
        return this.send(res, 500, { ok: false, error: String((error && error.message) || error) });
      }
    }
    if (route === '/whisper' && method === 'POST') {
      const petId = url.searchParams.get('pet') || (this.petsList[0] || {}).id;
      const lines = this.linesFor(petId);
      if (!petId || lines.length === 0) return this.send(res, 200, { ok: false, reason: 'no-lines' });
      this.say(petId, this.pickLine(lines, petId));
      return this.send(res, 200, { ok: true });
    }
    if (route === '/anim' && method === 'POST') {
      const body = await this.readJson(req);
      const petId = url.searchParams.get('pet') || body.pet || (this.petsList[0] || {}).id;
      const name = body.name || body.label;
      if (!petId || !name) return this.send(res, 400, { ok: false, error: '需要 pet 与 name' });
      this.playAnim(petId, name);
      return this.send(res, 200, { ok: true });
    }
    // 对话：填了 DeepSeek key 就真联网，没填 / 失败则回退本地关键词引擎。
    // 两条路径都把回复写进 pets.<id>.say，renderer 照旧从 /state 拉，不需要改渲染端。
    // 这是全项目**唯一**的 AI 调用点：碎碎念、点击、待机、捉迷藏都不会走这里。
    if (route === '/chat' && method === 'POST') {
      const body = await this.readJson(req);
      if (!this.play) return this.send(res, 200, { ok: false, reason: 'not-ready' });
      const petId = url.searchParams.get('pet') || body.pet || (this.petsList[0] || {}).id;
      const text = String(body.text || '').trim();
      const local = () => this.play.handleChat(petId, text);
      // 降级统一出口：先让本地引擎给一句，再告诉前端「这次为什么没走 AI」
      const fallback = (code, message) => this.send(res, 200, Object.assign({}, local(), {
        degraded: true,
        llmError: code,
        llmMessage: message || describeError(code),
      }));

      // 没 key / 空消息：完全本地，不产生任何网络请求
      if (!text || !this.llm || !this.llm.configured()) {
        return this.send(res, 200, local());
      }

      // 并发闸门：上一句还在飞，直接本地回，绝不并行发两个请求
      if (this.chatBusy) return fallback('busy');
      const cfg = (this.llm && this.llm.cfg) || {};
      let guard = null;
      try { guard = this.chatStore ? this.chatStore.canChat(cfg) : null; } catch { guard = null; }
      // 每日条数 / 每日预算 / 最短间隔，任一不过就本地回，不碰 API
      if (guard && guard.ok !== true) return fallback(guard.reason);

      this.chatBusy = true;
      try {
        const ctx = this.play.contextFor(petId);
        const r = await this.llm.reply(petId, text, ctx, { source: 'chat' });
        if (!r.ok) return fallback(r.error);
        // 只有成功回复才计数；失败/被拦截不计入每日条数
        try {
          this.chatStore.addUsage({
            messages: 1,
            promptTokens: r.usage && r.usage.prompt_tokens,
            completionTokens: r.usage && r.usage.completion_tokens,
            costCny: r.costCny,
          });
        } catch { /* 用量记不上不影响回复 */ }
        // 刷新「聊天入口是否可用」：刚好用到上限时，下一次右键就没有「聊一句」了
        this.publishChatUsage();
        try { this.play.noteChat(petId); } catch { /* 静默 */ }
        this.say(petId, r.text);
        return this.send(res, 200, {
          ok: true, kind: 'llm', text: r.text, costCny: r.costCny, peak: r.peak,
        });
      } finally {
        this.chatBusy = false;
      }
    }
    // 角色卡摘要：给聊天弹窗展示「现在是谁在跟你说话」，不含完整 system prompt
    if (route === '/character' && method === 'GET') {
      const petId = url.searchParams.get('pet') || (this.petsList[0] || {}).id;
      return this.send(res, 200, { ok: true, card: cardSummary(petId) });
    }
    // 对话设置：只暴露「有没有配」，绝不把 key 回传给渲染端
    if (route === '/chat-config') {
      if (method === 'GET') {
        let key = '';
        try { key = this.chatStore ? String(this.chatStore.getApiKey() || '') : ''; } catch { /* 静默 */ }
        const cfg = (this.llm && this.llm.cfg) || {};
        let usage = null;
        try { usage = this.chatStore ? this.chatStore.summary(cfg) : null; } catch { /* 静默 */ }
        return this.send(res, 200, {
          ok: true,
          provider: 'deepseek',
          model: cfg.model || 'deepseek-flash',
          configured: key.trim().length > 0,
          onlyOnChat: cfg.onlyOnChat !== false,
          usage,
        });
      }
      if (method === 'POST') {
        const body = await this.readJson(req);
        const key = String(body.apiKey || '').trim();
        if (key && !/^sk-[A-Za-z0-9_-]{10,}$/.test(key)) {
          return this.send(res, 200, { ok: false, reason: 'bad-key', message: describeError('bad-key') });
        }
        if (!this.chatStore) return this.send(res, 200, { ok: false, reason: 'not-ready' });
        try {
          this.chatStore.setApiKey(key);
        } catch (e) {
          return this.send(res, 200, { ok: false, reason: 'config-error', message: String(e.message || e) });
        }
        if (this.llm) this.llm.reset(); // 换 key = 换人，别把旧上下文带过去
        // 填/清 key 会改变「聊天是否需要受额度限制」，同步一次入口状态
        this.publishChatUsage();
        return this.send(res, 200, { ok: true, configured: key.length > 0 });
      }
    }
    // 渲染端上报互动（点击 / 拖拽 / 抛掷 / 捉迷藏找到 / 连击）：一次性请求，无轮询
    if (route === '/event' && method === 'POST') {
      const body = await this.readJson(req);
      if (!this.play) return this.send(res, 200, { ok: false });
      return this.send(res, 200, this.play.handleEvent(String(body.pet || ''), String(body.kind || ''), body));
    }
    if (route.startsWith('/thumb/')) {
      // /thumb/<素材根>/<动画名>.webm —— 素材根 = 角色组键名，映射到 assets 下的子目录
      // （main → assets/animation，额外角色组 → 它在配置 cast.<key>.assetDir 指定的目录）
      const rest = route.slice('/thumb/'.length);
      const root = decodeURIComponent(rest.slice(0, rest.indexOf('/')));
      const name = rest.slice(rest.indexOf('/') + 1);
      const dir = (this.assetDirs && this.assetDirs[root]) || 'animation';
      return this.sendFile(req, res, path.join(this.appRoot, 'assets', dir), name);
    }
    if (route.startsWith('/font/')) {
      const name = route.slice('/font/'.length);
      return this.sendFile(req, res, path.join(this.appRoot, 'assets', 'font'), name);
    }
    if (route.startsWith('/pic/')) {
      const name = route.slice('/pic/'.length);
      return this.sendFile(req, res, path.join(this.appRoot, 'assets', 'pic'), name);
    }
    // 余额 / 对话：独立包不提供（renderer 对这两条失败是静默的，不会弹错误）
    return this.send(res, 404, { error: `no route: ${route}` });
  }

  /**
   * 发 JSON。
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {unknown} body
   */
  send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  }

  /**
   * 发静态文件（视频支持 Range，Chromium 播视频会带 range 头）。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} dir
   * @param {string} name 含扩展名的文件名（已 decodeURIComponent）
   */
  sendFile(req, res, dir, name) {
    const safe = path.basename(name);
    const file = path.join(dir, safe);
    const ext = path.extname(safe).toLowerCase();
    const type = MIME[ext];
    if (!type) return this.send(res, 403, { error: `unsupported type: ${ext}` });
    fs.stat(file, (error, stat) => {
      if (error || !stat.isFile()) {
        // 打包版里明文 webm 已被加密封包（scripts/seal-anim.js），只剩同名的 .webm.enc
        const enc = file + '.enc';
        fs.stat(enc, (encErr, encStat) => {
          if (!encErr && encStat.isFile()) return this.sendSealed(req, res, enc, type);
          return this.send(res, 404, { error: `missing asset: ${safe}` });
        });
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
        if (m) {
          let start = m[1] === '' ? stat.size - Number(m[2]) : Number(m[1]);
          let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : stat.size - 1;
          start = Math.max(0, Math.min(start, stat.size - 1));
          end = Math.max(start, Math.min(end, stat.size - 1));
          res.writeHead(206, {
            'content-type': type,
            'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${stat.size}`,
            'accept-ranges': 'bytes',
            'cache-control': 'public, max-age=31536000, immutable',
          });
          fs.createReadStream(file, { start, end }).pipe(res);
          return;
        }
      }
      res.writeHead(200, {
        'content-type': type,
        'content-length': stat.size,
        'accept-ranges': 'bytes',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      fs.createReadStream(file).pipe(res);
    });
  }

  /**
   * 发送加密动画：在内存中解密成 video/webm，支持 Range。
   * 响应标记 no-store，避免 Chromium 把解密后的明文写进磁盘缓存。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} file .webm.enc 路径
   * @param {string} type MIME
   */
  sendSealed(req, res, file, type) {
    let plain = this.animCache.get(file);
    if (plain) {
      // 命中后挪到队尾（LRU）
      this.animCache.delete(file);
      this.animCache.set(file, plain);
    } else {
      let blob;
      try {
        blob = fs.readFileSync(file);
      } catch {
        return this.send(res, 404, { error: `missing asset: ${path.basename(file)}` });
      }
      try {
        plain = animVault.decryptBuffer(blob);
      } catch (error) {
        this.log('[host] 动画解密失败 ' + path.basename(file) + '：' + (error && error.message ? error.message : error));
        return this.send(res, 500, { error: 'asset decrypt failed' });
      }
      this.animCache.set(file, plain);
      // 只留最近 4 段 / 最多 16MB 明文在内存里，避免 31 段约 30MB 常驻
      let bytes = 0;
      for (const buf of this.animCache.values()) bytes += buf.length;
      while (this.animCache.size > 4 || bytes > 16 * 1024 * 1024) {
        const oldest = this.animCache.keys().next().value;
        bytes -= this.animCache.get(oldest).length;
        this.animCache.delete(oldest);
      }
    }
    const size = plain.length;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
      if (m) {
        let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
        let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : size - 1;
        start = Math.max(0, Math.min(start, size - 1));
        end = Math.max(start, Math.min(end, size - 1));
        res.writeHead(206, {
          'content-type': type,
          'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${size}`,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
        });
        res.end(plain.subarray(start, end + 1));
        return;
      }
    }
    res.writeHead(200, {
      'content-type': type,
      'content-length': size,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    });
    res.end(plain);
  }

  /**
   * 读 JSON 请求体（空体给 {}）。
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<Record<string, unknown>>}
   */
  readJson(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        if (!data) return resolve({});
        try {
          const parsed = JSON.parse(data);
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }
}

module.exports = {
  PetHost, ROUTE_PREFIX, DEFAULT_PHYSICS,
  humanizeLine, afterglowLine, clampUnit,
};
