/**
 * 检查"替换全部"在 model 层的代价。
 *
 * 替换文本算完之后走 model.setValue()，那是一次 (0, len, newText) 的编辑：
 * applyEdit 会把整个 piece 列表重建一遍，并把新文本整串塞进 add 缓冲区。
 * 对大文件来说，这意味着替换完成后每个 piece 都指向一个巨大的 add 串。
 *
 * 疑问：这是不是比"多次小 edit"更慢？还是相反？
 * 不猜，两个都测。
 */

import { TextModel } from '../src/core/text-model.js';
import { replaceAll } from '../src/lang/find-replace.js';

function ms(fn) {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

const line = 'const someVariableName = compute(alpha, beta); // 中文注释\n';
for (const repeat of [500, 5000, 20000]) {
  const doc = line.repeat(repeat);
  const m = new TextModel(doc);

  // A: 现在的方式 —— 算好整串后 setValue
  const tA = ms(() => {
    const res = replaceAll(m.getValue(), 'alpha', 'OMEGA');
    m.setValue(res.text);
  });

  // B: 替换完后有没有立刻走一次 getValue（视图/诊断/预览都会）
  const tFollow = ms(() => m.getValue());

  // C: 替换后继续编辑一次（最真实：用户接着敲字）
  const tEditAfter = ms(() => m.edit(m.length, 0, 'z'));

  console.log(
    `${String(repeat).padStart(6)} 行  setValue 全量替换 ${tA.toFixed(2).padStart(7)} ms` +
    `  随后 getValue ${tFollow.toFixed(2).padStart(6)} ms` +
    `  再编辑一次 ${tEditAfter.toFixed(2).padStart(6)} ms`
  );
}

console.log('\n关注点：setValue 之后 getValue 若明显变慢，');
console.log('说明 _compact 之后 add 串与 original 串分离，缓存每次都要重拼。');
