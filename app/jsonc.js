'use strict';
/**
 * JSONC 解析 —— 配置允许 // 与 /* *\/ 注释（阳飙的配置文件是给人手改的）。
 *
 * 只做「去注释 + 去尾逗号」这一件事，然后交给 JSON.parse。为什么不直接上第三方库：
 * 这点体量的需求不值得多一个依赖，而且注释剥离必须**认字符串**——配置里有大量
 * `"http://..."` 这样的值，粗暴正则会把 `//` 当成注释起点，把后面的内容整段吃掉。
 * 状态机是唯一能同时兼容这两件事的写法。
 */

/**
 * 去掉 // 与 /* *\/ 注释、以及对象/数组末尾多余逗号。
 * 字符串内的 // /* 一律原样保留。
 * @param {string} text
 * @returns {string}
 */
function stripJsonc(text) {
  const src = String(text ?? '');
  let out = '';
  let quote = ''; // 当前所处的字符串引号（''/'"'/'`'）
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1; // 跳过结尾的 '/'
      out += ' ';
      continue;
    }

    out += ch;
  }

  // 尾逗号：`{"a":1,}` 与 `[1,2,]` 都要能过
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * 解析 JSONC 文本。
 * @param {string} text
 * @returns {unknown}
 */
function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}

module.exports = { stripJsonc, parseJsonc };
