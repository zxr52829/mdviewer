/**
 * 底部控制台：运行日志 + 内容处理输出。
 *
 * 为什么需要它：所有消息原本都写进 statusLeft —— 一行文本，后一条覆盖前一条。
 * 出问题时用户看到的是最后一句，前因已经没了。这个项目已经因此绕过两次弯路
 * （"点了没反应"到底是没触发还是失败了，状态栏说不清）。
 *
 * 两条通道严格分开，因为它们回答不同问题：
 *   log    —— 发生过什么（打开/保存/格式化/诊断/AI/错误），按时间累积
 *   output —— 当前内容处理成什么（JSON 格式化、md 转 HTML、提取链接、统计）
 *
 * 设计约束：
 *   - 纯 DOM，不引依赖（与项目"前端零依赖"底线一致）
 *   - 日志有上限（500 条），超出丢最旧并记账，不静默截断
 *   - 输出区不自动收起：用户点按钮就是为了看结果，自动藏起来等于没做
 */

/** 日志上限。超出丢最旧并累计 droppedCount，UI 明示。 */
const LOG_LIMIT = 500;

/** 日志级别 → 显示样式与标签 */
const LEVELS = {
  info: { label: 'INFO', cls: 'log-info' },
  ok: { label: 'OK', cls: 'log-ok' },
  warn: { label: 'WARN', cls: 'log-warn' },
  error: { label: 'ERROR', cls: 'log-error' },
};

export class ConsolePanel {
  /**
   * @param {HTMLElement} root 面板根节点
   * @param {object} dom DOM 句柄表（含面板内部的各个子元素）
   * @param {object} [deps]
   * @param {()=>string} [deps.getText] 取当前文档全文（输出用）
   * @param {()=>string} [deps.getLanguage] 取当前 languageId
   * @param {()=>string} [deps.getSelection] 取当前选区文本
   * @param {(text:string)=>void} [deps.insertText] 把文本插入光标处
   * @param {(text:string)=>void} [deps.replaceDocument] 用文本替换全文
   * @param {(msg:string)=>void} [deps.notify] 写状态栏（简短提示）
   */
  constructor(root, dom, deps = {}) {
    this.root = root;
    this.dom = dom;
    this.deps = deps;

    this.entries = []; // { level, text, at, count }
    this.droppedCount = 0;
    this._open = false;
    this._tab = 'output'; // 默认停在输出页：这个面板的主线是"运行看结果"
    this._output = '';
    this._unread = 0;

    this._wire();
  }

  /* ---------------- 开关 ---------------- */

  get isOpen() {
    return this._open;
  }

  get tab() {
    return this._tab;
  }

  /**
   * 展开/收起面板。
   * @param {boolean} [show] 省略则切换
   * @param {'log'|'output'} [tab] 展开后切到哪个视图
   */
  toggle(show, tab) {
    const next = show === undefined ? !this._open : !!show;
    this._open = next;
    this.root.hidden = !next;
    if (next) {
      if (tab) this.setTab(tab);
      this._unread = 0;
      this._renderBadge();
      this._scrollToEnd();
    }
    // 面板占高变化会改变编辑区可用高度，通知外部重排
    this.deps.onToggle?.();
  }

  /** 切换 tab */
  setTab(tab) {
    this._tab = tab === 'output' ? 'output' : 'log';
    const isLog = this._tab === 'log';
    if (this.dom.consoleLogView) this.dom.consoleLogView.hidden = !isLog;
    if (this.dom.consoleOutputView) this.dom.consoleOutputView.hidden = isLog;
    if (this.dom.consoleActionsLog) this.dom.consoleActionsLog.hidden = !isLog;
    if (this.dom.consoleActionsOutput) this.dom.consoleActionsOutput.hidden = isLog;
    if (this.dom.consoleTabLog) {
      this.dom.consoleTabLog.classList.toggle('active', isLog);
      this.dom.consoleTabLog.setAttribute('aria-selected', String(isLog));
    }
    if (this.dom.consoleTabOutput) {
      this.dom.consoleTabOutput.classList.toggle('active', !isLog);
      this.dom.consoleTabOutput.setAttribute('aria-selected', String(!isLog));
    }
  }

  /* ---------------- 日志 ---------------- */

