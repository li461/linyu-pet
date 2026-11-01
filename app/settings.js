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
 * 每只宠物是否显示（state.json 的 visibility 段）。
 *
 * 与「功能开关」是两件事，刻意分开存：功能开关是**全局行为**（说话/音效/拖拽…），
 * 而显示是**按宠物**的（可以让两只同时在、也可以只留一只）。混成一张表会让"关阳飙的音效"
 * 和"隐藏阳飙"看起来像同一类操作，实际语义完全不同。
 *
 * 编码选择：**只记录被隐藏的那几只**（`{lingyu: false}`），不写 `true`。
 * 这样新加的宠物天然可见，不用在每处补默认值；删掉宠物时残留的键也不会误伤别人。
 *
 * @param {import('electron').App} app
 * @param {string[]} [petIds] 已知宠物 id；给了就按它补默认值，不给就只回已记录的
 * @returns {Record<string, boolean>} petId → 是否显示
 */
function readVisibility(app, petIds) {
  const state = readState(app);
  const raw = state && state.visibility;
  const src = raw && typeof raw === 'object' ? raw : {};
  const ids = Array.isArray(petIds) && petIds.length ? petIds : Object.keys(src);
  const out = {};
  for (const id of ids) {
    if (!id) continue;
    out[id] = src[id] !== false;
  }
  return out;
}

/**
 * 设置某只宠物的显示/隐藏。
 * @param {import('electron').App} app
 * @param {string} petId
 * @param {boolean} visible
 * @returns {object} 合并后的 state
 */
function setVisible(app, petId, visible) {
  if (!petId) return readState(app);
  const state = readState(app);
  const vis = Object.assign({}, state.visibility && typeof state.visibility === 'object' ? state.visibility : {});
  if (visible === false) vis[petId] = false;
  else delete vis[petId]; // 恢复显示 = 删掉记录，不留 true 堆积
  return writeState(app, { visibility: vis });
}

/**
 * 每只宠物自己的运行期设置（state.json 的 `petSettings` 段）。
 *
 * 为什么要有这一层：两只宠物的需求完全可能不同——阳飙想让它到处走、会说话，
 * 凌宇只想让它安静站着。所以「大小 / 固定不动 / 六项功能开关」都能按宠物覆盖，
 * 没写的字段回落到全局默认（state.size / state.fixed / state.switches），
 * 老用户的老 state 文件因此原样有效。
 *
 * 结构：`{ [petId]: { size?, fixed?, switches?: {...} } }`
 * 只存"与全局不同"的字段，不复制整份，避免同一件事出现两个真相。
 *
 * @param {import('electron').App} app
 * @param {string} petId
 * @returns {{size: number, fixed: boolean, switches: Record<string, boolean>}}
 */
function readPetSettings(app, petId) {
  const state = readState(app);
  const all = state && state.petSettings && typeof state.petSettings === 'object' ? state.petSettings : {};
  const mine = petId && all[petId] && typeof all[petId] === 'object' ? all[petId] : {};
  const globalSwitches = state && state.switches && typeof state.switches === 'object' ? state.switches : {};
  const mySwitches = mine.switches && typeof mine.switches === 'object' ? mine.switches : {};
  const globalSize = Number(state && state.size) > 0 ? Number(state.size) : 0;
  const mySize = Number(mine.size) > 0 ? Number(mine.size) : globalSize;
  return {
    // 0 = "没设过"：渲染端按配置里的 size 走，不会把宠物吹成 0
    size: mySize,
    fixed: typeof mine.fixed === 'boolean' ? mine.fixed : state && typeof state.fixed === 'boolean' ? state.fixed : false,
    switches: Object.assign({}, globalSwitches, mySwitches),
  };
}

/**
 * 写一只宠物自己的设置（只合并传入的字段）。
 * @param {import('electron').App} app
 * @param {string} petId
 * @param {{size?: number, fixed?: boolean, switches?: Record<string, boolean>}} patch
 * @returns {object} 合并后的 state
 */
function writePetSetting(app, petId, patch) {
  if (!petId) return readState(app);
  const state = readState(app);
  const all = Object.assign({}, state.petSettings && typeof state.petSettings === 'object' ? state.petSettings : {});
  const mine = Object.assign({}, all[petId] && typeof all[petId] === 'object' ? all[petId] : {});
  if (patch && Number(patch.size) > 0) mine.size = Number(patch.size);
  if (patch && typeof patch.fixed === 'boolean') mine.fixed = patch.fixed;
  if (patch && patch.switches && typeof patch.switches === 'object') {
    mine.switches = Object.assign({}, mine.switches && typeof mine.switches === 'object' ? mine.switches : {}, patch.switches);
  }
  all[petId] = mine;
  return writeState(app, { petSettings: all });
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
  if (!merged || typeof merged !== 'object') return merged;
  const all = state && state.petSettings && typeof state.petSettings === 'object' ? state.petSettings : {};
  const primary = merged.main && Array.isArray(merged.main.pets) ? merged.main.pets[0] : null;
  // 逐段（main + cast.*）逐只覆盖：每只只受自己的 petSettings 影响，互不串味。
  // 全局的 state.size / state.fixed 仍只作用于**主宠**（第一只）——这是老行为，
  // 否则给阳飙点一下"大"，旁边的凌宇也会被一起吹大。
  for (const section of Object.values(merged)) {
    if (!section || !Array.isArray(section.pets)) continue;
    for (const pet of section.pets) {
      if (!pet || !pet.id) continue;
      const mine = all[pet.id] && typeof all[pet.id] === 'object' ? all[pet.id] : null;
      if (mine && Number(mine.size) > 0) pet.size = Number(mine.size);
      else if (pet === primary && Number(state.size) > 0) pet.size = Number(state.size);
      if (mine && typeof mine.fixed === 'boolean') pet.fixedEnabled = mine.fixed;
      else if (pet === primary && typeof state.fixed === 'boolean') pet.fixedEnabled = state.fixed;
    }
  }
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
  readVisibility,
  setVisible,
  readPetSettings,
  writePetSetting,
  applyStateOverlay,
};
