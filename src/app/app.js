/**
 * 应用装配层。
 *
 * 对照 Trae 的 workbench：把 editor / preview / statusbar 三块拼起来，
 * 用事件总线连接。这里简化成一个 App 类，职责是：
 *   1. 按 languageId 决定右侧面板放预览还是校验
 *   2. 把编辑器的光标行同步给预览（双向滚动）
 *   3. 文件打开 / 保存 / 格式化
 */

import { TextModel } from '../core/text-model.js';
import { EditorView, METRICS } from '../view/editor-view.js';
import { renderMarkdown } from '../preview/markdown-renderer.js';
import { morphHtml } from '../preview/morph.js';
import * as jsonService from '../lang/json-service.js';
import { languageFromPath, basename, PREVIEWABLE, VALIDATABLE, LANGUAGE_LABELS } from '../lang/registry.js';
import { readFile, saveFile, listDir, pickFile, pickDirectory, setRoot, createFile, detectBackend, backendMode, backendRoot, runCode, runInfo } from './api.js';
import { buildIndex, queryIndex, isIgnoredPath } from '../lang/workspace-index.js';
import { loadSettings, saveSettings, applySettings, defaultSettings, FONT_STACKS } from './settings.js';
import { SettingsPanel } from './settings-panel.js';
import { AiRewritePanel } from './ai-panel.js';
import { FindPanel } from './find-panel.js';
import { readCursorMemory, saveCursorMemory, clearCursorMemory } from './cursor-memory.js';
import { makeResizer } from './resizer.js';
import { ConsolePanel } from './console-panel.js';
import { processorsFor, defaultProcessor } from './console-processors.js';

const PREVIEW_DEBOUNCE_MS = 120;

export class App {
  constructor(dom) {
    this.dom = dom;
    this.model = null;
    this.view = null;
    this.filePath = '';
    this.previewTimer = 0;
    this._previewLineMap = [];
    this._lastDiagTimer = 0;
    this._autoSaveTimer = 0;
    // 执行状态：同一时刻只允许一个脚本在跑（避免并发抢工作目录）
    this._running = false;
    this._runInfoCache = null;

    // 设置：先加载并应用外观（此时还没有视图，只写 CSS 变量）
    this.settings = loadSettings();
    applySettings(this.settings, { root: document.documentElement });

    // 控制台必须先于工具栏初始化：工具栏里的每条状态消息都要同时进日志，
    // 顺序反过来会在初始化阶段丢消息。
    this._initConsole();

    this._wireToolbar();
    this._initSettingsPanel();
    this._wireResizers();
    this._initAiPanel();
  }

  /**
   * 初始化底部控制台。
   *
   * 与 statusLeft 的分工：statusLeft 是「当前状态」（一行，会被覆盖），
   * 控制台是「历史轨迹」（累积，可回溯）。两边都写，因为用户可能只想扫一眼，
   * 也可能需要回头看前一条说了什么。
   */
  _initConsole() {
    if (!this.dom.consolePanel) return;

    this.console = new ConsolePanel(this.dom.consolePanel, this.dom, {
      getText: () => (this.model ? this.model.getValue() : ''),
      getLanguage: () => (this.model ? this.model.languageId : 'plaintext'),
      getSelection: () => (this.view ? this.view.selectedText() : ''),
      insertText: (text) => {
        if (!this.view) return;
        this.view.insertText(text);
        this.view.afterEdit();
      },
      replaceDocument: (text) => {
        if (!this.model) return;
        this.model.setValue(text);
        this.model.markSaved();
        this.view?.refresh();
        this._renderJsonOutlineSafe();
        this._updateStatus();
      },
      notify: (msg) => this._status(msg),
      // 控制台里的「运行 / 停止」按钮委托回来
      onRun: () => this.runFile(),
      onStop: () => this._status('当前为同步执行，无法中途停止（超时 10 秒自动终止）', 'warn'),
      onToggle: () => {
        // 面板占高变化 → 编辑区可用高度变了，必须重排
        this._onPaneResized();
      },
    });

    this.console.log(`mdviewer 就绪 · ${backendMode() === 'exe' ? '桌面模式' : '静态模式'}`, 'info');

    // 处理器菜单：每个文档切换时按当前语言刷新（JSON 有格式化、md 有转 HTML）
    this._refreshProcessMenu();
  }

  /**
   * 刷新控制台「处理」菜单。
   *
   * 与「运行」的区别：运行是执行代码看它输出什么，处理是改写/分析现有内容。
   * 两者共用同一个输出页，所以处理器结果也要能复制。
   */
  _refreshProcessMenu() {
    if (!this.console) return;
    const languageId = this.model ? this.model.languageId : 'plaintext';
    this.console.setProcessors(processorsFor(languageId), (id) => this.runProcessor(id));
  }

  /**
   * 统一的状态播报：状态栏一行 + 控制台一条。
   *
   * 之前 app.js 里 33 处直接写 statusLeft.textContent，消息互相覆盖，
   * 出问题后无法回溯。现在全部走这里，一处都不漏。
   *
   * @param {string} msg
   * @param {'info'|'ok'|'warn'|'error'} [level]
   */
  _status(msg, level = 'info') {
    if (this.dom.statusLeft) this.dom.statusLeft.textContent = msg;
    this.console?.log(msg, level);
  }

