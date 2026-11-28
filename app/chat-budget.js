'use strict';
/**
 * AI 聊天的成本闸门（纯函数，无 IO、无网络）
 *
 * 目的：把「聊多了会不会烧穿」变成可计算的硬上限，而不是靠自觉。
 *   · 每日条数上限（默认 200）
 *   · 每日预算上限（默认 ¥1，按官方 token 单价估算，高峰自动翻倍）
 *   · 最短调用间隔（默认 1.2 秒，防连点/脚本）
 *   · 跨天自动清零（本地时区）
 *
 * 价格按 DeepSeek 官方 2026-11 人民币价（每百万 token）：
 *   deepseek-flash   空闲 输入 ¥1 / 缓存命中 ¥0.02 / 输出 ¥4；高峰 ×2
 *   deepseek-v4-pro  空闲 输入 ¥4.5 / 缓存命中 ¥0.15 / 输出 ¥13.5；高峰 ×2
 * 高峰 = 北京时间周一至周五 09:00–12:00、14:00–18:00；周末与法定假日全天空闲。
 */

const PRICES_CNY = {
  'deepseek-flash': { input: 1, cachedInput: 0.02, output: 4 },
  // 旧名仍按 Flash 计费（官方兼容入口）
  'deepseek-v4-flash': { input: 1, cachedInput: 0.02, output: 4 },
  'deepseek-v4-pro': { input: 4.5, cachedInput: 0.15, output: 13.5 },
};