  /**
   * 写一条日志。
   * @param {string} text
   * @param {'info'|'ok'|'warn'|'error'} [level]
   */
  log(text, level = 'info') {
    const msg = String(text ?? '');
    if (!msg) return;

    const last = this.entries[this.entries.length - 1];
    // 连续相同的消息合并计数：诊断/重试这类场景会连刷十几条一样的，
    // 逐条铺开会把真正有用的上下文挤出可视区。
    if (last && last.text === msg && last.level === level) {
      last.count++;
      last.at = Date.now();
      this._renderLogRow(last, true);
    } else {
      const entry = { level, text: msg, at: Date.now(), count: 1 };
      this.entries.push(entry);
      if (this.entries.length > LOG_LIMIT) {
        this.entries.shift();
        this.droppedCount++;
      }
      this._appendLogRow(entry);
    }

    if (!this._open || this._tab !== 'log') {
      this._unread++;
      this._renderBadge();
    }

    // 镜像到 devtools：排查时往往已经切走视图，控制台里还留着完整轨迹
    const tag = `[mdviewer:${level}]`;
    if (level === 'error') console.error(tag, msg);
    else if (level === 'warn') console.warn(tag, msg);
    else console.log(tag, msg);

    this._scrollToEnd();
  }

  /** 便捷别名 */
  ok(text) { this.log(text, 'ok'); }
  warn(text) { this.log(text, 'warn'); }
  error(text) { this.log(text, 'error'); }

  clearLog() {
    this.entries = [];
    this.droppedCount = 0;
    this._unread = 0;
    if (this.dom.consoleLogView) this.dom.consoleLogView.textContent = '';
    this._renderBadge();
  }

  _appendLogRow(entry) {
    const view = this.dom.consoleLogView;
    if (!view) return;
    const row = this._makeLogRow(entry);
    view.appendChild(row);
    // 超限时同步移除已从数组丢弃的行，保持 DOM 与数据一致
    while (view.childElementCount > LOG_LIMIT + 1) {
      view.removeChild(view.firstElementChild);
    }
  }

  _makeLogRow(entry) {
    const meta = LEVELS[entry.level] || LEVELS.info;
    const row = document.createElement('div');
    row.className = `log-row ${meta.cls}`;

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = formatTime(entry.at);

    const lv = document.createElement('span');
    lv.className = 'log-level';
    lv.textContent = meta.label;

    const text = document.createElement('span');
    text.className = 'log-text';
    text.textContent = entry.count > 1 ? `${entry.text}  ×${entry.count}` : entry.text;
    // 长消息折行而不是横向撑开，否则一条长错误会把整个面板推成横向滚动
    text.style.whiteSpace = 'pre-wrap';

    row.append(time, lv, text);
    return row;
  }

  _renderLogRow(entry, isUpdate) {
    if (!isUpdate) return this._appendLogRow(entry);
    const view = this.dom.consoleLogView;
    if (!view || !view.lastElementChild) return this._appendLogRow(entry);
    const replacement = this._makeLogRow(entry);
    view.replaceChild(replacement, view.lastElementChild);
  }

  _scrollToEnd() {
    const view = this.dom.consoleLogView;
    if (view) view.scrollTop = view.scrollHeight;
  }

