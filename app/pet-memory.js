'use strict';
/**
 * 阳飙 · 互动记忆（纯状态，零定时器、零网络）
 *
 * 只做一件事：让每次互动「留下痕迹」。所有累加都由已有事件驱动（点击 / 拖拽 / 抛掷 /
 * 聊天 / 说话 / 回来），不新增任何常驻循环。写盘按 10 秒节流 + 退出时强制落盘，
 * 复用 settings.writeState 的原子替换。
 */

const ACHIEVEMENTS = [
  { key: 'first-click', label: '第一次摸到它', hit: (d) => (d.total.click || 0) >= 1 },
  { key: 'first-throw', label: '第一次被甩出去', hit: (d) => (d.total.throw || 0) >= 1 },
  { key: 'click-50', label: '摸了 50 次', hit: (d) => (d.total.click || 0) >= 50 },
  { key: 'chat-10', label: '聊了 10 句', hit: (d) => (d.total.chat || 0) >= 10 },
  { key: 'days-3', label: '连续来了 3 天', hit: (d) => (d.seenDays || []).length >= 3 },
  { key: 'hide-seek', label: '捉迷藏找到了', hit: (d) => !!d.hideSeekFound },
  { key: 'combo-3', label: '抛接三连', hit: (d) => (d.bestCombo || 0) >= 3 },
  { key: 'night-owl', label: '陪你熬过夜', hit: (d) => !!d.nightOwl },
];

const LEVELS = [
  { at: 0, name: '陌生', address: '你' },
  { at: 20, name: '眼熟', address: '你呀' },
  { at: 60, name: '亲近', address: '小伙伴' },
  { at: 150, name: '老朋友', address: '老朋友' },
];

function dayKey(now) {
  const d = new Date(now);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function levelOfPoints(n) {
  let lv = LEVELS[0];
  for (const l of LEVELS) if (n >= l.at) lv = l;
  return lv;
}

function normalize(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    firstSeenAt: Number(d.firstSeenAt) || 0,
    lastSeenAt: Number(d.lastSeenAt) || 0,
    seenDays: Array.isArray(d.seenDays) ? d.seenDays.slice(-30) : [],
    total: Object.assign({ click: 0, drag: 0, throw: 0, chat: 0, whisper: 0, found: 0 }, d.total || {}),
    byPet: d.byPet && typeof d.byPet === 'object' ? d.byPet : {},
    moods: d.moods && typeof d.moods === 'object' ? d.moods : {},
    unlocked: Array.isArray(d.unlocked) ? d.unlocked : [],
    lastClickPet: d.lastClickPet || '',
    clickStreak: Number(d.clickStreak) || 0,
    bestCombo: Number(d.bestCombo) || 0,
    hideSeekFound: !!d.hideSeekFound,
    nightOwl: !!d.nightOwl,
    lastHideSeekDay: d.lastHideSeekDay || '',
  };
}

class PetMemory {
  /**
   * @param {object} deps
   * @param {() => object} deps.read 读 state.json 里的 petMemory 段
   * @param {(data:object)=>void} deps.write 写回（由调用方包成 patch）
   * @param {()=>number} [deps.now]
   */
  constructor(deps) {
    this.read = deps.read || (() => ({}));
    this.write = deps.write || (() => {});
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this.data = normalize(this.read());
    this.dirty = false;
    this.lastFlush = this.now();
    if (!this.data.firstSeenAt) { this.data.firstSeenAt = this.now(); this.dirty = true; }
  }

  /** 节流落盘：互动很密时不每次都写文件；退出前 flush(true) 保证不丢 */
  flush(force) {
    if (!this.dirty) return false;
    const now = this.now();
    if (!force && now - this.lastFlush < 10000) return false;
    try { this.write(this.data); } catch { /* 写盘失败不打扰用户 */ }
    this.lastFlush = now;
    this.dirty = false;
    return true;
  }

  points(petId) {
    const p = this.data.byPet[petId] || {};
    return Number(p.points) || 0;
  }

  level(petId) { return levelOfPoints(this.points(petId)); }
  address(petId) { return this.level(petId).address; }

  mood(petId) {
    const m = this.data.moods[petId];
    return Number.isFinite(m) ? Math.max(-2, Math.min(2, m)) : 0;
  }

  /** 心情的一句话，供台词拼接 */
  moodWord(petId) {
    const m = this.mood(petId);
    if (m <= -1) return '有点闷';
    if (m >= 2) return '心情很好';
    if (m >= 1) return '挺高兴';
    return '安安静静';
  }

