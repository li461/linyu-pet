'use strict';
/**
 * 逐项功能开关。
 *
 * 设计目标：**每一项都能单独关掉，且关掉一项不影响其他项**。
 * 所以这里只用一张扁平表，每项一个布尔值，互不派生、互不引用：
 * 关掉「音效」不会顺手关掉「点击回应」，关掉「点击回应」也不会影响拖拽。
 *
 * 存哪儿：`state.json` 的 `switches` 段（和配置文件的 `sound` / `pets[].fixedEnabled` 分开），
 * 因为这两类东西的归属不同——
 *   · 配置文件是用户手写的，管"长什么样、怎么编排"；程序只读；
 *   · 开关是"此刻要不要这个功能"，托盘里点一下就该立刻生效，所以放 state 并即时落盘。
 *
 * 语义（重要，避免误解）：
 *   · 开关只能**收紧**，不能放宽。配置里写了 `fixedEnabled: true`（永不走动）或
 *     `whisperEnabled: false` 的宠物，把「主动走动」「自动碎碎念」重新打开也不会走动/说话。
 *   · 开关是**全局**的（所有宠物共用一份），不按宠物分别设置。
 */

const { readState, writeState } = require('./settings');

/**
 * 全部开关的定义。新增一项 = 在这张表里加一行，托盘菜单、渲染端、持久化都会自动带上，
 * 不需要在别处再写一遍 if。
 */
const DEFS = [
  { key: 'whisper', label: '自动碎碎念', hint: '每隔一段时间自己冒一句（右键「说句话」不受影响）' },
  { key: 'sound', label: '音效', hint: '点击 / 说话 / 落地的合成音' },
  { key: 'click', label: '点击回应', hint: '点一下会做动作（关掉后只剩拖拽）' },
  { key: 'wander', label: '主动走动', hint: '待机时自己走动、东张西望' },
  { key: 'drag', label: '可拖拽', hint: '能拎起来拖动、甩出去' },
  { key: 'posMemory', label: '记住位置', hint: '下次启动回到上次落点（关掉即回配置角落）' },
];

const KEYS = DEFS.map((d) => d.key);

/** 默认全开：装好就能用，想关哪项关哪项 */
const DEFAULTS = Object.freeze(KEYS.reduce((acc, k) => { acc[k] = true; return acc; }, {}));

/**
 * 把任意输入整形成"只含已知键、值为布尔"的对象。
 * 未知键丢弃（防止旧版本残留字段一路传下去），缺的补默认值。
 * @param {unknown} raw
 * @returns {Record<string, boolean>}
 */
function normalize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of KEYS) out[key] = typeof src[key] === 'boolean' ? src[key] : DEFAULTS[key];
  return out;
}

/**
 * 读当前开关。
 * @param {import('electron').App} app
 * @returns {Record<string, boolean>}
 */
function readSwitches(app) {
  const state = readState(app);
  return normalize(state && state.switches);
}

/**
 * 写一个开关（其余保持不变）。
 * @param {import('electron').App} app
 * @param {string} key 必须是 DEFS 里的键，否则原样返回不改
 * @param {boolean} value
 * @returns {Record<string, boolean>} 写入后的完整开关表
 */
function setSwitch(app, key, value) {
  if (!KEYS.includes(key)) return readSwitches(app);
  const next = Object.assign({}, readSwitches(app), { [key]: value === true });
  writeState(app, { switches: next });
  return next;
}

/**
 * 批量写（例如"全部打开"）。
 * @param {import('electron').App} app
 * @param {Record<string, boolean>} patch
 * @returns {Record<string, boolean>}
 */
function setSwitches(app, patch) {
  const next = normalize(Object.assign({}, readSwitches(app), patch));
  writeState(app, { switches: next });
  return next;
}

module.exports = { DEFS, KEYS, DEFAULTS, normalize, readSwitches, setSwitch, setSwitches };
