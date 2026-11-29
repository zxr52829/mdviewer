/**
 * 核心路径性能测量。
 *
 * 目的：在动任何优化之前先有数。没测过就说"这里可能慢"，是猜测不是判断。
 * 这个项目已经因为"猜"栽过一次（224 条测试全绿但真实源码全错），
 * 性能判断同理——猜错方向会把快的改慢。
 *
 * 用法：node bench/core-bench.mjs
 */

import { TextModel } from '../src/core/text-model.js';
import { findAllMatches } from '../src/view/find-highlight.js';
import { replaceAll } from '../src/lang/find-replace.js';

function ms(fn) {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}
const r = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n;

/** 造一份有代表性的文档：真实标识符 + 中文注释 */
function makeDoc(repeat) {
  const line = 'const someVariableName = compute(alpha, beta); // 中文注释也加进来\n';
  return line.repeat(repeat);
}

const results = [];
function report(name, value, unit) {
  results.push({ name, value, unit });
  console.log(`${name.padEnd(28)} ${String(r(value)).padStart(9)} ${unit}`);
}

for (const [label, repeat] of [['小 (500 行)', 500], ['中 (5000 行)', 5000], ['大 (20000 行)', 20000]]) {
  const doc = makeDoc(repeat);
  console.log(`\n=== ${label} — ${doc.length} 字符 ===`);

  const tInit = ms(() => new TextModel(doc));
  report('建模型', tInit, 'ms');

  const m = new TextModel(doc);
  const tLines = ms(() => m.getLineCount());
  report('建行索引（首次）', tLines, 'ms');

  // 单次按键：这是最热的路径，每敲一个字符都走
  const end = doc.length;
  const N = 200;
  const tType = ms(() => {
    for (let i = 0; i < N; i++) m.edit(end + i, 0, 'x');
  });
  report('单次插入', tType / N, 'ms/键');

  // getValue 命中版本缓存的情形
  const tGet = ms(() => {
    for (let i = 0; i < N; i++) m.getValue();
  });
  report('getValue（命中缓存）', tGet / N, 'ms/次');

  // 偏移 ↔ 行列：诊断、选区、光标恢复全依赖它
  const tPos = ms(() => {
    for (let i = 0; i < N; i++) m.offsetToPosition(Math.floor(doc.length / 2));
  });
  report('offsetToPosition', tPos / N, 'ms/次');

  // 查找：每输入一个字符都要重算
  const tFind = ms(() => findAllMatches(m.getValue(), 'someVariableName'));
  report('查找（全文）', tFind, 'ms/次');

  // 替换全部
  const tRep = ms(() => replaceAll(m.getValue(), 'alpha', 'OMEGA'));
  report('替换全部（全文）', tRep, 'ms/次');
}

// 碎片压缩路径：连续在中间插入，触发 _compact
{
  console.log('\n=== 碎片压力：中间插入 3000 次 ===');
  const m = new TextModel(makeDoc(500));
  const mid = Math.floor(m.length / 2);
  const t = ms(() => {
    for (let i = 0; i < 3000; i++) m.edit(mid, 0, 'y');
  });
  report('3000 次中间插入', t, 'ms');
  report('平均', t / 3000, 'ms/次');
}

console.log('\n' + '='.repeat(48));
console.log('说明：单次插入含 applyEdit 全流程（重建 piece 列表 + 递增版本）。');
console.log('真正影响手感的是这一行——超过 16ms 就会掉帧。');