const DEFAULTS = {
  dailyMessageLimit: 200,
  dailyBudgetCny: 1,
  minIntervalMs: 1200,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地自然日（用户看到「今天」的那一天） */
function dayKey(now) {
  const d = new Date(Number(now) || Date.now());
  return [d.getFullYear(), pad2(d.getMonth() + 1), pad2(d.getDate())].join('-');
}

/** 换算到北京时间，判断是否高峰（不处理法定节假日调休，按周末算空闲） */
function isPeak(now) {
  const t = new Date((Number(now) || Date.now()) + 8 * 3600 * 1000);
  const day = t.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = t.getUTCHours();
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

function priceFor(model) {
  return PRICES_CNY[String(model || '').toLowerCase()] || PRICES_CNY['deepseek-flash'];
}

/**
 * 按官方 usage 估算人民币成本。
 * @param {{prompt_tokens?:number, completion_tokens?:number, prompt_cache_hit_tokens?:number}} usage
 * @param {string} model
 * @param {number} [now]
 * @returns {{costCny:number, peak:boolean, cachedTokens:number, missTokens:number, outputTokens:number}}
 */
function estimateCostCny(usage, model, now) {
  const u = usage || {};
  const p = priceFor(model);
  const prompt = Math.max(0, Number(u.prompt_tokens) || 0);
  const cached = Math.min(prompt, Math.max(0, Number(u.prompt_cache_hit_tokens) || 0));
  const miss = Math.max(0, prompt - cached);
  const output = Math.max(0, Number(u.completion_tokens) || 0);
  const peak = isPeak(now);
  const raw = (miss * p.input + cached * p.cachedInput + output * p.output) / 1e6;
  return {
    costCny: Math.round(raw * (peak ? 2 : 1) * 1e6) / 1e6,
    peak,
    cachedTokens: cached,
    missTokens: miss,
    outputTokens: output,
  };
}

/** 没有 usage 时的兜底估算：中文约 1.5 字/token */
function approxTokens(text) {
  const s = typeof text === 'string' ? text : String((text && text.content) || '');
  return Math.max(0, Math.ceil(s.length / 1.5));
}

/** 把状态里的 usage 归一化；跨天直接清零 */
function normalizeUsage(raw, now) {
  const day = dayKey(now);
  const u = raw && typeof raw === 'object' ? raw : {};
  if (u.day !== day) {
    return { day, messages: 0, promptTokens: 0, completionTokens: 0, costCny: 0, lastAt: 0 };
  }
  return {
    day,
    messages: Math.max(0, Math.floor(Number(u.messages) || 0)),
    promptTokens: Math.max(0, Math.floor(Number(u.promptTokens) || 0)),
    completionTokens: Math.max(0, Math.floor(Number(u.completionTokens) || 0)),
    costCny: Math.max(0, Number(u.costCny) || 0),
    lastAt: Math.max(0, Number(u.lastAt) || 0),
  };
}

function limitsOf(cfg) {
  const c = cfg || {};
  return {
    dailyMessageLimit: Math.max(1, Math.floor(Number(c.dailyMessageLimit) || DEFAULTS.dailyMessageLimit)),
    dailyBudgetCny: Math.max(0.01, Number(c.dailyBudgetCny) || DEFAULTS.dailyBudgetCny),
    minIntervalMs: Math.max(0, Number(c.minIntervalMs) || 0),
  };
}

/**
 * 发请求前调用。
 * @returns {{ok:boolean, reason?:string, usage:object, limit:number, budgetCny:number, waitMs?:number}}
 */
function canChat(rawUsage, cfg, now) {
  const t = Number(now) || Date.now();
  const usage = normalizeUsage(rawUsage, t);
  const lim = limitsOf(cfg);
  const base = { usage, limit: lim.dailyMessageLimit, budgetCny: lim.dailyBudgetCny };
  if (usage.messages >= lim.dailyMessageLimit) return Object.assign({ ok: false, reason: 'daily-limit' }, base);
  if (usage.costCny >= lim.dailyBudgetCny) return Object.assign({ ok: false, reason: 'daily-budget' }, base);
  if (lim.minIntervalMs > 0 && usage.lastAt > 0 && t - usage.lastAt < lim.minIntervalMs) {
    return Object.assign({ ok: false, reason: 'too-fast', waitMs: lim.minIntervalMs - (t - usage.lastAt) }, base);
  }
  return Object.assign({ ok: true }, base);
}

/** 记一次成功调用（失败/被拦截不计数） */
function addUsage(rawUsage, delta, now) {
  const t = Number(now) || Date.now();
  const u = normalizeUsage(rawUsage, t);
  const d = delta || {};
  return {
    day: u.day,
    messages: u.messages + Math.max(0, Math.floor(Number(d.messages) || 0)),
    promptTokens: u.promptTokens + Math.max(0, Math.floor(Number(d.promptTokens) || 0)),
    completionTokens: u.completionTokens + Math.max(0, Math.floor(Number(d.completionTokens) || 0)),
    costCny: Math.round((u.costCny + Math.max(0, Number(d.costCny) || 0)) * 1e6) / 1e6,
    lastAt: t,
  };
}

/** 本地时区的下一个零点（额度重置时刻） */
function nextResetAt(now) {
  const d = new Date(Number(now) || Date.now());
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

/** 给 UI 的摘要 */
function summary(rawUsage, cfg, now) {
  const t = Number(now) || Date.now();
  const usage = normalizeUsage(rawUsage, t);
  const lim = limitsOf(cfg);
  return {
    day: usage.day,
    messages: usage.messages,
    limit: lim.dailyMessageLimit,
    costCny: Math.round(usage.costCny * 10000) / 10000,
    budgetCny: lim.dailyBudgetCny,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
  };
}

/**
 * 聊天入口是否还该出现。
 * 只由「每日条数 / 每日预算」决定；minInterval 只影响单次调用，不该把入口藏掉。
 */
function availability(rawUsage, cfg, now) {
  const t = Number(now) || Date.now();
  const usage = normalizeUsage(rawUsage, t);
  const lim = limitsOf(cfg);
  let reason = '';
  if (usage.messages >= lim.dailyMessageLimit) reason = 'daily-limit';
  else if (usage.costCny >= lim.dailyBudgetCny) reason = 'daily-budget';
  return {
    available: reason === '',
    reason,
    resetAt: nextResetAt(t),
    usage,
    limit: lim.dailyMessageLimit,
    budgetCny: lim.dailyBudgetCny,
  };
}

module.exports = {
  PRICES_CNY,
  DEFAULTS,
  dayKey,
  isPeak,
  priceFor,
  estimateCostCny,
  approxTokens,
  normalizeUsage,
  canChat,
  addUsage,
  summary,
  availability,
  nextResetAt,
};