  _renderBadge() {
    const badge = this.dom.consoleBadge;
    if (!badge) return;
    if (this._unread > 0) {
      badge.textContent = this._unread > 99 ? '99+' : String(this._unread);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  /* ---------------- 处理菜单 ---------------- */

  /**
   * 用处理器清单填充下拉菜单。
   *
   * 由 App 在文档切换时调用一次 —— 可用处理器取决于当前语言
   * （JSON 有格式化、Markdown 有转 HTML，Go 只有文本统计）。
   *
   * @param {Array<{id:string,label:string,hint:string}>} processors
   * @param {(id:string)=>void} onPick
   */
  setProcessors(processors, onPick) {
    this._processors = processors || [];
    this._onPickProcessor = onPick;
    const menu = this.dom.consoleProcessMenu;
    const btn = this.dom.consoleProcess;
    if (!menu || !btn) return;

    menu.textContent = '';
    if (!this._processors.length) {
      const empty = document.createElement('div');
      empty.className = 'menu-item is-disabled';
      empty.textContent = '当前语言没有可用处理器';
      menu.appendChild(empty);
      btn.disabled = true;
      btn.title = '当前语言没有可用处理器';
      return;
    }

    btn.disabled = false;
    btn.title = `对当前文档做处理（${this._processors.length} 项）`;
    for (const p of this._processors) {
      const item = document.createElement('button');
      item.className = 'menu-item';
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.dataset.processorId = p.id;
      item.textContent = p.label;
      if (p.hint) {
        const hint = document.createElement('span');
        hint.className = 'menu-hint';
        hint.textContent = p.hint;
        item.appendChild(hint);
      }
      item.addEventListener('click', () => {
        this.closeProcessMenu();
        this._onPickProcessor?.(p.id);
      });
      menu.appendChild(item);
    }
  }

  get processMenuOpen() {
    return !!this._processMenuOpen;
  }

  toggleProcessMenu() {
    if (this._processMenuOpen) this.closeProcessMenu();
    else this.openProcessMenu();
  }

  /**
   * 打开菜单并定位到按钮左下方。
   *
   * 用 position:fixed + getBoundingClientRect：
   * 面板本身在 flex 容器里且有 overflow，absolute 定位会被裁掉。
   */
  openProcessMenu() {
    const menu = this.dom.consoleProcessMenu;
    const btn = this.dom.consoleProcess;
    if (!menu || !btn) return;
    menu.hidden = false;
    this._processMenuOpen = true;
    btn.setAttribute('aria-expanded', 'true');

    const r = btn.getBoundingClientRect();
    // 向上弹还是向下弹：底部空间不够就往上，避免被窗口边缘切掉
    menu.style.visibility = 'hidden';
    const mh = menu.offsetHeight || 200;
    const below = window.innerHeight - r.bottom;
    menu.style.top = below < mh + 8 ? `${Math.max(4, r.top - mh - 4)}px` : `${r.bottom + 4}px`;
    menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - 210))}px`;
    menu.style.visibility = '';
  }

  closeProcessMenu() {
    const menu = this.dom.consoleProcessMenu;
    if (menu) menu.hidden = true;
    this._processMenuOpen = false;
    this.dom.consoleProcess?.setAttribute('aria-expanded', 'false');
  }

  /* ---------------- 运行输出 ---------------- */

  /**
   * 清空运行输出视图，准备新一轮执行。
   *
   * 与 showOutput 的区别：这里不清日志。执行代码时日志要保留上下文
   * （上一次跑了什么、报了什么），只有输出区重置。
   */
  beginRun(command) {
    this._output = '';
    this._runStartAt = Date.now();
    this.toggle(true, 'output');
    const body = this.dom.consoleOutputBody;
    if (body) {
      body.hidden = false;
      body.textContent = '';
      body.classList.remove('is-error');
    }
    if (this.dom.consoleOutputEmpty) this.dom.consoleOutputEmpty.hidden = true;
    if (this.dom.consoleTabOutput) this.dom.consoleTabOutput.textContent = '输出';
    this._appendRunMeta(`$ ${command}`, 'run-cmd');
  }

  /** 追加一行运行输出（stdout/stderr/系统提示） */
  appendRun(text, cls = 'run-out') {
    const body = this.dom.consoleOutputBody;
    if (!body) return;
    const line = document.createElement('span');
    line.className = `run-line ${cls}`;
    line.textContent = text;
    body.appendChild(line);
    // 输出区初始是 hidden（等 showOutput），执行时必须强制显示
    body.hidden = false;
    if (this.dom.consoleOutputEmpty) this.dom.consoleOutputEmpty.hidden = true;
    body.scrollTop = body.scrollHeight;
  }

  _appendRunMeta(text, cls) {
    this.appendRun(text, cls);
  }

  /**
   * 结束一次执行，写退出状态。
   *
   * @param {{exitCode:number, durationMs:number, timedOut:boolean, truncated:boolean}} res
   */
  endRun(res) {
    const parts = [];
    if (res.timedOut) parts.push('⏱ 超时已终止');
    else if (res.exitCode === 0) parts.push('✓ 退出码 0');
    else parts.push(`✗ 退出码 ${res.exitCode}`);
    if (typeof res.durationMs === 'number') {
      parts.push(res.durationMs < 1000
        ? `${res.durationMs} ms`
        : `${(res.durationMs / 1000).toFixed(2)} s`);
    }
    if (res.truncated) parts.push('⚠ 输出已截断');
    this.appendRun(parts.join(' · '),
      res.timedOut || res.exitCode !== 0 ? 'run-fail' : 'run-done');
    this.log(`执行结束：${parts.join(' · ')}`,
      res.timedOut || res.exitCode !== 0 ? 'warn' : 'ok');
  }

  /**
   * 展示一段处理结果（非执行类：格式化、统计等）。
   * @param {string} text 结果正文
   * @param {{label?:string, error?:boolean}} [opts]
   */
  showOutput(text, opts = {}) {
    this._output = String(text ?? '');
    const { label = '输出', error = false } = opts;

    this.toggle(true, 'output');
    if (this.dom.consoleOutputEmpty) this.dom.consoleOutputEmpty.hidden = !!this._output;
    const body = this.dom.consoleOutputBody;
    if (body) {
      body.hidden = !this._output;
      body.textContent = this._output;
      body.classList.toggle('is-error', !!error);
    }
    // 结果为空也要给个说法，否则用户以为按钮坏了
    if (!this._output && this.dom.consoleOutputEmpty) {
      this.dom.consoleOutputEmpty.textContent = `${label}：没有内容`;
    }
    this.dom.consoleTabOutput && (this.dom.consoleTabOutput.textContent = label);
    if (error) this.error(`${label} 失败`);
    else this.ok(`${label} 完成（${this._output.length} 字符）`);
  }

  get outputText() {
    return this._output;
  }

  /* ---------------- 事件 ---------------- */

  _wire() {
    const d = this.dom;

    d.consoleTabLog?.addEventListener('click', () => this.setTab('log'));
    d.consoleTabOutput?.addEventListener('click', () => this.setTab('output'));
    d.consoleClear?.addEventListener('click', () => this.clearLog());

    // 运行 / 停止 / 清空输出：委托给 App，控制台只管展示
    d.consoleRun?.addEventListener('click', () => this.deps.onRun?.());
    d.consoleStop?.addEventListener('click', () => this.deps.onStop?.());
    d.consoleClearOut?.addEventListener('click', () => {
      const body = this.dom.consoleOutputBody;
      if (body) {
        body.textContent = '';
        body.hidden = true;
        body.classList.remove('is-error');
      }
      this._output = '';
      if (this.dom.consoleOutputEmpty) {
        this.dom.consoleOutputEmpty.hidden = false;
        this.dom.consoleOutputEmpty.textContent = '点「运行」执行当前文件，输出显示在这里。';
      }
    });

    d.consoleCopy?.addEventListener('click', async () => {
      if (!this._output) {
        this.deps.notify?.('没有可复制的输出');
        return;
      }
      try {
        await navigator.clipboard.writeText(this._output);
        this.deps.notify?.('输出已复制');
      } catch {
        // 剪贴板被拒时退回选中文本，让用户手按 Ctrl+C
        const body = d.consoleOutputBody;
        if (body && window.getSelection) {
          const range = document.createRange();
          range.selectNodeContents(body);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          this.deps.notify?.('已选中输出，按 Ctrl+C 复制');
        } else {
          this.deps.notify?.('复制失败');
        }
      }
    });

    d.consoleClose?.addEventListener('click', () => this.toggle(false));

    // 「处理」下拉：按钮开合 + 点击外部关闭 + Esc 关闭
    d.consoleProcess?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleProcessMenu();
    });
    // 捕获阶段监听，确保菜单外的任何点击都能关掉它。
    // 挂 document 而不是面板：菜单用 position:fixed 逃出了面板容器，
    // 在面板内监听会漏掉点击页面其它区域的场景。
    this._onDocClick = (e) => {
      if (!this._processMenuOpen) return;
      const menu = this.dom.consoleProcessMenu;
      const btn = this.dom.consoleProcess;
      if (menu && menu.contains(e.target)) return;
      if (btn && btn.contains(e.target)) return;
      this.closeProcessMenu();
    };
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', this._onDocClick, true);
    }

    // Esc 关闭：只在面板打开且焦点在面板内时处理，
    // 否则会和编辑器的 Esc（清选区/清查找）抢事件
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this._open) {
        // 菜单开着时 Esc 先关菜单，再按一次才关面板 ——
        // 一次 Esc 同时干掉两层会让用户失去"我刚才在哪"的上下文
        if (this._processMenuOpen) {
          e.stopPropagation();
          this.closeProcessMenu();
          return;
        }
        e.stopPropagation();
        this.toggle(false);
      }
    });
  }
}

/** 时间戳 → HH:MM:SS */
function formatTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
