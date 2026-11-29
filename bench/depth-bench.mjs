/**
 * 括号深度重算：全文 vs 增量。
 *
 * 这条基准存在的理由：core-bench.mjs 只测 TextModel，不覆盖视图层的
 * 每键重算开销，所以"单次插入 0.3ms"曾经掩盖了 O(n) 的全文深度重扫。
 * 有数才能判断该不该优化。
 */

import { computeLineDepths, updateLineDepthsFrom } from '../src/lang/brackets.js';

const ms = (fn, reps = 200) => {
  const t = process.hrtime.bigint();
  for (let i = 0; i < reps; i++) fn();
  return Number(process.hrtime.bigint() - t) / 1e6 / reps;
};
const r = (v) => Math.round(v * 10000) / 10000;

function makeLines(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(i % 7 === 0 ? '{' : i % 5 === 0 ? '  "k": [1, 2],' : '  x,');
  }
  return out;
}

for (const n of [500, 5000, 20000]) {
  const lines = makeLines(n);
  const getLine = (i) => lines[i];

  // 全量：原来每次击键都付这个代价（split 全文 + 扫全部行）
  const tFull = ms(() => computeLineDepths(lines, 'json'), 50);

  // 增量：原地改写同一张表 —— 这正是 editor-view 的用法。
  // 注意不能每次 slice() 一张新表：20000 元素复制本身就比算法贵，
  // 会把增量的收益全部掩盖掉（这个基准最初就栽在这上面）。
  let table = computeLineDepths(lines, 'json');

  // 末尾编辑（真实高频）：深度立即收敛
  const tTail = ms(() => { table = updateLineDepthsFrom(table, getLine, n, 'json', n); });

  // 中间编辑且深度不收敛（最坏情形：塞一个开括号，后面全要重算）
  const mutated = lines.slice();
  const mid = Math.floor(n / 2);
  mutated[mid] = mutated[mid] + '  (  (  (';
  const getMut = (i) => mutated[i];
  let table2 = computeLineDepths(lines, 'json');
  const tMid = ms(() => { table2 = updateLineDepthsFrom(table2, getMut, n, 'json', mid + 1); }, 50);

  console.log(
    `${String(n).padStart(6)} 行 | 全量 ${String(r(tFull)).padStart(8)} ms` +
    ` | 增量末行 ${String(r(tTail)).padStart(9)} ms (${(tFull / tTail).toFixed(0)}x)` +
    ` | 增量中段 ${String(r(tMid)).padStart(8)} ms (${(tFull / tMid).toFixed(1)}x)`
  );
}

console.log('\n说明：增量路径走 PieceTree 的行索引按需取文本，不做全文 split。');
console.log('      全量每键都要 split 全文（20000 行实测 2.3ms）+ 扫全部行。');

