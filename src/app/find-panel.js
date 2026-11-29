/**
 * 查找替换面板。
 *
 * 与 find-highlight.js 的分工：
 *   - find-highlight  被动高亮（选中文字后全文标黄），无面板
 *   - find-replace    命中计算 / 下一个 / 替换文本（纯函数）
 *   - 本文件          面板状态、DOM、把结果写回 model
 *
 * 设计要点：
 *   1. 所有替换都走 model.edit()，因此都能 Ctrl+Z 撤销。
 *      绕过 model 直接改文本会让"替换全部"变成一次无法回退的破坏。
 *   2. 命中列表在每次输入、每次文档变更后重算。缓存命中列表的做法在
 *      替换之后必然失效（偏移全变了），而重算是纯函数、代价可接受。
 *   3. 面板关闭时清掉查找高亮，否则黄色标记会一直留在编辑器里。
 */

import { findAllMatches } from '../view/find-highlight.js';
import { replaceAll, replaceOne, nextMatch, prevMatch } from '../lang/find-replace.js';

export class FindPanel {
  /**
   * @param {object} dom DOM 引用表
   * @param {object} deps 依赖注入：避免 FindPanel 直接操作 App 内部状态
   * @param {()=>object|null} deps.getModel
   * @param {()=>object|null} deps.getView
   * @param {(msg:string)=>void} deps.notify
   * @param {()=>void} [deps.onAfterEdit]
   */
  constructor(dom, deps) {
    this.dom = dom;
    this.deps = deps;
    this.caseSensitive = false;
    this.wholeWord = false;
    this.matches = [];
    this.currentIndex = -1;
    this._open = false;

    this._wire();
  }

  get isOpen() {
    return this._open;
  }

