/**
 * FindPanel 接线验证（不引入任何依赖）。
 *
 * 目的：语法检查只证明"能解析"，证明不了"按钮真的连上了 handler"。
 * 这份用手写的 DOM 桩把一个面板实例跑起来，模拟真实交互序列，
 * 断言最终写进 model 的文本。
 *
 * 桩不追求模拟浏览器，只实现 FindPanel 实际用到的那些方法。
 * 漏掉哪个会在运行时报 "not a function" ——本身就是一种检查。
 */

import { FindPanel } from '../src/app/find-panel.js';
import { TextModel } from '../src/core/text-model.js';

let passed = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) passed++;
  else failures.push({ name, detail });
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

/** 最小元素桩：只要有 value / hidden / addEventListener / setAttribute */
function makeEl() {
  const listeners = new Map();
  return {
    value: '',
    hidden: true,
    textContent: '',
    attrs: {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fire(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...ev });
    },
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    focus() {},
    select() {},
  };
}

function makeDom() {
  return {
    findBar: makeEl(),
    findInput: makeEl(),
    findCount: makeEl(),
    findPrev: makeEl(),
    findNext: makeEl(),
    findCase: makeEl(),
    findWord: makeEl(),
    findClose: makeEl(),
    replaceInput: makeEl(),
    replaceOne: makeEl(),
    replaceAll: makeEl(),
  };
}

/** 视图桩：记录收到的命中区间，cursor 固定在第 1 行 */
function makeView() {
  return {
    cursor: { line: 1, column: 1 },
    lastRanges: null,
    setCursor() {},
    afterEdit() {},
    setFindHighlightRanges(m) {
      this.lastRanges = m;
    },
    clearFindHighlight() {
      this.lastRanges = null;
    },
  };
}

function makePanel(text) {
  const dom = makeDom();
  const model = new TextModel(text);
  const view = makeView();
  const notices = [];
  const panel = new FindPanel(dom, {
    getModel: () => model,
    getView: () => view,
    notify: (m) => notices.push(m),
    onAfterEdit: () => view.afterEdit(),
  });
  return { panel, dom, model, view, notices };
}

/* ---------- 1. 打开 / 关闭 ---------- */

{
  const { panel, dom, view } = makePanel('alpha beta alpha');
  eq('初始为关闭', panel.isOpen, false);

  panel.open();
  eq('打开后 isOpen 为真', panel.isOpen, true);
  eq('打开后浮层可见', dom.findBar.hidden, false);

  panel.close();
  eq('关闭后浮层隐藏', dom.findBar.hidden, true);
  eq('关闭后清掉高亮', view.lastRanges, null);
}

/* ---------- 2. 输入即算命中并高亮 ---------- */

{
  const { panel, dom, view } = makePanel('alpha beta alpha gamma');
  panel.open();
  dom.findInput.value = 'alpha';
  dom.findInput.fire('input');

  eq('命中数显示', dom.findCount.textContent.includes('2'), true);
  ok('把区间交给视图高亮', Array.isArray(view.lastRanges) && view.lastRanges.length === 2);
}

/* ---------- 3. 替换全部 ---------- */

{
  const { panel, dom, model, notices, view } = makePanel('foo bar foo baz foo');
  panel.open();
  dom.findInput.value = 'foo';
  dom.findInput.fire('input');
  dom.replaceInput.value = 'X';

  dom.replaceAll.fire('click');

  eq('全部替换后的文本', model.getValue(), 'X bar X baz X');
  ok('状态栏报告替换处数', notices.some((n) => n.includes('3')), JSON.stringify(notices));
  ok('替换后重算高亮为空', Array.isArray(view.lastRanges) === false || view.lastRanges.length === 0);

  // 关键：替换必须可一次撤销
  model.undo();
  eq('一次撤销即回到替换前', model.getValue(), 'foo bar foo baz foo');
}

/* ---------- 4. 单处替换 ---------- */

{
  const { panel, dom, model, notices } = makePanel('cat cat cat');
  panel.open();
  dom.findInput.value = 'cat';
  dom.findInput.fire('input');
  dom.replaceInput.value = 'dog';

  dom.replaceOne.fire('click');

  eq('单次只换一处', model.getValue(), 'dog cat cat');
  ok('报告替换 1 处', notices.some((n) => n.includes('1')));
}

/* ---------- 5. 区分大小写开关 ---------- */

{
  const { panel, dom, model } = makePanel('Foo foo');
  panel.open();
  dom.findInput.value = 'foo';
  dom.findInput.fire('input');
  dom.replaceInput.value = 'x';

  // 默认忽略大小写 → 两处都换
  dom.replaceAll.fire('click');
  eq('忽略大小写换两处', model.getValue(), 'x x');
}

{
  const { panel, dom, model } = makePanel('Foo foo');
  panel.open();
  dom.findCase.fire('click'); // 打开区分大小写
  dom.findInput.value = 'foo';
  dom.findInput.fire('input');
  dom.replaceInput.value = 'x';

  dom.replaceAll.fire('click');
  eq('区分大小写只换精确匹配', model.getValue(), 'Foo x');
}

/* ---------- 6. 整词开关 ---------- */

{
  const { panel, dom, model } = makePanel('cat category cat');
  panel.open();
  dom.findWord.fire('click');
  dom.findInput.value = 'cat';
  dom.findInput.fire('input');
  dom.replaceInput.value = 'dog';

  dom.replaceAll.fire('click');
  eq('整词只换独立词', model.getValue(), 'dog category dog');
}

/* ---------- 7. 文档变更后命中列表要跟上 ---------- */

{
  const { panel, dom, model, view } = makePanel('aaa');
  panel.open();
  dom.findInput.value = 'a';
  dom.findInput.fire('input');
  eq('初始 3 处', view.lastRanges.length, 3);

  // 模拟外部改动（如格式化）
  model.setValue('a');
  panel.onDocumentChanged();
  eq('文档变更后重算为 1 处', view.lastRanges.length, 1);
}

/* ---------- 8. 空查找词不得替换 ---------- */

{
  const { panel, dom, model, notices } = makePanel('abc');
  panel.open();
  dom.findInput.value = '';
  dom.replaceInput.value = 'X';
  dom.replaceAll.fire('click');
  eq('空查找词不改变文本', model.getValue(), 'abc');
  ok('无命中时有提示', notices.length > 0);
}

/* ---------- 汇总 ---------- */

console.log(`\n${'='.repeat(52)}`);
console.log(`FindPanel 接线验证：通过 ${passed} / ${passed + failures.length}`);
console.log('='.repeat(52));

if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) {
    console.log(`  ✗ ${f.name}`);
    if (f.detail) console.log(`    ${f.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
