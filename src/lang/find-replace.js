/**
 * 查找替换。
 *
 * 与 find-highlight.js 分开：那边只回答"哪些区间要标色"，是渲染导向的；
 * 这边负责"替换后文本长什么样"，是文档导向的。合并会让两个职责互相牵制
 * ——改标色逻辑就得重跑替换测试。
 *
 * 复用 findAllMatches 保证查找与替换用的是**同一套命中判定**。
 * 各写一套的下场是：高亮标出 5 处，替换只改了 3 处，用户无从察觉差异。
 */

import { findAllMatches, MAX_MATCHES } from '../view/find-highlight.js';

/**
 * 计算一次替换的结果。
 *
 * 刻意不做原地修改：返回新文本 + 替换计数，由调用方决定怎么落进 model。
 * 这样既能整体 undo（一次 edit 调用），也能在预览里先给用户看。
 *
 * @param {string} text 原文本
 * @param {string} needle 查找词
 * @param {string} replacement 替换词
 * @param {{caseSensitive?:boolean, wholeWord?:boolean, limit?:number}} [opts]
 * @returns {{text:string, replaced:number, truncated:boolean}} truncated 表示命中数触到上限
 */
export function replaceAll(text, needle, replacement, opts = {}) {
  if (!needle) return { text, replaced: 0, truncated: false };

  const matches = findAllMatches(text, needle, opts);
  if (matches.length === 0) return { text, replaced: 0, truncated: false };

  // 判断是否被上限截断。
  //
  // 陷阱：opts.limit 未传时，findAllMatches 内部用 MAX_HIGHLIGHTS(2000) 兜底。
  // 早先这里写成 `if (limit != null && ...)`，于是"没传 limit"的场景
  // 完全跳过探测，一律报 truncated: false ——用户看到"已替换 2000 处"
  // 以为全部换完，实际后面还有几千处没动。这是比慢严重得多的问题：
  // 静默漏替换，用户无从察觉。
  //
  // 现在按"实际生效的上限"判断，不依赖调用方是否显式传参。
  const effectiveLimit = opts.limit ?? MAX_MATCHES;
  let truncated = false;
  if (matches.length >= effectiveLimit) {
    const probe = findAllMatches(text, needle, { ...opts, limit: effectiveLimit + 1 });
    truncated = probe.length > effectiveLimit;
  }

  // 单次扫描 + parts.join，复杂度 O(长度 + 命中数)。
  //
  // 曾经写成"从后往前逐个 substring 拼接"，看着聪明其实很糟：
  // 每次 substring 都复制一遍整串，2000 处命中 × 27 万字符就是
  // 5.4 亿次字符复制，实测 643ms（见 bench/replace-profile.mjs）。
  // 而 parts.join 是 0.63ms —— 慢 1000 倍，且慢得毫无道理。
  //
  // 从后往前确实避免了"偏移带偏"这个经典错误，但正确做法是
  // 一次收集所有片段再 join，而不是靠倒序来绕开偏移问题。
  const parts = [];
  let prev = 0;
  for (const m of matches) {
    if (m.start > prev) parts.push(text.substring(prev, m.start));
    parts.push(replacement);
    prev = m.end;
  }
  if (prev < text.length) parts.push(text.substring(prev));

  return { text: parts.join(''), replaced: matches.length, truncated };
}

/**
 * 替换单个命中（"替换"按钮，而非"全部替换"）。
 *
 * @param {string} text
 * @param {number} start 命中起点偏移
 * @param {number} end 命中终点偏移
 * @param {string} replacement
 * @returns {{text:string, replaced:number}}
 */
export function replaceOne(text, start, end, replacement) {
  if (!(start >= 0) || !(end > start) || end > text.length) {
    return { text, replaced: 0 };
  }
  return {
    text: text.substring(0, start) + replacement + text.substring(end),
    replaced: 1,
  };
}

/**
 * 找到"下一个"命中的位置。
 *
 * 语义与 VS Code 一致：从当前光标往后找；到末尾则回绕到开头。
 * 回绕是必要的——查找框停在末尾时再按回车，用户期望回到第一个命中，
 * 而不是什么都不发生。
 *
 * @param {Array<{start:number,end:number}>} matches 已算好的命中列表（升序）
 * @param {number} fromOffset 当前位置
 * @returns {{start:number,end:number, wrapped:boolean}|null}
 */
export function nextMatch(matches, fromOffset) {
  if (!matches || matches.length === 0) return null;
  for (const m of matches) {
    if (m.start >= fromOffset) return { ...m, wrapped: false };
  }
  return { ...matches[0], wrapped: true };
}

/**
 * 找到"上一个"命中的位置，同样支持回绕。
 *
 * @param {Array<{start:number,end:number}>} matches
 * @param {number} fromOffset
 * @returns {{start:number,end:number, wrapped:boolean}|null}
 */
export function prevMatch(matches, fromOffset) {
  if (!matches || matches.length === 0) return null;
  for (let i = matches.length - 1; i >= 0; i--) {
    if (matches[i].end <= fromOffset) return { ...matches[i], wrapped: false };
  }
  return { ...matches[matches.length - 1], wrapped: true };
}
