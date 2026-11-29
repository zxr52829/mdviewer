// 最小 DOM 模拟：验证 ConsolePanel 的实际行为（不依赖真实浏览器）。
//
// 为什么不用真浏览器：ConsolePanel 的价值全在状态机（累积/合并/上限/未读/
// 视图切换），这些是纯逻辑，与浏览器渲染无关。用一个 40 行的最小 DOM
// 就能覆盖，比拉 Electron 快几千倍，且能在 CI 里跑。
//
// 为什么要测它：日志面板最容易出的问题是「看起来在跑，实际已经丢了消息」
// —— 上限截断不记账、DOM 与数据不同步、同消息刷屏挤掉上下文。
// 这些肉眼很难发现，必须断言。

// 静音 console 镜像（ConsolePanel 会把每条日志也写进 devtools）
const realLog = console.log, realWarn = console.warn, realErr = console.error;
const silence = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const restore = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };

class El {
  constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this._text='';this.hidden=false;
    this.classList={_s:new Set(),add(c){this._s.add(c)},remove(c){this._s.delete(c)},toggle(c,v){v?this._s.add(c):this._s.delete(c)},contains(c){return this._s.has(c)}};
    this.attributes={};this.style={};this.dataset={};this._listeners={};this.parentNode=null;}
  appendChild(c){c.parentNode=this;this.children.push(c);return c}
  append(...cs){cs.forEach(c=>this.appendChild(c))}
  removeChild(c){const i=this.children.indexOf(c);if(i>=0)this.children.splice(i,1);return c}
  replaceChild(n,o){const i=this.children.indexOf(o);if(i>=0)this.children[i]=n;n.parentNode=this;return o}
  remove(){if(this.parentNode)this.parentNode.removeChild(this)}
  set textContent(v){this._text=String(v);this.children=[]}
  get textContent(){return this._text + this.children.map(c=>c.textContent).join('')}
  get firstElementChild(){return this.children[0]||null}
  get lastElementChild(){return this.children[this.children.length-1]||null}
  get childElementCount(){return this.children.length}
  setAttribute(k,v){this.attributes[k]=v}
  getAttribute(k){return this.attributes[k]}
  addEventListener(t,f){(this._listeners[t]=this._listeners[t]||[]).push(f)}
  fire(t,e={}){(this._listeners[t]||[]).forEach(f=>f(e))}
  get scrollHeight(){return 0}
  set scrollTop(v){}
}
globalThis.document={createElement:t=>new El(t)};
globalThis.window={getSelection:null};

const { ConsolePanel } = await import('../src/app/console-panel.js');

const el = ()=>new El();
const dom = {
  consoleLogView: el(), consoleBadge: el(),
  consoleTabLog: el('button'), consoleTabOutput: el('button'),
  consoleActionsLog: el(), consoleActionsOutput: el(),
  consoleClear: el('button'), consoleCopy: el('button'),
  consoleInsert: el('button'), consoleReplaceDoc: el('button'),
  consoleClose: el('button'),
  consoleOutputView: el(), consoleOutputEmpty: el(), consoleOutputBody: el('pre'),
};
silence();  // 压测会产生数百条日志，静音后再跑
const root = el('section');
let toggled = 0;
const c = new ConsolePanel(root, dom, { onToggle: ()=>toggled++, notify:()=>{} });

const results = [];
const T = (name, cond, extra='') => results.push({name, ok:!!cond, extra});

T('初始隐藏', root.hidden === false || root.hidden === undefined);
c.log('第一条消息', 'info');
c.log('第二条消息', 'ok');
T('日志累积两条', c.entries.length === 2, `实际 ${c.entries.length}`);
T('DOM 行数与数据一致', dom.consoleLogView.children.length === 2);

// 连续相同消息合并
c.log('重复消息', 'warn');
c.log('重复消息', 'warn');
c.log('重复消息', 'warn');
T('连续相同消息合并为一条', c.entries.length === 3, `实际 ${c.entries.length}`);
T('合并计数正确', c.entries[2].count === 3, `实际 ${c.entries[2].count}`);
T('合并行显示 ×3', dom.consoleLogView.lastElementChild.textContent.includes('×3'),
   dom.consoleLogView.lastElementChild.textContent);

// 未读徽标
T('未读徽标显示', dom.consoleBadge.hidden === false && dom.consoleBadge.textContent !== '');

// 展开
c.toggle(true, 'output');
T('展开后面板可见', root.hidden === false);
T('onToggle 被调用', toggled > 0, `实际 ${toggled}`);
T('未读徽标清空', dom.consoleBadge.hidden === true);

