'use strict';
/**
 * 阳飙 · 本地对话引擎（纯函数，离线、零网络、零常驻循环）
 *
 * 渲染端的聊天输入框 UI 早就写好了，只是 host 没有 /chat 路由，打字一直 404。
 * 这里不接任何大模型：关键词意图 + 角色台词池，够撑起「有来有回」的互动感，
 * 而且零延迟、零隐私风险、零额外资源。
 */

const RULES = [
  {
    re: /(转个?圈|转圈|转一转)/,
    animKeys: ['转圈圈', '点击回应-开心跃动'],
    lines: ['好嘞，转一个！', '看好了，别眨眼。'],
  },
  {
    re: /(跳一下|跳一跳|蹦|跳个)/,
    animKeys: ['点击回应-开心跃动', '蹦跳扑抓'],
    lines: ['蹦！落地稳稳的。', '这一下跳得够高吧。'],
  },
  {
    re: /(挥手|打招呼|招手|嗨|你好|哈喽)/,
    animKeys: ['挥手招呼', '点击回应-元气挥手'],
    lines: ['嗨！我看见你啦。', '挥挥手，今天也一起。'],
  },
  {
    re: /(睡一会儿|睡会|打盹|打瞌睡|困了|去睡)/,
    animKeys: ['原地小憩沉眠', '打瞌睡点头'],
    lines: ['那我先眯一小会儿……', '困了就一起歇歇。'],
  },
  {
    re: /(伸懒腰|懒腰|伸展)/,
    animKeys: ['超大伸懒腰'],
    lines: ['唔——伸个懒腰。', '骨头都松开了。'],
  },
  {
    re: /(摸摸|摸头|抱抱|揉揉|撸)/,
    animKeys: ['点击回应-开心跃动', '点击回应-害羞惊讶'],
    moodDelta: 1,
    action: 'purr',
    lines: ['嗯……再摸一下下。', '耳朵都塌下来了，别停。'],
  },
];

const PRAISE = /(可爱|喜欢你|好棒|厉害|真乖|好看|最棒|爱你)/;
const SCOLD = /(讨厌|笨|走开|烦人|别闹|丑)/;
const JOKES = [
  '为什么桌宠从不迷路？因为它一直站在原地等你。',
  '我数了数，今天屏幕亮了很久，和你一样敬业。',
  '从前有只宠物，它说「我哪儿也不去」，然后真的没动过。',
  '冷知识：被摸头的时候，尾巴会自己摇，我控制不住。',
];

function pick(arr, rnd) {
  if (!Array.isArray(arr) || !arr.length) return '';
  return arr[Math.floor(rnd() * arr.length)];
}

function findAnim(names, keys) {
  const list = Array.isArray(names) ? names : [];
  for (const k of keys) {
    const hit = list.find((n) => typeof n === 'string' && n.includes(k));
    if (hit) return hit;
  }
  return '';
}

/**
 * @param {string} text 用户输入
 * @param {object} ctx { petId, petName, animNames, address, moodWord, gapMinutes, hour, rnd }
 * @returns {{text:string, anim?:string, silentMs?:number, promiseMin?:number,
 *            moodDelta?:number, action?:string, kind:string}}
 */
function reply(text, ctx) {
  const c = ctx || {};
  const rnd = typeof c.rnd === 'function' ? c.rnd : Math.random;
  const s = String(text || '').trim().slice(0, 500);
  const name = c.petName || '我';
  const who = c.address || '你';
  const hour = Number.isFinite(c.hour) ? c.hour : new Date().getHours();

  if (!s) return { kind: 'empty', text: '嗯？刚才没听清，再说一遍？' };

  if (/(别吵|安静|闭嘴|闭麦|别说话|安静点)/.test(s)) {
    return { kind: 'silent', silentMs: 60 * 60 * 1000, text: '好，我安静一小时，有事再叫我。' };
  }
  if (/(陪我|等我|约定|十分钟|10分钟|十分钟后)/.test(s)) {
    const m = s.match(/(\d+)\s*分钟/);
    const mins = m ? Math.max(1, Math.min(120, Number(m[1]))) : 10;
    return { kind: 'promise', promiseMin: mins, text: `好，${mins} 分钟后我来找你。` };
  }
  if (/(捉迷藏|躲猫猫|藏起来|找你玩)/.test(s)) {
    return { kind: 'hide-seek', action: 'hide-seek', text: '那我藏一下，来找我！' };
  }
  if (/(图鉴|成就|解锁|收集)/.test(s)) {
    return { kind: 'album', action: 'album', text: '成就册在右键菜单里，去看看。' };
  }

  for (const r of RULES) {
    if (!r.re.test(s)) continue;
    const anim = findAnim(c.animNames, r.animKeys);
    const out = { kind: 'action', text: pick(r.lines, rnd), anim };
    if (r.moodDelta) out.moodDelta = r.moodDelta;
    if (r.action) out.action = r.action;
    return out;
  }

  if (/(讲.*笑话|说句话|来一句|唱|逗我)/.test(s)) {
    return { kind: 'joke', text: pick(JOKES, rnd) };
  }
  if (/(你叫什么|你是谁|名字|自我介绍)/.test(s)) {
    return { kind: 'name', text: `我是${name}，${c.moodWord || '安安静静'}地待在这儿的那个。` };
  }
  if (/(几点|时间|几号|日期|今天)/.test(s)) {
    const d = new Date();
    return { kind: 'time', text: `现在是 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}，${d.getMonth() + 1} 月 ${d.getDate()} 日。` };
  }
  if (/(好久不见|回来了|我回来|想我)/.test(s)) {
    const gap = Number(c.gapMinutes) || 0;
    return { kind: 'back', text: gap > 60 ? `你走了 ${Math.round(gap / 60)} 小时呢，我可记着。` : '回来啦，位置我还替你留着。' };
  }
  if (PRAISE.test(s)) {
    return { kind: 'praise', moodDelta: 1, text: pick(['嘿嘿，被你这么一说我尾巴都翘起来了。', `${who}也很好呀。`, '这句我记下来了。'], rnd) };
  }
  if (SCOLD.test(s)) {
    return { kind: 'scold', moodDelta: -1, text: pick(['唔……我缩一下。', '好吧，我不吵了。', '那我安静待着，但还在这儿。'], rnd) };
  }
  if (/(熬夜|晚睡|睡觉|休息|累)/.test(s)) {
    return { kind: 'care', text: hour >= 22 ? '都这么晚了，你也该歇了。' : '累了就歇会儿，我不走。' };
  }
  return {
    kind: 'fallback',
    text: pick(['嗯，我在听。', '这句我没太懂，但你说的时候我一直看着呢。', '再说点什么？我不急。', '好，我记下了。'], rnd),
  };
}

module.exports = { reply, RULES, JOKES, findAnim, pick };
