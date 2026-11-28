'use strict';
/**
 * 凌宇的桌宠 · DeepSeek 对话客户端
 *
 * 只做一件事：把用户的一句话 + 角色设定发给 DeepSeek，拿回一句像它会说的话。
 * 不联网时（没填 key / 请求失败）由调用方回退到本地关键词引擎，这里只负责报清错误类型。
 *
 * 隐私：key 只存在本机 state.json，不上报、不打日志；请求只发往配置里的 endpoint。
 */

const { systemPrompt, clampToCard, getCard } = require('./character-cards');
const { estimateCostCny, approxTokens } = require('./chat-budget');

const DEFAULT_CFG = {
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com/chat/completions',
  // DeepSeek 2026-09 起的主力模型；旧的 deepseek-chat / deepseek-reasoner 已下线，
  // 再写旧名会直接 400。想换更强的用 deepseek-v4-pro（更慢、更贵）。
  model: 'deepseek-flash',
  temperature: 1.1,
  // 输出按 ¥4/百万 token 计费，角色卡上限 18~30 字，80 token 已经足够，留一点余量。
  maxTokens: 80,
  timeoutMs: 20000,
  /**
   * DeepSeek V4.1 Flash 默认开启思维链（effort=high）。桌宠只需要一句口语，
   * 开着会先烧几百个推理 token（按输出价计费）再开口，又慢又贵，所以默认关。
   * 想做复杂对话再改 true。
   */
  thinking: false,
  /** 记住最近几轮（一问一答算一轮）。3 轮足够接话，再多只是重复付费 */
  historyTurns: 3,
  /** 超过这个时长就忘掉上一段对话，避免隔天还带着旧上下文烧 token */
  historyTtlMinutes: 30,
  /** 单条输入上限，防止把整篇文章粘进来（200 字对桌宠足够） */
  maxInputChars: 200,
  /** 只在用户主动聊天时调用 AI；其他入口（碎碎念/点击/待机）一律本地 */
  onlyOnChat: true,
  /** 成本闸门（详见 app/chat-budget.js） */
  dailyMessageLimit: 200,
  dailyBudgetCny: 1,
  minIntervalMs: 1200,
};

const LLM_ERRORS = {
  'no-key': '还没填 API Key',
  'bad-key': 'Key 格式不对，应该是 sk- 开头的一长串',
  'invalid-key': 'API Key 无效或已失效，去 DeepSeek 控制台重新建一个',
  'insufficient-balance': 'DeepSeek 账户余额不足',
  'rate-limit': '请求太频繁，等几秒再试',
  timeout: 'AI 响应超时',
  network: '连不上 DeepSeek，检查网络',
  'server-error': 'DeepSeek 服务暂时不可用',
  empty: 'AI 没返回内容',
  'no-fetch': '当前环境不支持网络请求',
  'not-chat': 'AI 只在主动聊天时调用',
  'daily-limit': '今天聊得够多啦，先用本地话陪你，明天再接着聊',
  'daily-budget': '今天的 AI 额度用完了，先用本地话陪你',
  'too-fast': '慢一点，刚说完一句',
  busy: '上一句还在想，等我一下',
};

function describeError(code) {
  return LLM_ERRORS[code] || 'AI 暂时不可用';
}

