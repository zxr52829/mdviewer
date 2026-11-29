/**
 * 文本模型：在 PieceTree 之上管理行边界、编辑操作归一化与 undo/redo 栈。
 *
 * 对应 Trae/VS Code 的 TextModel + UndoRedoService，砍掉了装饰器、折叠、
 * 多光标等用不到的部分，只保留编辑必需的三件事：
 *   1. edit() 只接受规范化后的 {offset, deleteCount, text}
 *   2. 每次变更递增 version，供视图层判断是否需要重绘
 *   3. undo 栈按时间窗合并连续打字，避免一个字符一个快照
 */

import { PieceTree } from './piece-tree.js';

const UNDO_MERGE_WINDOW_MS = 400;
const UNDO_STACK_LIMIT = 200;
/**
 * 合并窗口的硬上限：即使时间窗与连续性都满足，单次合并也不能超过这个时长。
 *
 * 只有时间窗时，连续输入 3 分钟会被合成一条"插入 3000 字"的记录，
 * 一次 Ctrl+Z 抹掉半篇。语义单元是"一段连续输入"，不是"永远连着"。
 */
const UNDO_COALESCE_MAX_MS = 3000;

export class TextModel {
  constructor(text = '', { uri = '', languageId = 'plaintext' } = {}) {
    this._buffer = new PieceTree(text);
    this._uri = uri;
    this._languageId = languageId;
    this._undoStack = [];
    this._redoStack = [];
    this._lastEditAt = 0;
    // 被 UNDO_STACK_LIMIT 挤掉的编辑步数。非零即表示历史不完整，
    // 见 undoTruncated。
    this._droppedUndoCount = 0;
    this._version = 0;
    this._onChangeHandlers = new Set();
    // 脏标记按内容判定而非 version：撤销回原文时 version 仍递增，
    // 用 version 比较会误报为已修改。
    this._savedValue = text;
  }

  get uri() {
    return this._uri;
  }
  get languageId() {
    return this._languageId;
  }
  set languageId(v) {
    this._languageId = v;
  }
  get version() {
    return this._buffer.version;
  }
  get isDirty() {
    return this.getValue() !== this._savedValue;
  }
  get length() {
    return this._buffer.length;
  }

  getValue() {
    return this._buffer.getValue();
  }

  getLineCount() {
    return this._buffer.getLineCount();
  }

  getLineContent(lineNumber) {
    return this._buffer.getLineContent(lineNumber);
  }

  /** 全部分行文本。给需要跨行扫描的功能用（如括号深度、折叠范围）。 */
  getLines() {
    return this._buffer.getLines();
  }

  offsetToPosition(offset) {
    return this._buffer.offsetToPosition(offset);
  }

  positionToOffset(line, column) {
    return this._buffer.positionToOffset(line, column);
  }

  onChange(fn) {
    this._onChangeHandlers.add(fn);
    return () => this._onChangeHandlers.delete(fn);
  }

  _emit(change) {
    this._version = this.version;
    for (const fn of this._onChangeHandlers) fn(change);
  }

  markSaved() {
    this._savedValue = this.getValue();
  }

  /**
   * 统一编辑入口。
   * @param {number} offset 起始偏移
   * @param {number} deleteCount 删除长度
   * @param {string} text 插入文本
   */
  edit(offset, deleteCount, text = '') {
    if (deleteCount === 0 && text === '') return false;
    const change = this._buffer.applyEdit(offset, deleteCount, text);
    this._pushUndo(change);
    this._emit(change);
    return true;
  }

  /** 便捷：按行列替换整行 */
  replaceLine(lineNumber, text) {
    const start = this._buffer.positionToOffset(lineNumber, 1);
    const len = this._buffer.getLineContent(lineNumber).length;
    return this.edit(start, len, text);
  }

  /** 便捷：按行列插入 */
  insertAt(line, column, text) {
    return this.edit(this._buffer.positionToOffset(line, column), 0, text);
  }

  /** 便捷：按行列删除区间 */
  deleteRange(startLine, startColumn, endLine, endColumn) {
    const a = this._buffer.positionToOffset(startLine, startColumn);
    const b = this._buffer.positionToOffset(endLine, endColumn);
    if (b <= a) return false;
    return this.edit(a, b - a, '');
  }

  /** 整文件替换（用于格式化）。作为一次原子编辑，可整体撤销。 */
  setValue(text) {
    const len = this._buffer.length;
    return this.edit(0, len, text);
  }

  _pushUndo(change) {
    const now = Date.now();
    const top = this._undoStack[this._undoStack.length - 1];
    // 连续纯插入、间隔很短、且位置严格衔接：合并进上一条，避免逐字符快照。
    // 但合并链自身有寿命上限（见 UNDO_COALESCE_MAX_MS）：
    // 一直连着打也不能无限合并，否则 Ctrl+Z 会一次抹掉整段。
    const withinCoalesceSpan = top && now - top.mergedAt < UNDO_COALESCE_MAX_MS;
    const mergeable =
      top &&
      now - this._lastEditAt < UNDO_MERGE_WINDOW_MS &&
      withinCoalesceSpan &&
      top.removed === '' &&
      change.removed === '' &&
      top.offset + top.inserted.length === change.offset;

    if (mergeable) {
      top.inserted += change.inserted;
      top.mergedAt = now;
    } else {
      this._undoStack.push({ ...change, mergedAt: now });
      if (this._undoStack.length > UNDO_STACK_LIMIT) {
        // 丢弃最早一条时如实记账。静默 shift() 的后果是：用户按到第 201 步，
        // undo() 返回 false，他以为自己到了文件开头，实际是历史被截断了。
        this._undoStack.shift();
        this._droppedUndoCount++;
      }
    }
    this._lastEditAt = now;
    this._redoStack.length = 0;
  }

  /**
   * 撤销历史是否已被截断。
   * true 表示"undo() 返回 false 不一定代表到了开头"，UI 必须据此改口。
   */
  get undoTruncated() {
    return this._droppedUndoCount > 0;
  }

  /** 被截断（再也撤不回来）的编辑步数。 */
  get droppedUndoCount() {
    return this._droppedUndoCount;
  }


  undo() {
    const entry = this._undoStack.pop();
    if (!entry) return false;
    const change = this._buffer.applyEdit(entry.offset, entry.inserted.length, entry.removed);
    this._redoStack.push({
      offset: entry.offset,
      removed: entry.removed,
      inserted: entry.inserted,
      mergedAt: entry.mergedAt,
    });
    this._emit(change);
    return true;
  }

  redo() {
    const entry = this._redoStack.pop();
    if (!entry) return false;
    const change = this._buffer.applyEdit(entry.offset, entry.removed.length, entry.inserted);
    this._undoStack.push({ ...entry, mergedAt: entry.mergedAt ?? Date.now() });
    this._emit(change);
    return true;
  }
}