// 输出展示
c.showOutput('处理结果内容', { label: '测试输出' });
T('输出写入 body', dom.consoleOutputBody.textContent === '处理结果内容');
T('输出可见', dom.consoleOutputBody.hidden === false);
T('空态隐藏', dom.consoleOutputEmpty.hidden === true);
T('outputText 可取回', c.outputText === '处理结果内容');

// 空输出
c.showOutput('', { label: '空输出' });
T('空输出时 body 隐藏', dom.consoleOutputBody.hidden === true);
T('空输出时给说法', dom.consoleOutputEmpty.textContent.includes('没有内容'),
   dom.consoleOutputEmpty.textContent);

// 上限截断
for (let i=0;i<600;i++) c.log('压测消息 '+i, 'info');
T('日志不超过上限', c.entries.length === 500, `实际 ${c.entries.length}`);
T('记录了丢弃数', c.droppedCount > 0, `丢弃 ${c.droppedCount}`);
T('DOM 行数不失控', dom.consoleLogView.children.length <= 501, `实际 ${dom.consoleLogView.children.length}`);

// 清空
c.clearLog();
T('清空后数据为空', c.entries.length === 0);
T('清空后 DOM 为空', dom.consoleLogView.children.length === 0);

// tab 切换
c.setTab('output');
T('切到输出', c.tab === 'output' && dom.consoleOutputView.hidden === false && dom.consoleLogView.hidden === true);
c.setTab('log');
T('切回日志', c.tab === 'log' && dom.consoleLogView.hidden === false);

// 级别方法
c.ok('ok 消息'); c.warn('warn 消息'); c.error('error 消息');
T('三个级别都能写入', c.entries.length === 3);
T('error 级别正确', c.entries[2].level === 'error');

// ---- 执行流：beginRun / appendRun / endRun ----
{
  const c2 = new ConsolePanel(el('section'), {
    consoleLogView: el(), consoleBadge: el(),
    consoleTabLog: el('button'), consoleTabOutput: el('button'),
    consoleActionsLog: el(), consoleActionsOutput: el(),
    consoleClear: el('button'), consoleCopy: el('button'),
    consoleClose: el('button'), consoleRun: el('button'), consoleStop: el('button'),
    consoleClearOut: el('button'),
    consoleOutputView: el(), consoleOutputEmpty: el(), consoleOutputBody: el('pre'),
  }, {});
  T('执行流测试用独立面板', c2.entries.length === 0);

  c2.beginRun('Python untitled.py');
  T('beginRun 展开面板', c2.isOpen === true);
  T('beginRun 切到输出页', c2.tab === 'output');
  T('beginRun 显示命令行', c2.dom.consoleOutputBody.textContent.includes('Python untitled.py'),
     c2.dom.consoleOutputBody.textContent);
  T('beginRun 清空上一轮输出',
     c2.dom.consoleOutputBody.textContent.split('$').length === 2,
     c2.dom.consoleOutputBody.textContent);

  c2.appendRun('123', 'run-out');
  T('appendRun 追加 stdout', c2.dom.consoleOutputBody.textContent.includes('123'));
  c2.appendRun('Traceback...', 'run-err');
  T('appendRun 追加 stderr', c2.dom.consoleOutputBody.textContent.includes('Traceback'));

  // 成功结束
  const before = c2.entries.length;
  c2.endRun({ exitCode: 0, durationMs: 86, timedOut: false, truncated: false });
  T('endRun 成功写入日志', c2.entries.length === before + 1);
  T('endRun 成功标记 ✓ 退出码 0',
     c2.dom.consoleOutputBody.textContent.includes('退出码 0'),
     c2.dom.consoleOutputBody.textContent);

  // 超时结束
  c2.beginRun('Python loop.py');
  c2.endRun({ exitCode: -1, durationMs: 10004, timedOut: true, truncated: false });
  T('endRun 超时给出明确提示',
     c2.dom.consoleOutputBody.textContent.includes('超时'),
     c2.dom.consoleOutputBody.textContent);

  // 非零退出
  c2.beginRun('Python bad.py');
  c2.endRun({ exitCode: 1, durationMs: 90, timedOut: false, truncated: false });
  T('endRun 非零退出码显示出来',
     c2.dom.consoleOutputBody.textContent.includes('退出码 1'),
     c2.dom.consoleOutputBody.textContent);

  // 截断提示
  c2.beginRun('Python noisy.py');
  c2.endRun({ exitCode: 0, durationMs: 900, timedOut: false, truncated: true });
  T('endRun 截断时提示',
     c2.dom.consoleOutputBody.textContent.includes('截断'),
     c2.dom.consoleOutputBody.textContent);

  // 耗时格式化：毫秒 vs 秒
  c2.beginRun('x');
  c2.endRun({ exitCode: 0, durationMs: 86, timedOut: false, truncated: false });
  T('短耗时显示 ms', c2.dom.consoleOutputBody.textContent.includes('86 ms'),
     c2.dom.consoleOutputBody.textContent);
  c2.beginRun('x');
  c2.endRun({ exitCode: 0, durationMs: 2345, timedOut: false, truncated: false });
  T('长耗时显示秒', c2.dom.consoleOutputBody.textContent.includes('2.35 s'),
     c2.dom.consoleOutputBody.textContent);
}

