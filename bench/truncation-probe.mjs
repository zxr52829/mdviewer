/**
 * 检查 truncated 探测的代价，以及能不能免掉第二次全文扫描。
 *
 * 现状：命中数 >= limit 时再调一次 findAllMatches（limit+1），
 * 完整重扫一遍全文来区分"恰好这么多"和"被截断"。
 * 在 2000 处命中的大文件上这是双份成本。
 *
 * 能否免掉：findAllMatches 到 limit 就 break，不告诉调用方后面还有没有。
 * 让它多返回一个"是否还有更多"的标记，就不需要重扫。
 * 但那是改 findAllMatches 的签名——它被 5 处调用，不能随手改。
 *
 * 这份测量决定：省下的时间值不值得动那个签名。
 */

import { findAllMatches } from '../src/view/find-highlight.js';

function ms(fn) {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

const line = 'const someVariableName = compute(alpha, beta); // 中文注释\n';
for (const repeat of [500, 5000, 20000]) {
  const doc = line.repeat(repeat);
  const single = ms(() => findAllMatches(doc, 'alpha'));
  const double = ms(() => {
    findAllMatches(doc, 'alpha');
    findAllMatches(doc, 'alpha', { limit: 2001 });
  });
  console.log(
    `${String(repeat).padStart(6)} 行  单次 ${single.toFixed(2).padStart(6)} ms` +
    `  双次 ${double.toFixed(2).padStart(6)} ms` +
    `  多花 ${(double - single).toFixed(2).padStart(6)} ms`
  );
}

console.log('\n结论：省掉重扫能省的时间 = 上表"多花"那一列。');
console.log('若只有几 ms，改 findAllMatches 签名不划算：');
console.log('它被 5 处调用，改签名的风险远大于这点收益。');