  _wire() {
    const d = this.dom;

    d.findClose?.addEventListener('click', () => this.close());
    d.findNext?.addEventListener('click', () => this.move(1));
    d.findPrev?.addEventListener('click', () => this.move(-1));

    d.findCase?.addEventListener('click', () => {
      this.caseSensitive = !this.caseSensitive;
      d.findCase.setAttribute('aria-pressed', String(this.caseSensitive));
      this.refresh();
    });

    d.findWord?.addEventListener('click', () => {
      this.wholeWord = !this.wholeWord;
      d.findWord.setAttribute('aria-pressed', String(this.wholeWord));
      this.refresh();
    });

    d.findInput?.addEventListener('input', () => this.refresh());
    d.findInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.move(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    d.replaceInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        // Ctrl+Alt+Enter = 全部替换，与 VS Code 一致
        if (e.ctrlKey && e.altKey) this.doReplaceAll();
        else this.doReplaceOne();
      }
    });

    d.replaceOne?.addEventListener('click', () => this.doReplaceOne());
    d.replaceAll?.addEventListener('click', () => this.doReplaceAll());
  }

  /** 打开面板并把焦点放进输入框 */
  open() {
    if (!this.dom.findBar) return;
    this.dom.findBar.hidden = false;
    this._open = true;

    // 打开时用当前选区预填：用户选中一个词再按 Ctrl+F 是最常见的路径，
    // 让他在输入框里重打一遍是纯粹的多余动作。
    const view = this.deps.getView();
    const sel = view?.selection;
    if (sel) {
      const model = this.deps.getModel();
      if (model && sel.start.line === sel.end.line) {
        const a = model.positionToOffset(sel.start.line, sel.start.column);
        const b = model.positionToOffset(sel.end.line, sel.end.column);
        const picked = model.getValue().substring(a, b);
        if (picked && !picked.includes('\n')) this.dom.findInput.value = picked;
      }
    }

    this.dom.findInput.focus();
    this.dom.findInput.select();
    this.refresh();
  }

  close() {
    if (!this.dom.findBar) return;
    this.dom.findBar.hidden = true;
    this._open = false;
    this.matches = [];
    this.currentIndex = -1;
    // 关掉面板必须清高亮。只隐藏 DOM 的话，黄色命中标记会留在编辑器里，
    // 看起来像是一堆莫名其妙的选区。
    this.deps.getView()?.clearFindHighlight?.();
    this.deps.getView()?.input?.focus?.({ preventScroll: true });
  }

  /** 重算命中并刷新计数显示。输入、切换选项、文档变更后都要调。 */
  refresh() {
    const model = this.deps.getModel();
    const needle = this.dom.findInput?.value || '';
    if (!model || !needle) {
      this.matches = [];
      this.currentIndex = -1;
      this._renderCount(0, -1);
      this.deps.getView()?.clearFindHighlight?.();
      return;
    }

    const text = model.getValue();
    this.matches = findAllMatches(text, needle, {
      caseSensitive: this.caseSensitive,
      wholeWord: this.wholeWord,
    });

    // 光标落在某个命中里就把索引指过去；否则保持"未定位"，
    // 让第一次回车从当前光标往后走，而不是硬跳回第一个。
    const cursorOffset = this._cursorOffset();
    this.currentIndex = this.matches.findIndex(
      (m) => cursorOffset >= m.start && cursorOffset <= m.end
    );
    this._renderCount(this.matches.length, this.currentIndex);
    this._highlight();
  }

  _cursorOffset() {
    const model = this.deps.getModel();
    const view = this.deps.getView();
    if (!model || !view?.cursor) return 0;
    return model.positionToOffset(view.cursor.line, view.cursor.column);
  }

  _renderCount(total, index) {
    const el = this.dom.findCount;
    if (!el) return;
    if (total === 0) {
      el.textContent = '0/0';
      return;
    }
    el.textContent = `${index >= 0 ? index + 1 : '-'}/${total}`;
  }

  _highlight() {
    const view = this.deps.getView();
    if (!view) return;
    // 只标当前全部命中，不额外加深：视图层的选区高亮会盖在当前位置上，
    // 再叠一层"当前命中"反而分不清哪个是哪个。
    //
    // 传区间而非查找词：面板已经算过命中，再让视图按词扫一遍会白做一次全文扫描，
    // 且两套选项（大小写/整词）不一致时会得出不同结果——计数说 5 处、高亮标 3 处。
    view.setFindHighlightRanges?.(this.matches);
  }

  /** 跳到下一个 / 上一个命中 */
  move(direction) {
    if (this.matches.length === 0) {
      this.deps.notify('没有命中');
      return;
    }
    // 向前时从"当前命中末尾"出发，否则会原地不动（光标已在命中起点）。
    let from = this._cursorOffset();
    if (direction > 0 && this.currentIndex >= 0) {
      from = this.matches[this.currentIndex].end;
    }

    const hit = direction > 0
      ? nextMatch(this.matches, from)
      : prevMatch(this.matches, from);

    if (!hit) return;
    const idx = this.matches.findIndex((m) => m.start === hit.start && m.end === hit.end);
    if (idx >= 0) this.currentIndex = idx;
    this._renderCount(this.matches.length, this.currentIndex);
    this._reveal(hit);
  }

  _reveal(hit) {
    const model = this.deps.getModel();
    const view = this.deps.getView();
    if (!model || !view) return;
    const a = model.offsetToPosition(hit.start);
    const b = model.offsetToPosition(hit.end);
    view.setCursor(a.line, a.column);
    view.setCursor(b.line, b.column, { keepAnchor: true });
  }

  doReplaceOne() {
    const model = this.deps.getModel();
    const view = this.deps.getView();
    if (!model || !view) return;

    const needle = this.dom.findInput?.value || '';
    if (!needle) return;

    // 没有当前命中时先定位一个，否则"替换"按钮在刚打开面板时无从下手
    if (this.currentIndex < 0 || !this.matches[this.currentIndex]) {
      this.move(1);
      return;
    }

    const hit = this.matches[this.currentIndex];
    const replacement = this.dom.replaceInput?.value ?? '';
    const result = replaceOne(model.getValue(), hit.start, hit.end, replacement);
    if (result.replaced === 0) return;

    model.edit(hit.start, hit.end - hit.start, replacement);
    this.deps.onAfterEdit?.();

    // 替换后偏移全变，重算命中并停在原位置之后的下一个
    this.refresh();
    this.move(1);
    this.deps.notify('已替换 1 处');
  }

  doReplaceAll() {
    const model = this.deps.getModel();
    if (!model) return;

    const needle = this.dom.findInput?.value || '';
    const replacement = this.dom.replaceInput?.value ?? '';
    // 空查找词必须明确告知，不能静默 return。
    // 用户点了"全部替换"却什么都没发生时，他会怀疑按钮坏了，而不是想到
    // 自己没填查找词。静默不做等于骗人。
    if (!needle) {
      this.deps.notify('查找框为空，没有可替换的内容');
      return;
    }

    const before = model.getValue();
    const result = replaceAll(before, needle, replacement, {
      caseSensitive: this.caseSensitive,
      wholeWord: this.wholeWord,
    });

    if (result.replaced === 0) {
      this.deps.notify('没有可替换的命中');
      return;
    }

    // 整体作为一次编辑写入：这样一次 Ctrl+Z 能全部退回，
    // 而不是让用户按几百次撤销。
    model.setValue(result.text);
    this.deps.onAfterEdit?.();
    this.refresh();

    const suffix = result.truncated ? '（命中数触到上限，仅替换了前若干处）' : '';
    this.deps.notify(`已替换 ${result.replaced} 处${suffix}`);
  }

  /** 文档内容变化后由 App 调用，保证命中列表不指向过期偏移 */
  onDocumentChanged() {
    if (this._open) this.refresh();
  }
}
