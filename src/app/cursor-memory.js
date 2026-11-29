/**
 * 光标位置记忆。
 *
 * 按"相对工作根的路径"记每个文件最后的光标位置。刻意不做成设置项的一部分：
 * 设置是用户主动调的，这份是系统自动积累的状态，混在一起会让导出/重置设置时
 * 连带清掉光标历史。
 *
 * 三条约束：
 *   1. localStorage 可能不可用（隐私模式）或写满。任何异常都必须吞掉——
 *      记不住光标是小事，为此让编辑流程抛错是大事。
 *   2. 条目有上限。用户开过的文件会无限累积，不设限迟早撑爆配额，
 *      而配额爆掉影响的是同域下所有存储，包括设置本身。
 *   3. 存的是 {line, column} 而非 offset：文件被外部改动后 offset 指向
 *      完全不同的内容，行号列号至少"附近"，再由视图侧夹紧到合法范围。
 */

const STORAGE_KEY = 'mdviewer.cursor-memory.v1';

/** 最多记住多少个文件。超出按最后访问时间淘汰最旧的。 */
const MAX_ENTRIES = 200;

function readAll() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeAll(all) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // 配额满或被策略禁用：静默放弃。下一次保存会再试。
  }
}

/**
 * 读取某文件上次的光标位置。
 * @param {string} path 相对工作根的路径
 * @returns {{line:number, column:number}|null}
 */
export function readCursorMemory(path) {
  if (!path) return null;
  const all = readAll();
  const hit = all[path];
  if (!hit || typeof hit.line !== 'number' || typeof hit.column !== 'number') return null;
  if (!Number.isFinite(hit.line) || !Number.isFinite(hit.column)) return null;
  return { line: Math.max(1, Math.floor(hit.line)), column: Math.max(1, Math.floor(hit.column)) };
}

/**
 * 记录某文件的光标位置，并刷新它的最后访问时间。
 * @param {string} path
 * @param {{line:number, column:number}} pos
 */
export function saveCursorMemory(path, pos) {
  if (!path || !pos) return;
  if (!Number.isFinite(pos.line) || !Number.isFinite(pos.column)) return;

  const all = readAll();
  all[path] = {
    line: Math.max(1, Math.floor(pos.line)),
    column: Math.max(1, Math.floor(pos.column)),
    at: Date.now(),
  };

  const keys = Object.keys(all);
  if (keys.length > MAX_ENTRIES) {
    // 按 at 升序淘汰。没有 at 的（旧数据）视为最旧，优先清掉。
    keys
      .sort((a, b) => (all[a].at || 0) - (all[b].at || 0))
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((k) => delete all[k]);
  }
  writeAll(all);
}

/** 清空全部光标记忆（设置面板"恢复默认"用）。 */
export function clearCursorMemory() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* 忽略 */
  }
}

export const CURSOR_MEMORY_LIMITS = { MAX_ENTRIES, STORAGE_KEY };