  /**
   * 初始化 AI 改写面板。
   *
   * 面板只做「选中 → 指令 → diff → 应用」这一条链路：
   * 请求与 key 都在 Go 侧（前端拿到 key 就等于它已经泄露，仓库有公开镜像）。
   */
  _initAiPanel() {
    this.aiPanel = new AiRewritePanel(document.body, {
      getSettings: () => this.settings,
      getVersion: () => this.model?.version,
      // 目标区间上的原文：apply() 用它做第二道失效校验，
      // 拦住「版本号相同但内容已经换了」的情况。
      getSlice: (offset, deleteCount) => {
        if (!this.model) return undefined;
        return this.model.getValue().substring(offset, offset + deleteCount);
      },
      applyEdit: (text, offset, deleteCount) => {
        if (!this.model) return;
        this.model.edit(offset, deleteCount, text);
        // 编辑后把光标放到新文本末尾，方便接着改
        const pos = this.model.offsetToPosition(offset + text.length);
        this.view?.setCursor(pos.line, pos.column);
        this.view?.afterEdit();
        this._status(`AI 改写已应用（Ctrl+Z 可撤销）`, 'ok');
      },
      notify: (msg) => {
        this._status(msg, 'info');
      },
    });

    this.findPanel = new FindPanel(this.dom, {
      getModel: () => this.model,
      getView: () => this.view,
      notify: (msg) => {
        this._status(msg, 'info');
      },
      // 替换改了 model 之后要做的收尾。不调的话：
      // 行数、脏标记、诊断、预览全都停在替换前的状态。
      onAfterEdit: () => {
        this.view?.afterEdit();
        this._onContentChanged();
      },
    });
  }

  /** Ctrl+K：对当前选区发起 AI 改写 */
  openAiRewrite() {
    if (!this.model || !this.view) return;
    const sel = this.view.selection;
    if (!sel) {
      this._status('先选中要改写的代码，再按 Ctrl+K', 'warn');
      return;
    }
    const text = this.model.getValue();
    const a = this.model.positionToOffset(sel.start.line, sel.start.column);
    const b = this.model.positionToOffset(sel.end.line, sel.end.column);
    const selected = text.substring(a, b);
    if (!selected.trim()) {
      this._status('选区是空的', 'warn');
      return;
    }

    // 上下文按设置里的行数取，只给模型理解，不参与替换
    const lines = Number(this.settings['ai.contextLines'] ?? 20);
    const allLines = text.split('\n');
    const beforeStart = Math.max(0, sel.start.line - 1 - lines);
    const afterEnd = Math.min(allLines.length, sel.end.line + lines);
    const contextBefore = allLines.slice(beforeStart, sel.start.line - 1).join('\n');
    const contextAfter = allLines.slice(sel.end.line, afterEnd).join('\n');

    this.aiPanel.open({
      selected,
      offset: a,
      deleteCount: b - a,
      version: this.model.version,
      language: this.model.languageId,
      contextBefore,
      contextAfter,
    });
  }