/** 千问万答都往一句话上收：去代码块、去引号、去 Markdown、压成一行、限长 */
function cleanReply(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/^["'「『]+/, '').replace(/["'」』]+$/, '');
  s = s.replace(/\*\*/g, '');
  s = s.replace(/^#{1,6}\s*/gm, '');
  s = s.replace(/\s*\r?\n+\s*/g, ' ');
  s = s.replace(/\s{2,}/g, ' ');
  s = s.trim();
  if (s.length > 80) {
    s = s.slice(0, 80).replace(/[，、；：,;:]$/, '') + '…';
  }
  return s;
}

function httpError(status) {
  if (status === 401 || status === 403) return 'invalid-key';
  if (status === 402) return 'insufficient-balance';
  if (status === 429) return 'rate-limit';
  if (status >= 500) return 'server-error';
  return 'http-' + status;
}

class LlmChat {
  /**
   * @param {object} deps
   * @param {() => string} deps.getApiKey 每次请求现取，用户在弹窗里改完立即生效
   * @param {object} [deps.cfg] 顶层 chat 配置
   * @param {Function} [deps.fetch] 便于测试注入
   * @param {number} [deps.maxHistory] 覆盖 historyTurns*2
   */
  constructor(deps) {
    const d = deps || {};
    this.cfg = Object.assign({}, DEFAULT_CFG, d.cfg || {});
    this.getApiKey = typeof d.getApiKey === 'function' ? d.getApiKey : () => '';
    this.fetchImpl = d.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.maxHistory = Number(d.maxHistory) > 0 ? Number(d.maxHistory) : null;
    /** 便于测试注入时钟；生产用系统时间 */
    this.now = typeof d.now === 'function' ? d.now : () => Date.now();
    /** petId -> [{role, content}] */
    this.history = new Map();
    /** petId -> 最后一次成功对话的时间（用于 historyTtl 失效） */
    this.lastTurnAt = new Map();
    this.lastError = '';
  }

  configured() {
    return String(this.getApiKey() || '').trim().length > 0;
  }

  /** 角色/用户在弹窗里换了 key 或换了角色时清掉上下文，别把上一个人的记忆带过去 */
  reset(petId) {
    if (petId) {
      this.history.delete(petId);
      this.lastTurnAt.delete(petId);
    } else {
      this.history.clear();
      this.lastTurnAt.clear();
    }
  }

  /** 输入统一截断，避免一篇文章把输入 token 顶上去 */
  trimInput(text) {
    const max = Math.max(20, Number(this.cfg.maxInputChars) || 200);
    return String(text || '').slice(0, max);
  }

  buildMessages(petId, text, ctx) {
    const c = ctx || {};
    const card = getCard(petId);
    const hist = this.history.get(petId) || [];
    return [
      { role: 'system', content: systemPrompt(petId, Object.assign({ name: card.name }, c)) },
    ].concat(hist, [
      { role: 'user', content: this.trimInput(text) },
    ]);
  }

  pushHistory(petId, userText, replyText) {
    const arr = this.history.get(petId) || [];
    arr.push({ role: 'user', content: this.trimInput(userText) });
    arr.push({ role: 'assistant', content: replyText });
    const limit = this.maxHistory || Math.max(2, Number(this.cfg.historyTurns) * 2);
    while (arr.length > limit) arr.shift();
    this.history.set(petId, arr);
    this.lastTurnAt.set(petId, this.now());
  }

  /**
   * @param {string} petId
   * @param {string} text
   * @param {object} [ctx] { name, level, address, mood, moodWord, gapMinutes, hour, chats }
   * @param {{source?:string}} [opts] 必须显式传 {source:'chat'}；其他来源一律拒绝
   * @returns {Promise<{ok:boolean, text?:string, error?:string, detail?:string,
   *                    usage?:object, costCny?:number, peak?:boolean}>}
   */
  async reply(petId, text, ctx, opts) {
    // 硬约束：AI 只能由「用户主动聊天」触发。碎碎念/点击/待机没有这个 source，直接拒绝。
    if (this.cfg.onlyOnChat !== false && (!opts || opts.source !== 'chat')) {
      this.lastError = 'not-chat';
      return { ok: false, error: 'not-chat' };
    }
    const key = String(this.getApiKey() || '').trim();
    if (!key) {
      this.lastError = 'no-key';
      return { ok: false, error: 'no-key' };
    }
    if (!this.fetchImpl) {
      this.lastError = 'no-fetch';
      return { ok: false, error: 'no-fetch' };
    }

    // 隔太久就忘掉上一段，别把昨天的上下文继续当输入计费
    const ttlMs = Math.max(0, Number(this.cfg.historyTtlMinutes) || 0) * 60000;
    const lastAt = this.lastTurnAt.get(petId) || 0;
    if (ttlMs > 0 && lastAt > 0 && this.now() - lastAt > ttlMs) {
      this.history.delete(petId);
      this.lastTurnAt.delete(petId);
    }

    const messages = this.buildMessages(petId, text, ctx);
    const timeout = Math.max(3000, Math.min(60000, Number(this.cfg.timeoutMs) || 20000));
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      try {
        ctrl.abort();
      } catch {
        /* 已结束 */
      }
    }, timeout);

    try {
      const res = await this.fetchImpl(this.cfg.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + key,
        },
        body: JSON.stringify(Object.assign({
          model: this.cfg.model,
          messages,
          temperature: Number(this.cfg.temperature) || 1,
          max_tokens: Number(this.cfg.maxTokens) || 80,
          stream: false,
        }, { thinking: { type: this.cfg.thinking === true ? 'enabled' : 'disabled' } })),
        signal: ctrl.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        const err = httpError(res.status);
        this.lastError = err;
        return { ok: false, error: err, detail: rawText.slice(0, 300) };
      }

      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        this.lastError = 'empty';
        return { ok: false, error: 'empty' };
      }
      const picked = data && data.choices && data.choices[0] && data.choices[0].message;
      // 先按通用规则清洗，再按这张卡的字数上限收口（云逸 18 字、阳飙 28 字）
      const cleaned = clampToCard(petId, cleanReply(picked ? picked.content : ''));
      if (!cleaned) {
        this.lastError = 'empty';
        return { ok: false, error: 'empty' };
      }

      // 官方 usage 优先；没有就按字符数粗估，保证预算闸门不会因为缺字段而失效
      const usage = (data && data.usage) || {
        prompt_tokens: messages.reduce((n, m) => n + approxTokens(m.content), 0),
        completion_tokens: approxTokens(cleaned),
      };
      const cost = estimateCostCny(usage, this.cfg.model, this.now());

      this.pushHistory(petId, text, cleaned);
      this.lastError = '';
      return {
        ok: true,
        text: cleaned,
        model: (data && data.model) || this.cfg.model,
        usage,
        costCny: cost.costCny,
        peak: cost.peak,
      };
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
      const err = aborted ? 'timeout' : 'network';
      this.lastError = err;
      return { ok: false, error: err, detail: String((e && e.message) || e).slice(0, 200) };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { LlmChat, DEFAULT_CFG, LLM_ERRORS, describeError, cleanReply, httpError };
