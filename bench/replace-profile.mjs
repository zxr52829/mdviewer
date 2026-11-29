/**
 * 替换全部的瓶颈记录（已修复，保留为回归证据）。
 *
 * 历史：replaceAll 曾用"从后往前逐个 substring 拼接"实现，
 * 复杂度 O(命中数 × 全文长度)。2000 处命中 × 27 万字符 = 5.4 亿次字符复制。
 *
 * 实测（修复前，5000 行文档 / 2000 处命中）：
 *   findAllMatches        1.72 ms
 *   反向 substring 拼接    643.57 ms   ← 占总耗时 101.8%
 *   单次 parts.join         0.63 ms
 *   replaceAll 合计        632.38 ms
 *
 * 修复：改为单次扫描收集片段 + parts.join，复杂度 O(长度 + 命中数)。
 * 修复后 replaceAll 约 1.5 ms，快约 400 倍，行为完全等价（338 条测试全过）。
 *
 * 这份脚本现在做两件事：
 *   1. 复现"反向拼接"这一错误写法，证明它确实慢（作为反面对照）
 *   2. 测当前实现的真实耗时
 * 数字差距本身就是结论，不需要额外解释。
 */

import { findAllMatches } from '../src/view/find-highlight.js';
import { replaceAll } from '../src/lang/find-replace.js';

function ms(fn) {
  const t = process.hrtime.bigint();
  const v = fn();
  return [Number(process.hrtime.bigint() - t) / 1e6, v];
}
const r = (v) => v.toFixed(2);

const line = 'const someVariableName = compute(alpha, beta); // 中文注释\n';
const doc = line.repeat(5000);

console.log(`文档 ${doc.length} 字符，命中上限 2000\n`);

const [tFind, matches] = ms(() => findAllMatches(doc, 'alpha'));
console.log(`findAllMatches          ${r(tFind).padStart(8)} ms  (${matches.length} 处命中)`);

// --- 反面对照：已被淘汰的写法，保留是为了让"为什么不能这么写"有实证 ---
const [tSlow] = ms(() => {
  let out = doc;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    out = out.substring(0, m.start) + 'OMEGA' + out.substring(m.end);
  }
  return out;
});
console.log(`[旧写法] 反向拼接        ${r(tSlow).padStart(8)} ms   ← 已淘汰`);

// --- 当前实现 ---
const [tNow] = ms(() => replaceAll(doc, 'alpha', 'OMEGA'));
console.log(`[现行]   replaceAll      ${r(tNow).padStart(8)} ms`);

const speedup = tSlow / Math.max(tNow, 0.001);
console.log(`\n差距约 ${speedup.toFixed(0)}x。`);
console.log('若这个倍数掉回个位数，说明有人把单次 join 改回了逐个拼接 ——');
console.log('test/run-tests.js 里的"大文档替换耗时"断言会先失败。');