  /**
   * 接上两条分隔条：侧栏↔编辑区、编辑区↔预览。
   *
   * 拖动改的是相邻两块的 flex-basis，编辑器宽度变化后必须调 relayout，
   * 否则字符定位仍按旧宽度算，光标和选区会错位。
   */
  _wireResizers() {
    const { sidebar, editorPane, panel, resizerLeft, resizerRight } = this.dom;

    if (sidebar && editorPane && resizerLeft) {
      makeResizer(resizerLeft, {
        before: sidebar,
        after: editorPane,
        direction: 'horizontal',
        minBefore: 120,
        minAfter: 260,
        onResize: () => this._onPaneResized(),
        onEnd: () => this._onPaneResized(),
      });
    }

    if (editorPane && panel && resizerRight) {
      makeResizer(resizerRight, {
        before: editorPane,
        after: panel,
        direction: 'horizontal',
        minBefore: 260,
        minAfter: 200,
        onResize: () => this._onPaneResized(),
        onEnd: () => this._onPaneResized(),
      });
    }

    // 窗口尺寸变化同样要重排
    let winTimer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(winTimer);
      winTimer = setTimeout(() => this._onPaneResized(), 80);
    });
  }

  /** 面板尺寸变化后重排编辑器（字符宽度测量依赖容器宽度） */
  _onPaneResized() {
    if (!this.view) return;
    // 拖动过程中连续触发，用 rAF 合并到下一帧，避免逐像素重排卡顿
    if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      this.view.relayout();
    });
  }

  /** 取当前设置值 */
  setting(id) {
    return this.settings[id];
  }

  /* ---------------- 设置 ---------------- */

  _initSettingsPanel() {
    const mount = this.dom.settingsBody;
    const overlay = this.dom.settingsOverlay;
    if (!mount || !overlay) return;

    this.settingsPanel = new SettingsPanel(mount, this.settings, (id, value) => {
      this.settings[id] = value;
      saveSettings(this.settings);
      this._applyOneSetting(id, value);
    });

    this.dom.btnSettings?.addEventListener('click', () => this.toggleSettings(true));
    this.dom.btnSettingsClose?.addEventListener('click', () => this.toggleSettings(false));
    this.dom.btnSettingsReset?.addEventListener('click', () => {
      // 恢复默认：整体替换为 schema 默认值并重新应用
      this.settings = defaultSettings();
      saveSettings(this.settings);
      this.settingsPanel.sync(this.settings);
      applySettings(this.settings, { view: this.view, root: document.documentElement });
      if (this.view) {
        // 括号配色、查找高亮等视图侧开关不在 applyMetrics 里，
        // 必须显式再同步一次，否则恢复默认后开关状态仍是旧的。
        this.view.setFindHighlightEnabled(this.setting('editor.findHighlight') !== false);
        this.view.setAutoClosingBrackets(this.setting('editor.autoClosingBrackets') !== false);
        this.view.setAutoIndent(this.setting('editor.autoIndent') !== false);
        this.view.applyMetrics({
          bracketColorization: this.setting('editor.bracketPairColorization'),
        });
        this.view.relayout();
      }
      this._status('已恢复默认设置', 'ok');
    });

    // 光标记忆独立于设置，需要单独一个清空入口：
    // "恢复默认设置"不该顺手抹掉用户对各文件位置的记忆，
    // 但用户确实需要一个"把这些自动积累的东西全清掉"的按钮。
    this.dom.btnCursorMemoryClear?.addEventListener('click', () => {
      clearCursorMemory();
      this._status('已清空光标记忆', 'ok');
    });

    // 遮罩点击关闭 / Esc 关闭
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) this.toggleSettings(false);
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !overlay.hidden) {
        e.stopPropagation();
        this.toggleSettings(false);
      }
    });
  }

  toggleSettings(show) {
    const overlay = this.dom.settingsOverlay;
    if (!overlay) return;
    overlay.hidden = show === undefined ? !overlay.hidden : !show;
  }

  /** 单项设置变更后立即生效 */
  _applyOneSetting(id, value) {
    // 外观类（字号/行高/字体/制表符/括号配色）影响度量，走视图重排
    if (id === 'editor.fontSize' || id === 'editor.lineHeight' ||
        id === 'editor.fontFamily' || id === 'editor.tabSize' ||
        id === 'editor.bracketPairColorization') {
      applySettings(this.settings, { view: this.view, root: document.documentElement });
      if (this.view) {
        // 行高变了，滚动位置需要按新行高重算，避免视觉跳动
        this.view.relayout();
      }
      this._status('设置已应用', 'ok');
      return;
    }

    // 纯 CSS 类
    applySettings(this.settings, { root: document.documentElement });

    // 查找高亮开关：直接交给视图层处理
    if (id === 'editor.findHighlight') {
      this.view?.setFindHighlightEnabled(value);
    }

    // 编辑行为开关：setter 让改动立刻生效，不必重开文件
    if (id === 'editor.autoClosingBrackets') {
      this.view?.setAutoClosingBrackets(value);
    }
    if (id === 'editor.autoIndent') {
      this.view?.setAutoIndent(value);
    }

    this._status('设置已应用', 'ok');
  }

  /* ---------------- 自动保存 ---------------- */

  _scheduleAutoSave() {
    if (!this.setting('files.autoSave')) return;
    if (backendMode() !== 'exe') return;
    clearTimeout(this._autoSaveTimer);
    this._autoSaveTimer = setTimeout(() => {
      if (this.model && this.model.isDirty) this.save();
    }, 1000);
  }


  /* ---------------- 文件 ---------------- */

  /**
   * 打开文件。exe 模式走 /api/read，静态模式退化为 fetch。
   * @param {string} path 相对工作根目录的路径
   * @param {{silent?:boolean, displayName?:string}} [opts]
   */
  async openFile(path, opts = {}) {
    const file = await readFile(path);
    this.openText(file.content, file.path || path, {
      displayName: opts.displayName || file.name,
    });
    if (!opts.silent) this._status(`已打开 ${file.name}`, 'ok');
  }

  /** 兼容旧入口：URL 形式的历史调用 */
  async openFromUrl(url, opts) {
    const clean = url.split('?')[0];
    const rel = clean.startsWith('/') ? clean.slice(1) : clean;
    return this.openFile(rel, opts);
  }

  /**
   * 装载文本。
   * @param {string} text
   * @param {string} path 相对工作根目录的路径（保存时要用）
   * @param {{displayName?:string}} [opts]
   */
  openText(text, path = 'untitled.md', opts = {}) {
    this.filePath = path;
    const languageId = languageFromPath(path);

    // 旧视图必须显式销毁：诊断防抖挂着一个 setTimeout，
    // 直接置 null 会让它在 300ms 后对着已脱离文档的 DOM 跑一次。
    if (this.view) {
      this.view.destroy();
      this.view = null;
    }
    this.dom.editorRoot.innerHTML = '';

    this.model = new TextModel(text, { uri: path, languageId });
    this.model.markSaved();
    // 视图按当前设置初始化度量，避免先按默认值渲染再重排造成的闪烁
    this.view = new EditorView(this.dom.editorRoot, this.model, {
      fontSize: this.setting('editor.fontSize'),
      lineHeight: this.setting('editor.lineHeight'),
      fontFamily: FONT_STACKS[this.setting('editor.fontFamily')],
      tabSize: this.setting('editor.tabSize'),
      bracketColorization: this.setting('editor.bracketPairColorization'),
      // 编辑行为开关：以前这两项从未传进来，等于设置面板上的开关是摆设
      autoClosingBrackets: this.setting('editor.autoClosingBrackets') !== false,
      autoIndent: this.setting('editor.autoIndent') !== false,
    });

    // 查找高亮开关：关掉时不扫描全文
    this.view.setFindHighlightEnabled(this.setting('editor.findHighlight') !== false);

    // 跨文件补全：视图只拿到一个纯函数，索引本身在 App 这一层维护。
    // 关掉设置时传 null，视图就退回只看当前文档的原有行为。
    if (this.setting('ai.workspaceIndex')) {
      this.view.setCompletionSource((prefix) => this._queryWorkspaceIndex(prefix));
    } else {
      this.view.setCompletionSource(null);
    }

    this.view.on('cursor', (pos) => this._onCursorMoved(pos));
    this.view.on('content', () => this._onContentChanged());
    // 诊断结果：更新状态栏计数。挂事件而不是轮询，避免额外定时器。
    this.view.on('diagnostics', (d) => this._renderDiagnostics(d));

    this.dom.fileName.textContent = opts.displayName || basename(path);
    this.dom.fileName.title = path;
    this.dom.langLabel.textContent = LANGUAGE_LABELS[languageId] || languageId;

    // 恢复上次离开这个文件时的光标位置。
    // 必须放在 view 建好之后、首次渲染之前：setCursor 会触发 _ensureVisible，
    // 早于布局调用算出的滚动量是错的，滚动位置会跳一下再回来。
    if (this.setting('editor.restoreCursor') !== false) {
      const saved = readCursorMemory(path);
      if (saved) this.view.setCursor(saved.line, saved.column);
    }

    this._configureSidePanel(languageId);
    // 语言变了，可用处理器也跟着变（JSON 有格式化、Go 只有统计）
    this._refreshProcessMenu();
    // 分栏状态定稿后再重排：构造视图时面板还没打开，编辑器宽度是临时的，
    // 据此算出的内容区宽度会偏大一倍，必须在这里纠正。
    this.view.relayout();
    this._refreshPreview(true);
    this._updateStatus();
    // 打开文件后立即诊断一次，不等防抖：用户需要马上看到已有错误
    this.view.runDiagnosticsNow();
    this.view.focus();
  }

  /**
   * 渲染状态栏的诊断计数。
   *
   * 计数用独立元素而不是复用 statusLeft：后者是瞬态消息区，
   * 全文件 30+ 处在写「已保存 / 打开失败」，塞进去会互相覆盖。
   * 0 个错误时整体不显示，避免噪音。
   */
  _renderDiagnostics(d) {
    const el = this.dom.diagLabel;
    if (!el) return;
    if (!d || !d.total) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const parts = [];
    if (d.errors) parts.push(`✗ ${d.errors}`);
    if (d.warnings) parts.push(`⚠ ${d.warnings}`);
    el.textContent = parts.join(' ');
    el.hidden = false;
    el.title = d.errors
      ? `${d.errors} 个错误${d.warnings ? `，${d.warnings} 个警告` : ''} — 点击跳到下一个`
      : `${d.warnings} 个警告 — 点击跳到下一个`;
  }


  /**
   * 保存。
   *
   * exe 模式直接原子写回原文件（这才是"编辑器"该有的行为）；
   * 静态模式只能退回浏览器下载，并明确告知用户。
   */
  async save() {
    if (!this.model) return;
    const content = this.model.getValue();
    this._status('保存中…', 'info');

    try {
      const res = await saveFile(this.filePath, content);
      this.model.markSaved();
      // 文件内容变了，索引里它的符号可能已经不同；下次补全时重建
      this._invalidateWorkspaceIndex();
      this._updateStatus();
      if (res.mode === 'exe') {
        this._status(`已保存 ${basename(this.filePath)}`, 'ok');
      } else {
        this._status(`已导出 ${res.name}（静态模式无法写回）`, 'ok');
      }
    } catch (err) {
      this._status(`保存失败：${err.message}`, 'error');
    }
  }

  /* ---------------- 文件树 ---------------- */

  /**
   * 渲染文件树。
   *
   * 只做单层展开：点击目录加载并展开子项，点文件则打开。
   * 不做递归全量扫描 —— 工作目录可能是整个仓库，全量遍历既慢又没必要。
   */
  async loadTree(dir = '.', container = null) {
    const target = container || this.dom.fileTree;
    if (!target) return;

    try {
      const { entries } = await listDir(dir);
      target.innerHTML = '';

      if (!entries.length) {
        target.innerHTML = '<div class="tree-empty">此目录没有可编辑的文本文件</div>';
        return;
      }

      for (const entry of entries) {
        const row = document.createElement('div');
        row.className = 'tree-item';
        row.dataset.path = entry.path;
        row.dataset.isDir = entry.isDir ? '1' : '0';
        row.style.paddingLeft = `${8 + this._treeDepth(entry.path) * 12}px`;

        const icon = document.createElement('span');
        icon.className = 'tree-icon';
        icon.textContent = entry.isDir ? '▸' : this._fileIcon(entry.name);

        const name = document.createElement('span');
        name.className = 'tree-name';
        name.textContent = entry.name;

        row.append(icon, name);
        target.appendChild(row);
      }
    } catch (err) {
      target.innerHTML = `<div class="tree-empty">读取目录失败：${err.message}</div>`;
    }
  }

  _treeDepth(path) {
    return Math.max(0, path.split('/').length - 1);
  }

  _fileIcon(name) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'M';
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return '{}';
    return '·';
  }

  /** 事件委托：目录展开 / 文件打开 */
  _wireTree() {
    if (!this.dom.fileTree) return;

    this.dom.fileTree.addEventListener('click', async (e) => {
      const row = e.target.closest('.tree-item');
      if (!row) return;

      // 目录：就地展开或收起
      if (row.dataset.isDir === '1') {
        const existing = row.nextElementSibling;
        if (existing && existing.classList.contains('tree-children')) {
          existing.remove();
          row.querySelector('.tree-icon').textContent = '▸';
          return;
        }
        const box = document.createElement('div');
        box.className = 'tree-children';
        row.after(box);
        row.querySelector('.tree-icon').textContent = '▾';
        await this.loadTree(row.dataset.path, box);
        return;
      }

      // 文件：打开
      this.dom.fileTree.querySelectorAll('.tree-item.active').forEach((el) => el.classList.remove('active'));
      row.classList.add('active');
      try {
        await this.openFile(row.dataset.path);
      } catch (err) {
        this._status(`打开失败：${err.message}`, 'error');
      }
    });
  }

  /* ---------------- 侧面板 ---------------- */

  _configureSidePanel(languageId) {
    const isMd = PREVIEWABLE.has(languageId);
    const isJson = VALIDATABLE.has(languageId);

    this.dom.panel.hidden = !(isMd || isJson);
    this.dom.editorPane.classList.toggle('with-panel', isMd || isJson);
    // 预览隐藏时右侧分隔条也隐藏，否则会留一条无意义的拖拽区
    if (this.dom.resizerRight) this.dom.resizerRight.hidden = !(isMd || isJson);
    this.dom.panelTitle.textContent = isMd ? '预览' : '结构';
    this.dom.previewBody.innerHTML = '';
    this._previewLineMap = [];

    if (!isMd && !isJson) return;

    if (isJson) {
      this._renderJsonOutline();
    }
  }

  /**
   * 安全版 JSON 大纲刷新：只在确有 JSON 文档时执行。
   *
   * 存在理由：控制台的「替换全文」会把任意文本灌进 model，
   * 如果目标语言不是 JSON，直接渲染大纲会解析非 JSON 内容并抛错。
   */
  _renderJsonOutlineSafe() {
    if (!this.model) return;
    if (!VALIDATABLE.has(this.model.languageId)) return;
    this._renderJsonOutline();
  }

  _renderJsonOutline() {
    const text = this.model.getValue();
    const res = jsonService.validate(text, this.model.languageId);
    const out = jsonService.outline(text, this.model.languageId);

    if (!res.valid) {
      const e = res.errors[0];
      this.dom.previewBody.innerHTML = `
        <div class="diag-item error">
          <div class="diag-title">JSON 校验失败</div>
          <div class="diag-loc">第 ${e.line} 行 第 ${e.column} 列</div>
          <div class="diag-msg">${escapeHtml(e.message)}</div>
        </div>`;
      return;
    }

    const renderNode = (node, depth) => {
      const kids = node.children?.length
        ? `<div class="outline-children">${node.children.map((c) => renderNode(c, depth + 1)).join('')}</div>`
        : '';
      return `<div class="outline-node">
        <span class="outline-kind k-${node.kind}">${node.kind}</span>
        <span class="outline-label">${escapeHtml(node.label)}</span>
      </div>${kids}`;
    };

    this.dom.previewBody.innerHTML = `
      <div class="outline-root">
        <div class="outline-head">JSON 有效 · ${out.length} 个顶层节点</div>
        ${out.map((n) => renderNode(n, 0)).join('')}
      </div>`;
  }

  /* ---------------- 工作区符号索引 ---------------- */

  /**
   * 从索引取跨文件补全候选。
   *
   * 索引是懒建的（第一次真的要补全时才扫描工作区），之后按工作区根做缓存；
   * 保存文件会让对应条目失效，下次重建。
   *
   * @param {string} prefix 光标处前缀
   * @returns {Array} 候选项；索引未就绪时返回空数组，不阻塞补全
   */
  _queryWorkspaceIndex(prefix) {
    if (!this._wsIndex) {
      // 首次使用：异步建索引，本次补全先用现有候选顶上，建完后生效
      this._ensureWorkspaceIndex();
      return [];
    }
    if (this._wsIndexTruncated && !this._wsIndexWarned) {
      this._wsIndexWarned = true;
      this._status('工作区文件过多，跨文件补全只索引了前一部分', 'warn');
    }
    return queryIndex(this._wsIndex, prefix, {
      excludePath: this.filePath || '',
      // 传入当前文件语言：避免在 .js 里列出 165 个 CSS 选择器
      language: this.model ? this.model.languageId : null,
      limit: 15,
    });
  }

  /**
   * 建立工作区索引。
   *
   * 只做只读扫描：递归 listDir 拿到路径，再逐个 readFile 抽符号。
   * 已打开的文件优先用内存里的内容（可能还没保存），避免索引落后于编辑。
   */
  async _ensureWorkspaceIndex() {
    if (this._wsIndexBuilding) return this._wsIndexBuilding;
    if (backendMode() !== 'exe') return null;

    this._wsIndexBuilding = (async () => {
      try {
        const paths = await this._collectWorkspacePaths();
        if (!paths.length) return null;

        const openPath = this.filePath;
        const files = [];
        // 并发受限：一次全发会把主进程的读盘压满，尤其在网络盘上
        const CONCURRENCY = 8;
        for (let i = 0; i < paths.length; i += CONCURRENCY) {
          const batch = paths.slice(i, i + CONCURRENCY);
          const got = await Promise.all(batch.map(async (p) => {
            // 当前文件用内存内容，保证索引与编辑器一致
            if (openPath && p === openPath && this.model) {
              return { path: p, text: this.model.getValue(), language: this.model.languageId };
            }
            try {
              const f = await readFile(p);
              return { path: p, text: f.content, language: languageFromPath(p) };
            } catch {
              return null; // 读不了就跳过，单个文件失败不该毁掉整个索引
            }
          }));
          for (const g of got) if (g) files.push(g);
        }

        const idx = buildIndex(files);
        this._wsIndex = idx;
        this._wsIndexTruncated = idx.truncated;
        this._wsIndexWarned = false;
        return idx;
      } catch {
        return null;
      } finally {
        this._wsIndexBuilding = null;
      }
    })();
    return this._wsIndexBuilding;
  }

  /** 递归列出工作区里所有可打开文件的相对路径 */
  async _collectWorkspacePaths(dir = '.', acc = [], depth = 0) {
    // 深度上限防止误开一个大目录（比如整个 C 盘）时扫到天荒地老
    if (depth > 8 || acc.length > 2000) return acc;
    let entries;
    try {
      ({ entries } = await listDir(dir));
    } catch {
      return acc;
    }
    const subs = [];
    for (const e of entries) {
      if (e.isDir) {
        subs.push(e.path);
      } else if (!isIgnoredPath(e.path)) {
        acc.push(e.path);
      }
    }
    for (const s of subs) {
      if (acc.length > 2000) break;
      await this._collectWorkspacePaths(s, acc, depth + 1);
    }
    return acc;
  }

  /** 使索引失效（保存、切换工作区后调用） */
  _invalidateWorkspaceIndex() {
    this._wsIndex = null;
    this._wsIndexBuilding = null;
  }

  /* ---------------- 预览 ---------------- */

  _onContentChanged() {
    this._updateStatus();
    this._schedulePreview();
    this._scheduleAutoSave();
    // 诊断也要跟上。这一条覆盖所有「不走键盘」的模型变化：
    // setValue、格式化、压缩、撤销重做、外部替换。
    // 视图侧的 afterEdit 只覆盖编辑热路径，两者都要有才不漏。
    this.view?._scheduleDiagnostics?.();
    // 查找面板的命中列表同理：内容一变，偏移就全可能失效。
    // 挂在这里而不是编辑热路径，才能覆盖撤销、格式化这些非键盘来源。
    this.findPanel?.onDocumentChanged();
  }

  _schedulePreview() {
    if (!PREVIEWABLE.has(this.model.languageId)) {
      if (VALIDATABLE.has(this.model.languageId)) {
        clearTimeout(this._lastDiagTimer);
        this._lastDiagTimer = setTimeout(() => this._renderJsonOutline(), 300);
      }
      return;
    }
    clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => this._refreshPreview(false), PREVIEW_DEBOUNCE_MS);
  }

  _refreshPreview(force) {
    if (!PREVIEWABLE.has(this.model.languageId)) return;
    const text = this.model.getValue();
    const { html } = renderMarkdown(text);

    // 记录每个预览行号对应的 DOM，供滚动同步
    morphHtml(this.dom.previewBody, html);
    this._previewLineMap = Array.from(this.dom.previewBody.querySelectorAll('.code-line'));

    if (force) {
      this.dom.previewBody.scrollTop = 0;
    }
    this._syncPreviewToCursor();
  }

  /** 编辑器光标行 → 预览滚动位置（二分定位最近块） */
  _syncPreviewToCursor() {
    if (!this.dom.syncScroll.checked) return;
    const lines = this._previewLineMap;
    if (!lines.length) return;

    const target = this._currentLine;
    if (!target) return;

    let lo = 0;
    let hi = lines.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const n = Number(lines[mid].dataset.line);
      if (n <= target) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const el = lines[best];
    if (!el) return;

    // 高亮当前块
    for (const n of lines) n.classList.remove('code-active-line');
    el.classList.add('code-active-line');

    const bodyRect = this.dom.previewBody.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = elRect.top - bodyRect.top;
    if (delta < 0 || elRect.bottom > bodyRect.bottom) {
      this.dom.previewBody.scrollTop += delta - bodyRect.height / 3;
    }
  }

  _onCursorMoved(pos) {
    this._currentLine = pos?.line || 1;
    this._updateStatus();
    if (PREVIEWABLE.has(this.model?.languageId)) this._syncPreviewToCursor();
    this._scheduleCursorMemory(pos);
  }

  /**
   * 光标位置落盘，防抖 500ms。
   *
   * _onCursorMoved 每次方向键都触发，直接写 localStorage 会把主线程变成同步 IO，
   * 按住方向键时肉眼可见地卡。防抖后只在停下来时写一次。
   */
  _scheduleCursorMemory(pos) {
    if (this.setting('editor.restoreCursor') === false) return;
    if (!pos || !this.filePath) return;
    clearTimeout(this._cursorMemoryTimer);
    this._cursorMemoryTimer = setTimeout(() => {
      saveCursorMemory(this.filePath, pos);
    }, 500);
  }

  /* ---------------- 工具栏 ---------------- */

  _wireToolbar() {
    this.dom.btnFormat.addEventListener('click', () => this.formatDocument());
    this.dom.btnMinify.addEventListener('click', () => this.minifyDocument());
    // 控制台：运行当前文件 / 展开面板
    this.dom.btnRun?.addEventListener('click', () => this.runFile());
    this.dom.btnConsole?.addEventListener('click', () => this.console?.toggle(true, 'log'));
    this.dom.btnUndo.addEventListener('click', () => {
      if (this.model?.undo()) this.view.afterEdit();
    });
    this.dom.btnRedo.addEventListener('click', () => {
      if (this.model?.redo()) this.view.afterEdit();
    });
    this.dom.btnSave.addEventListener('click', () => this.save());
    this.dom.btnOpen?.addEventListener('click', () => this.openViaDialog());
    this.dom.btnNew?.addEventListener('click', () => this.newFile());
    this.dom.btnWorkspace?.addEventListener('click', () => this.switchWorkspace());
    // 诊断计数点击 → 跳到下一个问题（与 VS Code 状态栏行为一致）
    this.dom.diagLabel?.addEventListener('click', () => {
      if (this.view?.goToNextDiagnostic()) this.view.focus();
    });

    this._wireTree();

    // 全局快捷键：Ctrl+S 保存、Ctrl+N 新建、Ctrl+O 打开、Ctrl+Shift+O 换工作区
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;

      // 输入框里的 Ctrl+N/O 不该被编辑器抢走
      const tag = (e.target?.tagName || '').toLowerCase();
      const inField = tag === 'input' || tag === 'textarea';
      if (inField && e.target !== this.view?.input) return;

      const k = e.key.toLowerCase();
      if (!e.shiftKey && k === 's') {
        e.preventDefault();
        this.save();
      }
      if (!e.shiftKey && k === 'n') {
        e.preventDefault();
        this.newFile();
      }
      if (!e.shiftKey && k === 'o') {
        e.preventDefault();
        this.openViaDialog();
      }
      if (e.shiftKey && k === 'o') {
        e.preventDefault();
        this.switchWorkspace();
      }
      if (e.shiftKey && k === 'f') {
        e.preventDefault();
        this.formatDocument();
      }
      if (!e.shiftKey && k === 'k') {
        e.preventDefault();
        this.openAiRewrite();
      }
      // Ctrl+F 查找 / Ctrl+H 替换。
      // 浏览器原生查找在编辑器里是错的：它只认 DOM，而编辑器是虚拟滚动的，
      // 不可见的行压根不在 DOM 里，原生查找会漏掉大半文件。
      if (!e.shiftKey && k === 'f') {
        e.preventDefault();
        this.findPanel?.open();
      }
      if (!e.shiftKey && k === 'h') {
        e.preventDefault();
        this.findPanel?.open();
        this.dom.replaceInput?.focus();
      }
      // Ctrl+` 展开/收起控制台；F5 或 Ctrl+Enter 运行当前文件
      if (k === '`' || e.code === 'Backquote') {
        e.preventDefault();
        this.console?.toggle(undefined, 'output');
        return;
      }
      if (e.code === 'F5' || (e.ctrlKey && e.key === 'Enter')) {
        e.preventDefault();
        this.runFile();
      }
    });
  }

  /**
   * 运行当前文件。
   *
   * 把文档全文作为脚本交给本机解释器（Python / Node / Shell / PowerShell），
   * stdout 与 stderr 实时写进底部控制台。
   *
   * 关键语义：脚本自己报错（语法错、抛异常、非零退出）是**正常结果**，
   * 要原样展示而不是包装成"运行失败"。只有环境问题（该语言不支持、
   * 本机没装解释器）才走错误提示。
   */
  async runFile() {
    if (!this.model) {
      this._status('没有打开的文档', 'warn');
      return;
    }
    if (this._running) {
      this._status('上一次执行还没结束', 'warn');
      return;
    }

    const languageId = this.model.languageId;
    const info = await this._runInfo();
    const target = (info.targets || []).find((t) => t.language === languageId);

    if (!target) {
      const supported = (info.targets || []).map((t) => t.label).join(' / ') || '（后端不可用）';
      this._status(`当前语言不支持运行：${languageId}。可运行：${supported}`, 'warn');
      this.console?.log(`跳过执行：${languageId} 不在可运行语言列表内（${supported}）`, 'warn');
      return;
    }
    if (!target.available) {
      this._status(`未找到 ${target.label} 解释器，请先安装并确认在 PATH 中`, 'error');
      return;
    }

    const code = this.model.getValue();
    if (!code.trim()) {
      this._status('文件是空的', 'warn');
      return;
    }

    this._running = true;
    this.dom.btnRun?.classList.add('running');
    if (this.dom.consoleRun) this.dom.consoleRun.disabled = true;
    if (this.dom.consoleStop) this.dom.consoleStop.disabled = false;

    const label = target.label;
    this.console?.beginRun(`${label} ${this.filePath || '(未命名)'}`);
    this._status(`正在运行 ${label}…`, 'info');

    try {
      const res = await runCode({ language: languageId, code });

      // stdout 与 stderr 分开着色：混在一起时用户分不清哪句是自己印的、
      // 哪句是报错。这是控制台的基本要求。
      if (res.stdout) this.console?.appendRun(res.stdout, 'run-out');
      if (res.stderr) this.console?.appendRun(res.stderr, 'run-err');
      if (!res.stdout && !res.stderr) this.console?.appendRun('(无输出)', 'run-dim');
      this.console?.endRun(res);

      this._status(
        res.timedOut ? `${label} 执行超时（10 秒）已终止`
          : res.exitCode === 0 ? `${label} 执行完成`
            : `${label} 退出码 ${res.exitCode}`,
        res.timedOut || res.exitCode !== 0 ? 'warn' : 'ok',
      );
    } catch (err) {
      // 到这里是环境类失败：解释器起不来、后端不可用等
      this.console?.appendRun(err.message, 'run-err');
      this.console?.endRun({ exitCode: -1, timedOut: false, truncated: false });
      this._status(`运行失败：${err.message}`, 'error');
    } finally {
      this._running = false;
      this.dom.btnRun?.classList.remove('running');
      if (this.dom.consoleRun) this.dom.consoleRun.disabled = false;
      if (this.dom.consoleStop) this.dom.consoleStop.disabled = true;
      this.view?.focus();
    }
  }

  /**
   * 取可运行语言清单（带缓存）。
   * 解释器是否可用在进程生命周期内不变，一次足够。
   */
  async _runInfo() {
    if (this._runInfoCache) return this._runInfoCache;
    try {
      this._runInfoCache = await runInfo();
    } catch {
      this._runInfoCache = { targets: [] };
    }
    return this._runInfoCache;
  }

  /**
   * 执行内容处理器，结果写入控制台输出页。
   *
   * 「处理」与「运行」共用输出页，但走完全不同的路径：
   *   运行 → 后端起子进程执行代码，看它印出什么
   *   处理 → 前端纯函数变换现有文本（格式化/转换/统计），不执行任何代码
   *
   * 为什么必须分开：把"改写我的文档"和"执行这段代码"混成一个按钮，
   * 用户永远分不清点下去是安全的还是有副作用的。
   *
   * @param {string} processorId 处理器 id（来自 console-processors 清单）
   */
  runProcessor(processorId) {
    if (!this.model) {
      this._status('没有打开的文档', 'warn');
      return;
    }
    const languageId = this.model.languageId;
    const available = processorsFor(languageId);
    const proc = processorId
      ? (available.find((p) => p.id === processorId) || defaultProcessor(languageId))
      : defaultProcessor(languageId);

    if (!proc) {
      this._status('当前语言没有可用的处理器', 'warn');
      return;
    }

    const ctx = {
      text: this.model.getValue(),
      languageId,
      selection: this.view ? this.view.selectedText() : '',
    };

    let result;
    try {
      result = proc.run(ctx);
    } catch (err) {
      // 处理器跑在用户内容上，任何解析器都可能被畸形输入打崩，
      // 异常不该冒到调用栈外
      this.console?.showOutput(`处理器异常：${err.message}`, {
        label: proc.label,
        error: true,
      });
      this._status(`${proc.label} 异常：${err.message}`, 'error');
      return;
    }

    const body = this.dom.consoleOutputBody;
    if (body) body.classList.toggle('is-processed', !result.error);

    this.console?.showOutput(result.text || '', {
      label: result.label || proc.label,
      error: !!result.error,
    });
    this._status(
      result.error ? `${proc.label} 发现问题` : `${proc.label} 完成`,
      result.error ? 'warn' : 'ok',
    );
  }

  /**
   * 通过系统文件框打开。
   *
   * 允许选工作区外的文件：服务端会自动把工作区切到该文件所在目录，
   * 然后返回新的 root。前端刷新文件树与路径显示。
   */
  async openViaDialog() {
    try {
      this._status('等待选择文件…', 'info');
      const picked = await pickFile();
      if (picked.cancelled) {
        this._status('已取消', 'warn');
        return;
      }
      // 服务端可能改了工作区（选到工作区外的文件时）
      if (picked.root) this._updateRootDisplay(picked.root);
      await this.openFile(picked.path, { displayName: picked.name });
      await this.loadTree('.');
      this._status(`已打开 ${picked.name}`, 'ok');
    } catch (err) {
      this._status(`打开失败：${err.message}`, 'error');
    }
  }

  /** 切换工作区：选目录后整体刷新 */
  async switchWorkspace() {
    try {
      this._status('等待选择目录…', 'info');
      const picked = await pickDirectory();
      if (picked.cancelled) {
        this._status('已取消', 'warn');
        return;
      }
      const info = await setRoot(picked.path);
      const newRoot = info.root;
      this._updateRootDisplay(newRoot);
      // 换了工作区，旧索引里的路径全部失效
      this._invalidateWorkspaceIndex();
      await this.loadTree('.');

      // 目标目录没有可编辑文件时要说清楚，否则用户只看到一片空白，
      // 不知道是"选错了"还是"程序坏了"。
      if (!info.editable) {
        const hint = info.subdirs
          ? `该目录下 ${info.subdirs} 个子目录里可能有文件，点开看看`
          : '该目录下没有可编辑的文本文件';
        this._status(`已切换到 ${newRoot} — ${hint}`, 'ok');
        return;
      }
      this._status(`工作区已切换到 ${newRoot}`, 'ok');
    } catch (err) {
      this._status(`切换失败：${err.message}`, 'error');
    }
  }

  _updateRootDisplay(root) {
    if (!this.dom.rootPath) return;
    this.dom.rootPath.textContent = root || '';
    this.dom.rootPath.title = `工作目录：${root}`;
  }

  /**
   * 新建文件。
   * 扩展名决定语言，所以默认给 .md。
   */
  async newFile() {
    const suggested = this._suggestNewName();
    const input = await this._askText({
      title: '新建文件名（可带路径，如 notes/a.md）',
      value: suggested,
    });
    if (input === null) return;

    const name = input.trim();
    if (!name) {
      this._status('文件名不能为空', 'error');
      return;
    }

    try {
      await createFile(name, '');
      await this.loadTree('.');
      await this.openFile(name, { displayName: name });
      this._status(`已新建 ${name}`, 'ok');
    } catch (err) {
      this._status(`新建失败：${err.message}`, 'error');
    }
  }

  /**
   * 应用内文本输入弹层，替代 window.prompt。
   *
   * 为什么不用原生 prompt：它在部分 Chromium / Electron 环境被禁用，
   * 调用后直接返回 null 而不弹窗，表现就是「点新建毫无反应」，
   * 且没有任何错误可查。自带一个可控的弹层最稳。
   *
   * @param {{title:string, value?:string, validate?:(v:string)=>string|null}} opts
   * @returns {Promise<string|null>} 取消时返回 null
   */
  _askText({ title, value = '', validate = null }) {
    const overlay = document.getElementById('promptOverlay');
    const titleEl = document.getElementById('promptTitle');
    const inputEl = document.getElementById('promptInput');
    const errorEl = document.getElementById('promptError');
    const okBtn = document.getElementById('promptOk');
    const cancelBtn = document.getElementById('promptCancel');

    if (!overlay || !inputEl) {
      // 兜底：DOM 缺失时退回原生 prompt，至少不会彻底失效
      return Promise.resolve(window.prompt(title, value));
    }

    titleEl.textContent = title;
    inputEl.value = value;
    errorEl.hidden = true;
    errorEl.textContent = '';
    overlay.hidden = false;

    // 焦点与选区放到弹层里，避免残留的 textarea 抢按键
    inputEl.focus();
    const dot = value.lastIndexOf('.');
    inputEl.setSelectionRange(0, dot > 0 ? dot : value.length);

    return new Promise((resolve) => {
      let settled = false;

      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        overlay.hidden = true;
        inputEl.removeEventListener('keydown', onKey);
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        overlay.removeEventListener('mousedown', onBackdrop);
        // 焦点还给编辑器，否则用户接着打字会丢
        try { document.querySelector('.editor-input')?.focus({ preventScroll: true }); } catch { /* 忽略 */ }
        resolve(result);
      };

      const submit = () => {
        const v = inputEl.value;
        if (validate) {
          const msg = validate(v);
          if (msg) {
            errorEl.textContent = msg;
            errorEl.hidden = false;
            inputEl.focus();
            return;
          }
        }
        cleanup(v);
      };

      const onKey = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cleanup(null);
        }
        // 拦掉冒泡，别让快捷键（Ctrl+N / Ctrl+O）穿透到底层编辑器
        e.stopPropagation();
      };
      const onOk = () => submit();
      const onCancel = () => cleanup(null);
      const onBackdrop = (e) => {
        if (e.target === overlay) cleanup(null);
      };

      inputEl.addEventListener('keydown', onKey);
      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      overlay.addEventListener('mousedown', onBackdrop);
    });
  }

  /** 给一个不冲突的默认文件名 */
  _suggestNewName() {
    const taken = new Set(
      Array.from(this.dom.fileTree?.querySelectorAll('.tree-item') || [])
        .map((el) => el.querySelector('.tree-name')?.textContent)
        .filter(Boolean),
    );
    let i = 1;
    let name = 'untitled.md';
    while (taken.has(name)) {
      i++;
      name = `untitled-${i}.md`;
    }
    return name;
  }

  formatDocument() {
    if (!this.model) return;
    const lang = this.model.languageId;
    if (!VALIDATABLE.has(lang)) {
      this._status('当前语言无格式化器', 'warn');
      return;
    }
    const res = jsonService.format(this.model.getValue(), { languageId: lang });
    if (!res.ok) {
      this._status(`格式化失败：第 ${res.error.line} 行 ${res.error.message}`, 'error');
      return;
    }
    this.model.setValue(res.text);
    this.model.markSaved();
    this.view.refresh();
    this._renderJsonOutline();
    this._updateStatus();
    this._status('已格式化', 'ok');
  }

  minifyDocument() {
    if (!this.model) return;
    const lang = this.model.languageId;
    if (!VALIDATABLE.has(lang)) return;
    const res = jsonService.minify(this.model.getValue(), { languageId: lang });
    if (!res.ok) {
      this._status(`压缩失败：${res.error.message}`, 'error');
      return;
    }
    this.model.setValue(res.text);
    this.view.refresh();
    this._renderJsonOutline();
    this._updateStatus();
    this._status('已压缩', 'ok');
  }

  _updateStatus() {
    if (!this.model) return;
    const pos = this.view?.cursor || { line: 1, column: 1 };
    this.dom.posLabel.textContent = `行 ${pos.line}, 列 ${pos.column}`;
    this.dom.sizeLabel.textContent = `${this.model.getLineCount()} 行 · ${this.model.length} 字符`;
    this.dom.dirtyLabel.hidden = !this.model.isDirty;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

export { METRICS };
