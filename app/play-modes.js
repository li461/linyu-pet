'use strict';
/**
 * 阳飙 · 关系与玩法（事件驱动，全部一次性 setTimeout，零常驻循环）
 *
 * 四件事：
 *   · 三只互相认识：传话、接力说话、争宠吃醋（复用 host.say 与已有台词通道）
 *   · 本地对话：把聊天框的 /chat 请求交给 chat-engine，执行点播动画 / 静音 / 小约定
 *   · 捉迷藏：主进程挑一只，渲染端缩小藏起来，用户点中即算找到（跨窗广播通道已存在）
 *   · 久别问候：隔了很久没见，第一句带具体时长
 */

const { reply } = require('./chat-engine');

const RELAY = [
  ['我刚才…', '看见你', '盯了屏幕好久。'],
  ['要说个事…', '嗯？', '你该起来走走了。'],
  ['一、', '二、', '三！好，一起发呆。'],
];
const ECHO = ['它也这么觉得。', '我听见了。', '嗯，我也在。', '别听它的，听我的。'];
const JEALOUS = ['哼，我也不是没有尾巴。', '光摸它，我这儿也活着呢。', '好吧，我数到三就不生气了。'];
const FOUND = ['找到我啦！算你厉害。', '被你逮到了，好嘛。', '嗯，你眼光还是这么好。'];

function pick(arr, rnd) { return arr[Math.floor(rnd() * arr.length)]; }

class PlayModes {
  /**
   * @param {object} deps
   * @param {object} deps.host PetHost 实例
   * @param {object} deps.memory PetMemory 实例
   * @param {object} deps.helperApi 窗口层（visibilityMap / petIds / sendToPet）
   * @param {object} deps.cfg 顶层 play 配置
   */
  constructor(deps) {
    this.host = deps.host;
    this.memory = deps.memory;
    this.helperApi = deps.helperApi || {};
    this.cfg = Object.assign({
      // 默认「克制」档：自动反应刻意稀疏，别让宠物一直抢戏。
      // 用户主动的点击 / 拖拽 / 抛掷 / 右键点播 / 聊天指令完全不经过这里的概率与冷却。
      enabled: true, social: true, relayChance: 0.025, echoChance: 0.05,
      // 所有自动社交反应（接力、传话、争宠）共用的一道闸门：冷却内最多一次。
      socialCooldownSec: 300,
      jealousyClicks: 5, throwCombo: 3,
      // 会话开始后自动开一局捉迷藏：默认关。想玩在聊天里说「捉迷藏」即可。
      autoHideSeek: false, hideSeekPerDay: 1,
      promiseMin: 10, absentMinutes: 480,
    }, deps.cfg || {});
    this.now = deps.now || (() => Date.now());
    this.rnd = deps.rnd || Math.random;
    this.timers = [];
    this.inSocial = false;
    this.lastJealousAt = 0;
    this.lastSocialAt = -Infinity; // 会话里的第一次自动反应不等待
    this.hideSeek = null;
  }

  /**
   * 自动社交的全局节奏闸门：冷却窗口内最多放行一次「别人接话 / 争宠」。
   * 没被概率命中的句子不消耗配额，所以不会白白把冷却吃掉。
   * @returns {boolean}
   */
  trySocial() {
    const gap = Math.max(0, Number(this.cfg.socialCooldownSec) || 0) * 1000;
    const now = this.now();
    if (now - this.lastSocialAt < gap) return false;
    this.lastSocialAt = now;
    return true;
  }

  /** 一次性定时器；stop() 统一清掉，退出时不留尾巴 */
  later(fn, ms) {
    const t = setTimeout(() => {
      this.timers = this.timers.filter((x) => x !== t);
      try { fn(); } catch { /* 静默 */ }
    }, Math.max(0, ms));
    this.timers.push(t);
    if (t.unref) t.unref();
    return t;
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    try { this.memory.flush(true); } catch { /* 静默 */ }
  }