  /**
   * 记一次互动。kind: click / drag / throw / chat / whisper / found / combo / night
   * @returns {{achievements:string[], points:number, level:string, jealous:boolean}}
   */
  record(petId, kind, extra) {
    const d = this.data;
    const now = this.now();
    const key = petId || '_';
    const p = d.byPet[key] || (d.byPet[key] = { points: 0, clicks: 0 });
    const delta = ({ click: 2, drag: 1, throw: 2, chat: 3, whisper: 1, found: 8, combo: 4, night: 2 })[kind] || 1;
    p.points = (Number(p.points) || 0) + delta;
    if (kind === 'click') p.clicks = (Number(p.clicks) || 0) + 1;
    d.total[kind] = (Number(d.total[kind]) || 0) + (kind === 'combo' || kind === 'night' ? 0 : 1);

    // 心情：被摸/聊天变好，被甩/挨骂变差
    if (kind === 'click' || kind === 'chat' || kind === 'found') d.moods[key] = Math.min(2, this.mood(key) + 1);
    if (kind === 'throw') d.moods[key] = Math.max(-2, this.mood(key) - 1);
    if (extra && Number.isFinite(extra.moodDelta)) d.moods[key] = Math.max(-2, Math.min(2, this.mood(key) + extra.moodDelta));

    // 争宠：同一只被连续点 N 次
    let jealous = false;
    if (kind === 'click') {
      d.clickStreak = d.lastClickPet === key ? (Number(d.clickStreak) || 0) + 1 : 1;
      d.lastClickPet = key;
      if (extra && Number.isFinite(extra.jealousyClicks) && d.clickStreak >= extra.jealousyClicks) {
        jealous = true;
        d.clickStreak = 0;
      }
    } else if (kind !== 'whisper') {
      d.clickStreak = 0;
      d.lastClickPet = '';
    }

    if (kind === 'combo' && extra && Number.isFinite(extra.combo)) {
      d.bestCombo = Math.max(Number(d.bestCombo) || 0, extra.combo);
    }
    if (kind === 'found') d.hideSeekFound = true;
    if (kind === 'night') d.nightOwl = true;

    const today = dayKey(now);
    if (!d.seenDays.includes(today)) { d.seenDays.push(today); if (d.seenDays.length > 30) d.seenDays.shift(); }

    const fresh = [];
    for (const a of ACHIEVEMENTS) {
      if (d.unlocked.includes(a.key)) continue;
      if (a.hit(d)) { d.unlocked.push(a.key); fresh.push(a.label); }
    }
    this.dirty = true;
    this.flush(false);
    return { achievements: fresh, points: p.points, level: this.level(key).name, jealous };
  }

  /** 距上次见面多少分钟；第一次见面返回 0 */
  sessionGap() {
    if (!this.data.lastSeenAt) return 0;
    return Math.max(0, Math.round((this.now() - this.data.lastSeenAt) / 60000));
  }

  /** 退出时记一次「离开时刻」：下次启动算的是离开→回来，而不是启动→启动 */
  markBye() {
    this.data.lastSeenAt = this.now();
    this.dirty = true;
    this.flush(true);
  }

  /** 每次会话开始调一次：确认本次已见面，避免同一段间隔被重复问候 */
  markHello() {
    this.data.lastSeenAt = this.now();
    this.dirty = true;
    this.flush(true);
  }

  canHideSeekToday() { return this.data.lastHideSeekDay !== dayKey(this.now()); }
  markHideSeekDay() { this.data.lastHideSeekDay = dayKey(this.now()); this.dirty = true; this.flush(true); }

  /** 给图鉴页的摘要 */
  summary() {
    const d = this.data;
    return {
      points: Object.values(d.byPet).reduce((s, p) => s + (Number(p.points) || 0), 0),
      total: Object.assign({}, d.total),
      byPet: Object.keys(d.byPet).map((id) => ({
        id, points: Number(d.byPet[id].points) || 0,
        level: this.level(id).name, address: this.address(id), mood: this.moodWord(id),
      })),
      seenDays: d.seenDays.length,
      unlocked: ACHIEVEMENTS.map((a) => ({ key: a.key, label: a.label, got: d.unlocked.includes(a.key) })),
      gapMinutes: this.sessionGap(),
    };
  }
}

module.exports = { PetMemory, ACHIEVEMENTS, LEVELS, levelOfPoints, dayKey };
