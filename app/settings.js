'use strict';
/**
 * 用户数据：配置文件的落位、托盘改动的持久化。
 *
 * 两类东西分开放，互不干扰：
 *   · yangbiao.config.jsonc —— 用户的配置（注释、动画编排、台词池）。程序**只读不改**，
 *     首次启动从包内 config/default.config.jsonc 复制一份过去，之后完全交给用户；
 *   · state.json —— 程序自己的运行期偏好（托盘调过的大小、是否固定不动、开机自启）。
 *     它是一层 overlay，覆盖在配置之上；这样用户手改配置文件时不会和程序写入打架。
 */

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_NAME = 'yangbiao.config.jsonc';
const STATE_NAME = 'state.json';

/** 托盘可选的四档尺寸（宠物宽度，逻辑像素） */
const SIZE_PRESETS = [
  { label: '小', size: 320 },
  { label: '中', size: 420 },
  { label: '大', size: 520 },
  { label: '特大', size: 620 },
];

/**
 * 某个 userData 路径下的文件。
 * @param {import('electron').App} app
 * @param {string} name
 * @returns {string}
 */
function userFile(app, name) {
  return path.join(app.getPath('userData'), name);
}

/**
 * 确保用户配置存在（不存在就从包内默认复制一份）。
 * @param {import('electron').App} app
 * @param {string} appRoot 包根
 * @returns {string} 用户配置文件路径
 */
function ensureConfig(app, appRoot) {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, CONFIG_NAME);
  if (!fs.existsSync(target)) {
    const seed = path.join(appRoot, 'config', 'default.config.jsonc');
    fs.copyFileSync(seed, target);
  }
  return target;
}

/**
 * 读 state.json（坏了就当空）。
 * @param {import('electron').App} app
 * @returns {{size?: number, fixed?: boolean, hidden?: boolean, autoStart?: boolean}}
 */
function readState(app) {
  try {
    const raw = JSON.parse(fs.readFileSync(userFile(app, STATE_NAME), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/**
 * 写 state.json（原子替换，避免断电留半个文件）。
 * @param {import('electron').App} app
 * @param {object} patch
 * @returns {object} 合并后的状态
 */
function writeState(app, patch) {
  const next = Object.assign({}, readState(app), patch);
  const target = userFile(app, STATE_NAME);
  const tmp = `${target}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, target);
  return next;
}

/**
 * 每只宠物的落点（state.json 的 positions 段）。
 *
 * 值的语义与渲染端 customPos 完全一致：`{ rx, ry }` = 宠物**中心**在桌面外接矩形里的比例。
 * 用比例而不是绝对像素，屏幕分辨率/缩放变了也不用迁移；显示器布局变了之后渲染端会把它
 * 夹回可见区（S.clampPointToRegion），所以这里不做任何校验。
 *
 * @param {import('electron').App} app
 * @returns {Record<string, {rx: number, ry: number}>}
 */
function readPositions(app) {
  const state = readState(app);
  const positions = state && state.positions;
  return positions && typeof positions === 'object' ? positions : {};
}

/**
 * 写入/清除一只宠物的落点（petId 为该宠物的 id）。
 * @param {import('electron').App} app
 * @param {string} petId
 * @param {{rx: number, ry: number} | null} pos 传 null = 删除（「回到初始位置」用）
 * @returns {object} 合并后的 state
 */
function writePosition(app, petId, pos) {
  if (!petId) return readState(app);
  const state = readState(app);
  const positions = Object.assign({}, state.positions && typeof state.positions === 'object' ? state.positions : {});
  if (pos && Number.isFinite(pos.rx) && Number.isFinite(pos.ry)) {
    positions[petId] = { rx: pos.rx, ry: pos.ry };
  } else {
    delete positions[petId];
  }
  return writeState(app, { positions });
}

/**
 * overlay：把 state.json 里的偏好叠到宿主产出的成品配置上。
 * 只动 pet 上的两个字段——尺寸与"是否固定不动"，其余一律以配置文件为准。
 * 多宠物时**只作用于第一只**：托盘的大小档位是"主宠"的旋钮，第二只按配置里的 size 走，
 * 否则给小宠物点一下"大"，它会被瞬间吹成 620px。
 * @param {object} merged 宿主产出的 `{ main: {...} }`
 * @param {object} state state.json 内容
 * @returns {object} 同一个 merged（就地改）
 */
function applyStateOverlay(merged, state) {
  const pet = merged && merged.main && Array.isArray(merged.main.pets) ? merged.main.pets[0] : null;
  if (!pet) return merged;
  if (Number(state.size) > 0) pet.size = Number(state.size);
  if (typeof state.fixed === 'boolean') pet.fixedEnabled = state.fixed;
  return merged;
}

module.exports = {
  CONFIG_NAME,
  STATE_NAME,
  SIZE_PRESETS,
  userFile,
  ensureConfig,
  readState,
  writeState,
  readPositions,
  writePosition,
  applyStateOverlay,
};