// ---- 处理菜单 ----
{
  const dom3 = {
    consoleLogView: el(), consoleBadge: el(),
    consoleTabLog: el('button'), consoleTabOutput: el('button'),
    consoleActionsLog: el(), consoleActionsOutput: el(),
    consoleClear: el('button'), consoleCopy: el('button'),
    consoleClose: el('button'), consoleRun: el('button'), consoleStop: el('button'),
    consoleClearOut: el('button'),
    consoleProcess: el('button'), consoleProcessMenu: el(),
    consoleOutputView: el(), consoleOutputEmpty: el(), consoleOutputBody: el('pre'),
  };
  // 菜单定位要用到 getBoundingClientRect，补一个桩
  dom3.consoleProcess.getBoundingClientRect = () => ({ left: 100, right: 160, top: 100, bottom: 122, width: 60, height: 22 });
  dom3.consoleProcessMenu.offsetHeight = 120;

  let picked = null;
  const c3 = new ConsolePanel(el('section'), dom3, {});
  const list = [
    { id: 'json.format', label: 'JSON 格式化', hint: '按 2 空格缩进' },
    { id: 'text.stats', label: '文本统计', hint: '行数/字符' },
  ];
  c3.setProcessors(list, (id) => { picked = id; });

  T('菜单项数量与处理器一致', dom3.consoleProcessMenu.children.length === 2,
     `实际 ${dom3.consoleProcessMenu.children.length}`);
  T('菜单项带 label', dom3.consoleProcessMenu.children[0].textContent.includes('JSON 格式化'),
     dom3.consoleProcessMenu.children[0].textContent);
  T('菜单项带 hint', dom3.consoleProcessMenu.children[0].textContent.includes('按 2 空格缩进'));

  T('初始菜单关闭', c3.processMenuOpen === false);
  c3.openProcessMenu();
  T('openProcessMenu 打开', c3.processMenuOpen === true && dom3.consoleProcessMenu.hidden === false);
  T('打开后 aria-expanded=true', dom3.consoleProcess.getAttribute('aria-expanded') === 'true');
  c3.closeProcessMenu();
  T('closeProcessMenu 关闭', c3.processMenuOpen === false && dom3.consoleProcessMenu.hidden === true);

  // 点击菜单项应回调且自动关闭
  c3.openProcessMenu();
  dom3.consoleProcessMenu.children[0].fire('click');
  T('点菜单项触发回调', picked === 'json.format', `实际 ${picked}`);
  T('点选后菜单自动关闭', c3.processMenuOpen === false);

  // 空清单：菜单给出提示且按钮禁用
  const dom4 = Object.assign({}, dom3, {
    consoleProcess: el('button'), consoleProcessMenu: el(),
  });
  dom4.consoleProcess.getBoundingClientRect = dom3.consoleProcess.getBoundingClientRect;
  const c4 = new ConsolePanel(el('section'), dom4, {});
  c4.setProcessors([], () => {});
  T('空清单时按钮禁用', dom4.consoleProcess.disabled === true);
  T('空清单时给提示', dom4.consoleProcessMenu.textContent.includes('没有可用处理器'),
     dom4.consoleProcessMenu.textContent);
}

restore();  // 断言输出必须可见
let pass=0, fail=0;
for (const r of results) {
  if (r.ok) { pass++; console.log(`  ✓ ${r.name}`); }
  else { fail++; console.log(`  ✗ ${r.name}  ${r.extra}`); }
}
console.log(`\n通过 ${pass} / ${pass+fail}`);
process.exitCode = fail ? 1 : 0;