  visiblePets(exclude) {
    const ids = typeof this.helperApi.petIds === 'function' ? this.helperApi.petIds() : [];
    return ids.filter((id) => id !== exclude && this.host.isPetVisible(id) !== false);
  }

  /** 每句说完后的社交钩子。防递归：社交自己说的那句不再触发 */
  afterSay(petId, text) {
    if (!this.cfg.enabled || this.cfg.social === false || this.inSocial) return;
    if (text && /^(新成就|找到我|被你逮|嗯，你眼光)/.test(text)) return;
    const r = this.rnd();
    const others = this.visiblePets(petId);
    if (!others.length) return;

    const relay = Number(this.cfg.relayChance);
    const echo = Number(this.cfg.echoChance);
    if (r >= relay + echo) return;
    // 关键：自动接话走全局闸门。以前每句 say 都有 18% 概率再引出一串反应，
    // 碎碎念 / 场景提醒 / 成就 / 小约定叠在一起就显得一直在闹。
    if (!this.trySocial()) return;

    if (r < relay && others.length >= 2) {
      const seg = pick(RELAY, this.rnd);
      const cast = [petId, others[0], others[1]];
      this.inSocial = true;
      cast.forEach((id, i) => {
        this.later(() => this.host.say(id, seg[i]), 1400 * (i + 1));
      });
      this.later(() => { this.inSocial = false; }, 1400 * (cast.length + 1));
      return;
    }
    const other = pick(others, this.rnd);
    this.inSocial = true;
    this.later(() => {
      this.host.say(other, pick(ECHO, this.rnd));
      this.inSocial = false;
    }, 1200 + Math.floor(this.rnd() * 1300));
  }

  /** 争宠：同一只被连点 N 次，另一只酸一句（带 2 分钟冷却） */
  maybeJealous(petId, result) {
    if (!result || !result.jealous || this.cfg.social === false) return;
    const now = this.now();
    if (now - this.lastJealousAt < 120000) return;
    const others = this.visiblePets(petId);
    if (!others.length) return;
    if (!this.trySocial()) return; // 与接力/传话共用节奏闸门，避免连点后并排冒出好几只
    this.lastJealousAt = now;
    const other = pick(others, this.rnd);
    this.inSocial = true;
    this.later(() => {
      this.host.say(other, pick(JEALOUS, this.rnd));
      this.inSocial = false;
    }, 900);
  }

  /** 渲染端上报的互动事件 */
  handleEvent(petId, kind, extra) {
    if (!petId) return { ok: false };
    const e = Object.assign({}, extra);
    e.jealousyClicks = Number(this.cfg.jealousyClicks) || 5;
    const res = this.memory.record(petId, kind, e);
    this.host.publishMemory();
    if (kind === 'click') this.maybeJealous(petId, res);
    if (kind === 'found' && this.hideSeek && this.hideSeek.petId === petId) {
      this.hideSeek = null;
      this.host.say(petId, pick(FOUND, this.rnd));
    }
    if (res.achievements && res.achievements.length) {
      const label = res.achievements[0];
      this.later(() => this.host.say(petId, `新成就：${label}`), 1600);
    }
    return { ok: true, points: res.points, level: res.level };
  }

  /** 给 DeepSeek 的角色上下文：名字、称呼、关系阶段、心情、久别时长 */
  contextFor(petId) {
    const pet = (this.host.petsList || []).find((p) => p.id === petId) || {};
    return {
      name: pet.name || petId,
      address: this.memory.address(petId),
      level: this.memory.level(petId).name,
      // 数值心情（-2..2）给角色卡用；moodWord 仍保留给本地台词
      mood: this.memory.mood(petId),
      moodWord: this.memory.moodWord(petId),
      gapMinutes: this.memory.sessionGap(),
      // 时段：深夜语气要收着点
      hour: new Date(this.now()).getHours(),
      // 累计聊过多少次，让模型知道「不是第一次见面」
      chats: Number((this.memory.data.total || {}).chat) || 0,
    };
  }

  /** LLM 成功回过后记一次聊天互动（涨积分/心情），台词已经由 host 写了，这里不再 say */
  noteChat(petId) {
    this.memory.record(petId, 'chat', {});
    this.host.publishMemory();
  }

  /** /chat 路由的执行体 */
  handleChat(petId, text) {
    const id = petId || (this.host.petsList[0] || {}).id;
    if (!id) return { ok: false, reason: 'no-pet' };
    const pet = this.host.petsList.find((p) => p.id === id) || {};
    const gap = this.memory.sessionGap();
    const out = reply(text, {
      petId: id,
      petName: pet.name || id,
      animNames: typeof this.host.animNamesFor === 'function' ? this.host.animNamesFor(id) : [],
      address: this.memory.address(id),
      moodWord: this.memory.moodWord(id),
      gapMinutes: gap,
      hour: new Date(this.now()).getHours(),
      rnd: this.rnd,
    });

    this.memory.record(id, 'chat', { moodDelta: out.moodDelta });
    this.host.publishMemory();
    if (out.anim) this.host.playAnim(id, out.anim);
    this.host.say(id, out.text, out.text);

    if (out.silentMs) {
      this.host.silentUntil = this.now() + out.silentMs;
      this.host.pauseWhisperUntil(this.host.silentUntil);
    }
    if (out.promiseMin) {
      const mins = Math.max(1, Math.min(120, Number(out.promiseMin) || this.cfg.promiseMin));
      this.later(() => {
        this.host.say(id, `${mins} 分钟到啦，我来了。`);
      }, mins * 60000);
    }
    if (out.action === 'hide-seek') this.startHideSeek(id);
    return { ok: true, kind: out.kind, text: out.text };
  }

  /** 捉迷藏：一天最多一次，一次性定时器到点自动收场 */
  startHideSeek(petId) {
    if (this.cfg.enabled === false || !this.memory.canHideSeekToday()) return false;
    const target = petId && this.host.isPetVisible(petId) !== false
      ? petId
      : (this.visiblePets('')[0] || '');
    if (!target) return false;
    this.memory.markHideSeekDay();
    this.hideSeek = { petId: target, until: this.now() + 180000 };
    if (this.helperApi && typeof this.helperApi.sendToPet === 'function') {
      this.helperApi.sendToPet(target, 'pet:hide-seek', { mode: 'start' });
    }
    const hint = this.visiblePets(target)[0];
    if (hint) this.host.say(hint, `${target} 藏起来了，找到它就点一下。`);
    this.later(() => {
      if (this.hideSeek && this.hideSeek.petId === target) {
        this.hideSeek = null;
        if (this.helperApi && typeof this.helperApi.sendToPet === 'function') {
          this.helperApi.sendToPet(target, 'pet:hide-seek', { mode: 'end' });
        }
      }
    }, 180000);
    return true;
  }

  /** 会话开始：隔了很久没见，第一句带具体时长 */
  greetIfLongAbsent() {
    const gap = this.memory.sessionGap();
    this.memory.markHello();
    const ids = this.visiblePets('');
    // 自动捉迷藏默认不开启：一开机就自己跑出来太闹。想玩在聊天里说「捉迷藏」。
    // 显式把 play.autoHideSeek 设 true 才会排这一局（延迟 5 分钟、每天最多一次）。
    if (this.cfg.autoHideSeek === true && ids.length >= 2 &&
        this.memory.canHideSeekToday() && this.rnd() < 0.2) {
      this.later(() => this.startHideSeek(ids[Math.floor(this.rnd() * ids.length)]), 300000);
    }
    if (gap < Number(this.cfg.absentMinutes)) return false;
    if (!ids.length) return false;
    const id = ids[0];
    const hours = Math.round(gap / 60);
    this.later(() => {
      this.host.say(id, hours >= 20 ? `你走了快 ${hours} 小时，我还在这儿呢。` : `${hours} 小时没见，回来啦。`);
    }, 2500);
    return true;
  }
}

module.exports = { PlayModes, RELAY, ECHO, JEALOUS, FOUND };
