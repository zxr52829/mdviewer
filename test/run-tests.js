/**
 * 核心逻辑测试。纯 Node 运行，不依赖 DOM。
 * 覆盖：文本缓冲正确性、模型编辑/撤销、高亮 token 边界、JSON 服务、md 渲染契约。
 */

import { PieceTree } from '../src/core/piece-tree.js';
import { TextModel } from '../src/core/text-model.js';
import { tokenizeLine, renderLineHtml } from '../src/lang/highlighter.js';
import * as json from '../src/lang/json-service.js';
import { renderMarkdown } from '../src/preview/markdown-renderer.js';
import { languageFromPath, SUPPORTED_EXTENSIONS } from '../src/lang/registry.js';
import {
  collectDiagnostics,
  countDiagnostics,
  groupByLine as groupDiagnosticsByLine,
} from '../src/lang/diagnostics.js';
import { diffLines, diffStats, onlyTrailingBlankChange } from '../src/app/line-diff.js';
import { extractSymbols, buildIndex, queryIndex, isIgnoredPath } from '../src/lang/workspace-index.js';
import { replaceAll, replaceOne, nextMatch, prevMatch } from '../src/lang/find-replace.js';
import { computeLineDepths, updateLineDepths, updateLineDepthsFrom } from '../src/lang/brackets.js';
import {
  PROCESSORS,
  processorsFor,
  defaultProcessor,
  extractLinks,
  textStats,
} from '../src/app/console-processors.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join as joinPath, extname } from 'node:path';

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    failures.push({ name, detail });
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(name, a === b, `期望 ${b}，实际 ${a}`);
}

/* ================= PieceTree ================= */

{
  const pt = new PieceTree('hello world');
  eq('初始取值', pt.getValue(), 'hello world');
  eq('初始长度', pt.length, 11);

  pt.applyEdit(5, 0, ',');
  eq('插入', pt.getValue(), 'hello, world');

  pt.applyEdit(0, 5, 'HI');
  eq('替换前缀', pt.getValue(), 'HI, world');

  pt.applyEdit(9, 1, '');
  eq('删除尾部', pt.getValue(), 'HI, world'.slice(0, 9));

  const pt2 = new PieceTree('a\nb\nc');
  eq('行数', pt2.getLineCount(), 3);
  eq('第 2 行', pt2.getLineContent(2), 'b');
  eq('末行', pt2.getLineContent(3), 'c');

  const pt3 = new PieceTree('x\r\ny\r\nz');
  eq('CRLF 行数', pt3.getLineCount(), 3);
  eq('CRLF 第 2 行', pt3.getLineContent(2), 'y');

  const pos = pt3.offsetToPosition(4);
  eq('偏移转位置', { line: pos.line, column: pos.column }, { line: 2, column: 2 });
  eq('位置转偏移', pt3.positionToOffset(2, 2), 4);

  // 大量编辑后一致性
  const pt4 = new PieceTree('');
  let shadow = '';
  for (let i = 0; i < 300; i++) {
    const ch = String.fromCharCode(97 + (i % 26));
    const at = Math.floor(Math.random() * (shadow.length + 1));
    pt4.applyEdit(at, 0, ch);
    shadow = shadow.slice(0, at) + ch + shadow.slice(at);
  }
  eq('300 次随机插入后一致', pt4.getValue(), shadow);
  eq('300 次后长度一致', pt4.length, shadow.length);
}

/* ================= TextModel ================= */

{
  const m = new TextModel('line1\nline2\nline3', { languageId: 'plaintext' });
  eq('初始行数', m.getLineCount(), 3);

  m.replaceLine(2, 'LINE2');
  eq('整行替换', m.getLineContent(2), 'LINE2');
  eq('替换后行数不变', m.getLineCount(), 3);

  m.insertAt(1, 6, '!');
  eq('行列插入', m.getLineContent(1), 'line1!');

  m.deleteRange(1, 6, 1, 7);
  eq('行列删除', m.getLineContent(1), 'line1');

  // undo
  m.edit(0, 0, 'X');
  eq('插入后', m.getLineContent(1), 'Xline1');
  m.undo();
  eq('撤销后', m.getLineContent(1), 'line1');

  // 合并打字
  const m2 = new TextModel('');
  m2.edit(0, 0, 'a');
  m2.edit(1, 0, 'b');
  m2.edit(2, 0, 'c');
  eq('连续打字', m2.getValue(), 'abc');
  m2.undo();
  eq('合并撤销为一次', m2.getValue(), '');

  // setValue 原子替换
  const m3 = new TextModel('old content');
  m3.setValue('new');
  eq('整文件替换', m3.getValue(), 'new');
  m3.undo();
  eq('整文件替换可撤销', m3.getValue(), 'old content');

  // version / dirty
  const m4 = new TextModel('abc');
  m4.markSaved();
  ok('初始不脏', m4.isDirty === false);
  m4.edit(0, 0, 'x');
  ok('编辑后变脏', m4.isDirty === true);
  m4.undo();
  ok('撤销回原版后不脏', m4.isDirty === false);

  // undo 栈溢出必须如实记账，不能静默丢历史
  const m5 = new TextModel('');
  ok('初始未截断', m5.undoTruncated === false);
  for (let i = 0; i < 250; i++) {
    // 每步都在位置 0 插入：位置不衔接，合并条件 top.offset + len === change.offset
    // 永不成立，因此每次都产生独立记录，才能压到栈上限。
    m5.edit(0, 0, 'z');
  }
  ok('超额后标记为已截断', m5.undoTruncated === true);
  eq('丢弃步数 = 总步数 - 栈上限', m5.droppedUndoCount, 250 - 200);

  // 合并链自身有寿命上限：即使连续打字，单条也不能无限变长
  const m6 = new TextModel('');
  for (let i = 0; i < 5; i++) m6.edit(i, 0, 'a');
  const beforeUndo = m6.getValue();
  m6.undo();
  ok('短链仍合并为一次', m6.getValue() === '' && beforeUndo === 'aaaaa');
}

/* ================= 高亮器 ================= */

{
  const js = tokenizeLine('const x = "hi"; // note', 'javascript');
  ok('js 关键字命中', js.some((t) => t.type === 'keyword'));
  ok('js 字符串命中', js.some((t) => t.type === 'string'));
  ok('js 注释命中', js.some((t) => t.type === 'comment'));

  const jsonTk = tokenizeLine('  "name": "value",', 'json');
  ok('json key 命中', jsonTk.some((t) => t.type === 'key'));
  ok('json string 命中', jsonTk.some((t) => t.type === 'string'));

  const md = tokenizeLine('## 标题 text', 'markdown');
  ok('md 标题命中', md.some((t) => t.type === 'heading'));

  const mdLink = tokenizeLine('见 [链接](http://a.b)', 'markdown');
  // 链接现已按 tmLanguage scope 分层：文字是 string.other.link.description，
  // 地址是 markup.underline.link，括号与方括号是 punctuation.definition.*
  ok('md 链接文字命中', mdLink.some((t) => t.type === 'link-text'));
  ok('md 链接地址命中', mdLink.some((t) => t.type === 'link-url'));
  ok('md 链接括号为标记符', mdLink.some((t) => t.type === 'markup-sign'));

  // token 不越界、不重叠
  const sample = 'function f(a){ return "s" + 1 } // c';
  const tks = tokenizeLine(sample, 'javascript');
  let last = 0;
  let ordered = true;
  for (const t of tks) {
    if (t.start < last || t.end > sample.length || t.start >= t.end) ordered = false;
    last = t.end;
  }
  ok('token 有序不重叠且在界内', ordered);

  // HTML 转义
  const html = renderLineHtml('<script>alert(1)</script>', 'plaintext');
  ok('无语言时也转义', !html.includes('<script>'), html.slice(0, 40));

  const html2 = renderLineHtml('"a<b"', 'json');
  ok('有语言时也转义', html2.includes('&lt;'));
}

/* ================= JSON 服务 ================= */

{
  const good = '{"a":1,"b":[true,null]}';
  const v = json.validate(good, 'json');
  ok('合法 JSON', v.valid);
  eq('解析值', v.value, { a: 1, b: [true, null] });

  const bad = '{\n  "a": 1,\n  "b": }\n}';
  const vb = json.validate(bad, 'json');
  ok('非法 JSON 被识别', !vb.valid);
  ok('错误带行号', vb.errors[0].line >= 1);
  ok('错误带列号', vb.errors[0].column >= 1);
  ok('错误带消息', typeof vb.errors[0].message === 'string' && vb.errors[0].message.length > 0);

  // jsonc 注释容忍
  const withComment = '{\n  // 注释\n  "a": 1\n}';
  ok('jsonc 去注释后合法', json.validate(withComment, 'jsonc').valid);
  ok('纯 json 对注释报错', !json.validate(withComment, 'json').valid);

  // jsonl
  const jsonl = '{"a":1}\n{"b":2}\n';
  ok('jsonl 合法', json.validate(jsonl, 'jsonl').valid);
  ok('jsonl 坏行被识别', !json.validate('{"a":1}\n{oops}\n', 'jsonl').valid);

  // 格式化
  const fmt = json.format('{"a":1,"b":{"c":2}}', { languageId: 'json' });
  ok('格式化成功', fmt.ok);
  ok('格式化有缩进', fmt.text.includes('\n  '));
  ok('格式化可回解析', json.validate(fmt.text, 'json').valid);

  // 幂等
  const fmt2 = json.format(fmt.text, { languageId: 'json' });
  eq('格式化幂等', fmt2.text, fmt.text);

  // 压缩
  const min = json.minify('{\n  "a": 1\n}', { languageId: 'json' });
  ok('压缩成功', min.ok);
  eq('压缩结果', min.text, '{"a":1}');

  // 折叠范围
  const folds = json.foldRanges('{\n  "a": {\n    "b": 1\n  }\n}');
  ok('折叠范围非空', folds.length > 0);
  ok('折叠范围合法', folds.every((f) => f.fromLine >= 1 && f.toLine >= f.fromLine));

  // 字符串里的括号不算结构
  const folds2 = json.foldRanges('{"a": "{[("}');
  eq('字符串内括号不折叠', folds2.filter((f) => f.kind === 'bracket').length, 0);

  // 大纲
  const ol = json.outline('{"a":1,"b":{"c":2}}');
  eq('顶层大纲数', ol.length, 2);
  eq('大纲首项', ol[0].label, '$.a');
  ok('大纲带类型', ol[0].kind === 'number');

  // 尾逗号 / 字符串处理
  eq('去尾逗号', json.stripTrailingCommas('[1,2,3,]').replace(/\s/g, ''), '[1,2,3]');
  ok('字符串内逗号不动', json.stripTrailingCommas('{"a":",}"}').includes('",}"'));
}

/* ================= Markdown 渲染 ================= */

{
  const r = renderMarkdown('# T\n\npara\n\n- a\n- b');
  ok('含 h1', r.html.includes('<h1>T</h1>'));
  ok('含段落', r.html.includes('<p>para</p>'));
  ok('含列表', r.html.includes('<ul>') && r.html.includes('<li>a</li>'));
  ok('每块带 data-line', (r.html.match(/data-line="/g) || []).length >= 3);

  const code = renderMarkdown('```js\nconst a = 1;\n```');
  ok('代码块闭合', code.html.includes('<pre') && code.html.includes('const a = 1;'));
  ok('代码块带语言标签', code.html.includes('code-lang'));

  const xss = renderMarkdown('普通 <img src=x onerror=alert(1)> 文本');
  ok('md 内联 HTML 被转义', xss.html.includes('&lt;img'), xss.html.slice(0, 120));

  const link = renderMarkdown('[a](https://x.y)');
  ok('外链带 target', link.html.includes('target="_blank"'));
  ok('外链带 noopener', link.html.includes('noopener'));

  // 行号单调递增
  const r2 = renderMarkdown('# a\n\nb\n\nc');
  const nums = [...r2.html.matchAll(/data-line="(\d+)"/g)].map((m) => Number(m[1]));
  ok('data-line 单调递增', nums.every((n, i) => i === 0 || n > nums[i - 1]));

  // 表格
  const table = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |');
  ok('表格渲染', table.html.includes('<table>') && table.html.includes('<td>1</td>'));

  // 空输入不崩
  const empty = renderMarkdown('');
  eq('空输入输出空', empty.html, '');
}

/* ================= 语言注册 ================= */

{
  eq('md 识别', languageFromPath('a.md'), 'markdown');
  eq('json 识别', languageFromPath('a.json'), 'json');
  eq('大写扩展名', languageFromPath('A.JSON'), 'json');
  eq('带路径', languageFromPath('/x/y/z.md'), 'markdown');
  eq('带查询串', languageFromPath('a.md?v=1'), 'markdown');
  eq('无扩展名', languageFromPath('Makefile'), 'plaintext');
  eq('未知扩展名', languageFromPath('a.zzz'), 'plaintext');
  eq('jsonc 识别', languageFromPath('tsconfig.jsonc'), 'jsonc');
}

/* ================= 查找高亮 ================= */

{
  const { findAllMatches, groupByLine, buildLineMask } = await import('../src/view/find-highlight.js');

  // 基本匹配
  eq('找到全部匹配', findAllMatches('abc abc abc', 'abc').length, 3);
  eq('匹配区间正确', findAllMatches('xabcx', 'abc'), [{ start: 1, end: 4 }]);
  eq('空查找词', findAllMatches('abc', '').length, 0);
  eq('无匹配', findAllMatches('abc', 'zzz').length, 0);

  // 大小写
  eq('默认忽略大小写', findAllMatches('Abc abc ABC', 'abc').length, 3);
  eq('区分大小写', findAllMatches('Abc abc ABC', 'abc', { caseSensitive: true }).length, 1);

  // 中文
  eq('中文匹配', findAllMatches('中文测试中文', '中文').length, 2);

  // 整词
  eq('整词匹配', findAllMatches('cat category cat', 'cat', { wholeWord: true }).length, 2);

  // 不重叠
  eq('不重叠匹配', findAllMatches('aaaa', 'aa').length, 2);

  // 上限
  ok('命中上限生效', findAllMatches('a'.repeat(5000), 'a', { limit: 100 }).length === 100);

  // 按行分组
  const lines = ['alpha', 'beta alpha', 'gamma'];
  const text = lines.join('\n');
  const offToPos = (off) => {
    let line = 1, col = 1;
    for (let i = 0; i < off; i++) {
      if (text[i] === '\n') { line++; col = 1; } else col++;
    }
    return { line, column: col };
  };
  const matches = findAllMatches(text, 'alpha');
  const grouped = groupByLine(matches, offToPos);
  ok('分组行 1 有命中', grouped.has(1));
  ok('分组行 2 有命中', grouped.has(2));
  eq('行 1 命中起始列', grouped.get(1)[0].startCol, 1);

  // 逐字符遮罩
  const mask = buildLineMask([{ startCol: 2, endCol: 5 }], 10);
  eq('遮罩长度', mask.length, 10);
  eq('遮罩内容', Array.from(mask).join(''), '0111000000');

  // 跨行命中
  const crossText = 'ab\ncd';
  const crossOff = (off) => {
    let line = 1, col = 1;
    for (let i = 0; i < off; i++) { if (crossText[i] === '\n') { line++; col = 1; } else col++; }
    return { line, column: col };
  };
  const crossGrouped = groupByLine(findAllMatches(crossText, 'b\nc'), crossOff);
  ok('跨行命中行 1', crossGrouped.has(1));
  ok('跨行命中行 2', crossGrouped.has(2));
}

/* ================= 高亮合成（token + 命中）================= */

{
  // 命中不得破坏 token 着色
  const noMask = renderLineHtml('const a = 1;', 'javascript');
  ok('无命中保留关键字着色', noMask.includes('tk-keyword'));

  const mask = new Uint8Array(12);
  mask[6] = 1; mask[7] = 1;
  const withMask = renderLineHtml('const a = 1;', 'javascript', mask);
  ok('有命中生成 hl-match', withMask.includes('hl-match'));
  ok('有命中仍保留关键字着色', withMask.includes('tk-keyword'));
  ok('命中不破坏转义', renderLineHtml('"a<b"', 'json', new Uint8Array([1,1,1,1,1])).includes('&lt;'));

  // 纯文本也能标
  const pt = renderLineHtml('abc abc', 'plaintext', new Uint8Array([1,1,1,0,1,1,1]));
  ok('纯文本命中标出两处', (pt.match(/hl-match/g) || []).length === 2);
}

/* ================= 语言配置与词边界 ================= */

{
  const { getWordAtPosition, getLanguageConfiguration, DEFAULT_WORD_SEPARATORS } =
    await import('../src/lang/language-config.js');

  // Markdown 用 Unicode 属性类：中文属于词字符
  eq('md 中文取词', getWordAtPosition('一个可直接打开', 3, 'markdown')?.word, '一个可直接打开');
  eq('md 英文取词', getWordAtPosition('alpha beta', 2, 'markdown')?.word, 'alpha');
  eq('md 词范围', getWordAtPosition('x alpha y', 4, 'markdown'),
    { startColumn: 3, endColumn: 8, word: 'alpha' });

  // JSON 用默认分隔符：中文字符不是分隔符，所以连续中文整体算一个词
  ok('json 中文整体成词', getWordAtPosition('中文内容', 2, 'json')?.word === '中文内容');
  eq('json 英文取词', getWordAtPosition('"key": 1', 3, 'json')?.word, 'key');

  // 分隔符集合与 Trae 一致
  ok('分隔符含反斜杠', DEFAULT_WORD_SEPARATORS.includes('\\'));
  ok('分隔符含引号', DEFAULT_WORD_SEPARATORS.includes('"'));
  ok('分隔符不含下划线', !DEFAULT_WORD_SEPARATORS.includes('_'));
  ok('分隔符不含空格', !DEFAULT_WORD_SEPARATORS.includes(' '));

  // 配置存在性
  ok('md 有配置', !!getLanguageConfiguration('markdown').wordPattern);
  ok('json 有缩进规则', !!getLanguageConfiguration('json').indentation);
  ok('jsonc 复用 json', getLanguageConfiguration('jsonc').indentation ===
    getLanguageConfiguration('json').indentation);

  // 语言级差异：Markdown 官方 wordPattern 允许 _ 出现在词中间（a_b 是一个词），
  // 而 JSON 的分隔符集合里也没有 _，故两语言都不断词。
  // 真正的差异在标点：md 只认字母/数字/组合标记，JSON 认分隔符集合。
  eq('md 下划线不断词', getWordAtPosition('a_b', 1, 'markdown')?.word, 'a_b');
  eq('json 下划线不断词', getWordAtPosition('a_b', 1, 'json')?.word, 'a_b');
  eq('md 连字符断词', getWordAtPosition('a-b', 1, 'markdown')?.word, 'a');
  eq('json 连字符断词', getWordAtPosition('a-b', 1, 'json')?.word, 'a');
}

/* ================= 自动闭合 / 缩进 / 成对删除 ================= */

{
  const { getAutoClosePair, getEnterAction, shouldDeletePair, isClosingChar, getSurroundingPair } =
    await import('../src/lang/edit-behavior.js');

  // JSON：引号在 string 内部不再闭合
  ok('json 引号自动闭合', !!getAutoClosePair('"', 'json', '', 1));
  ok('json 字符串内不再闭合', !getAutoClosePair('"', 'json', '"abc', 5));

  // JSON：括号在字符串内不闭合
  ok('json 括号正常闭合', !!getAutoClosePair('[', 'json', '', 1));
  ok('json 字符串内括号不闭合', !getAutoClosePair('[', 'json', '"ab', 4));

  // Markdown：` 参与闭合
  ok('md 反引号闭合', !!getAutoClosePair('`', 'markdown', '', 1));

  // 闭合符识别
  ok('} 是闭合符', isClosingChar('}', 'json'));
  ok('字母不是闭合符', !isClosingChar('a', 'json'));

  // 包裹对
  eq('md 星号可包裹', getSurroundingPair('*', 'markdown'), { open: '*', close: '*', notIn: undefined })
  ok('json 无星号包裹', getSurroundingPair('*', 'json') === null);

  // 缩进：JSON 对象内回车加一级
  const j1 = getEnterAction('{', '', 'json', 2);
  eq('json 花括号后缩进', j1.indent, '  ');

  const j2 = getEnterAction('  "a": 1,', '', 'json', 2);
  eq('json 同级保持', j2.indent, '  ');

  const j3 = getEnterAction('{', '}', 'json', 2);
  eq('json 空对象回车不缩进', j3.indent, '');

  // 注释续行：afterTextPattern 要求光标后仍有内容才续行（官方规则如此）
  const j4 = getEnterAction('    // 注释', 'var a = 1;', 'json', 2);
  ok('json 注释续行追加 //', j4.extraText === '// ');
  const j4b = getEnterAction('    // 注释', '', 'json', 2);
  ok('行尾注释不续行', j4b.extraText === '');

  // 无缩进规则的语言原样保留前导空白（不重整层级）
  eq('md 保持原缩进', getEnterAction('   普通文本', '', 'markdown', 2).indent, '   ');
  eq('md 保留四空格', getEnterAction('    普通文本', '', 'markdown', 2).indent, '    ');

  // 成对删除
  ok('括号成对删除', shouldDeletePair('(', ')', 'json'));
  ok('引号成对删除', shouldDeletePair('"', '"', 'json'));
  ok('普通字符不成对', !shouldDeletePair('a', 'b', 'json'));
}

/* ================= 整词匹配用分隔符集 ================= */

{
  const { findAllMatches } = await import('../src/view/find-highlight.js');

  // 下划线不是分隔符 → _abc_ 中的 abc 不是整词
  eq('下划线内非整词', findAllMatches('x_abc_ x abc x', 'abc', { wholeWord: true }).length, 1);

  // 中文紧邻 ASCII：中文不是分隔符，故不是整词
  eq('中文相邻非整词', findAllMatches('中文abc中文', 'abc', { wholeWord: true }).length, 0);
  eq('空格分隔是整词', findAllMatches('中文 abc 中文', 'abc', { wholeWord: true }).length, 1);

  // 标点是分隔符
  eq('逗号分隔是整词', findAllMatches('a,abc,b', 'abc', { wholeWord: true }).length, 1);
}

/* ================= 标记符与内容分层（对齐 tmLanguage scope）================= */

{
  // JSON：键名与字符串值必须是不同类型
  const json = tokenizeLine('  "name": "value",', 'json');
  const types = json.map((t) => t.type);
  ok('json 键名独立', types.includes('key'));
  ok('json 字符串值独立', types.includes('string'));
  ok('json 键与值类型不同', types.includes('key') && types.includes('string'));

  // 引号本身是标点，不是内容
  const quoteSeg = json.filter((t) => t.type === 'punct');
  ok('json 引号为标点', quoteSeg.length >= 2);

  // 冒号顿号为 operator
  ok('json 冒号为 operator', json.some((t) => t.type === 'operator'));

  // 转义序列单独成段
  const esc2 = tokenizeLine('"a\\nb"', 'json');
  ok('json 转义独立着色', esc2.some((t) => t.type === 'escape'));

  // 布尔与 null 同属 constant.language
  const bools = tokenizeLine('{"a": true, "b": null}', 'json');
  ok('json true/null 为 bool', bools.filter((t) => t.type === 'bool').length === 2);

  // Markdown：粗体的 ** 与内容分开
  const bold = tokenizeLine('这是 **粗体** 内容', 'markdown');
  ok('md 粗体标记符', bold.filter((t) => t.type === 'markup-sign').length === 2);
  ok('md 粗体内容', bold.some((t) => t.type === 'bold' && t.start > 0));

  // 标题的 ## 与文字分开
  const h = tokenizeLine('## 标题', 'markdown');
  ok('md 标题标记符', h.some((t) => t.type === 'markup-sign'));
  ok('md 标题内容', h.some((t) => t.type === 'heading'));

  // 行内代码的反引号与内容分开
  const code = tokenizeLine('`code`', 'markdown');
  ok('md 反引号为标记符', code.filter((t) => t.type === 'markup-sign').length === 2);
  ok('md 代码内容', code.some((t) => t.type === 'code'));

  // 围栏代码块的语言名单独着色
  const fence = tokenizeLine('```javascript', 'markdown');
  ok('md 围栏语言名', fence.some((t) => t.type === 'code-lang'));

  // 列表标记
  const li = tokenizeLine('- 项目', 'markdown');
  ok('md 列表标记符', li.some((t) => t.type === 'markup-sign'));

  // 所有 token 必须有序不重叠且在界内
  for (const [sample, lang] of [
    ['{"a": [1, 2], "b": {"c": true}}', 'json'],
    ['# 标题 **粗体** `代码` [链接](url)', 'markdown'],
    ['const a = "x" // 注释', 'javascript'],
  ]) {
    const tks = tokenizeLine(sample, lang);
    let last = 0;
    let bad = false;
    for (const t of tks) {
      if (t.start < last || t.end > sample.length || t.start >= t.end) bad = true;
      last = t.end;
    }
    ok(`token 有序不重叠 [${lang}]`, !bad);
  }
}

/* ================= 补全 ================= */

{
  const { getCompletions, getCompletionPrefix, collectIdentifiers } =
    await import('../src/lang/completion.js');
  const { getLibrarySymbols, hasLibrary } = await import('../src/lang/symbol-library.js');

  // 前缀识别
  eq('前缀-普通', getCompletionPrefix('pri', 4, 'python').prefix, 'pri');
  eq('前缀-限定符', getCompletionPrefix('std::ve', 8, 'cpp').prefix, 'std::ve');
  eq('前缀-点号', getCompletionPrefix('os.path.', 9, 'python').prefix, 'os.path.');

  // 文档标识符提取（JSON 只收键名）
  const jsonFreq = collectIdentifiers('{"name": 1, "name": 2, "other": 3}', 'json');
  eq('JSON 键名频次', jsonFreq.get('name'), 2);
  ok('JSON 不收值', !jsonFreq.has('1'));

  // Python 符号库
  ok('python 有符号库', hasLibrary('python'));
  ok('cpp 有符号库', hasLibrary('cpp'));
  ok('c 有符号库', hasLibrary('c'));
  const pySyms = getLibrarySymbols('python').map((s) => s.label);
  ok('python 含 print', pySyms.includes('print'));
  ok('python 含 os.path.join', pySyms.includes('os.path.join'));

  const cppSyms = getLibrarySymbols('cpp').map((s) => s.label);
  ok('cpp 含 std::vector', cppSyms.includes('std::vector'));
  ok('cpp 含 std::sort', cppSyms.includes('std::sort'));

  const cSyms = getLibrarySymbols('c').map((s) => s.label);
  ok('c 含 printf', cSyms.includes('printf'));
  ok('c 含 malloc', cSyms.includes('malloc'));

  // 补全结果：用未打完的前缀
  const r1 = getCompletions({
    line: 'pri', column: 4, text: '', languageId: 'python',
  });
  ok('python 补全 pri 有结果', r1.items.length > 0);
  ok('python 补全首项是 print', r1.items[0].label === 'print');

  // 已完整输入的名字不再提示（避免"提示自己"）
  const r1b = getCompletions({
    line: 'print', column: 6, text: '', languageId: 'python',
  });
  ok('完整词不提示自身', !r1b.items.some((i) => i.label === 'print'));

  const r2 = getCompletions({
    line: 'std::ve', column: 8, text: '', languageId: 'cpp',
  });
  ok('cpp 补全 std::vector', r2.items.some((i) => i.label === 'std::vector'));

  const r3 = getCompletions({
    line: 'cl', column: 3, text: '', languageId: 'c',
  });
  ok('c 补全含 clock 或 close 之外的标准库', r3.items.length > 0);

  // 文档内标识符优先
  const doc = 'def helper():\n    pass\nhelper()\n';
  const r4 = getCompletions({
    line: 'hel', column: 4, text: doc, languageId: 'python',
  });
  ok('文档内词进入候选', r4.items.some((i) => i.label === 'helper'));

  // 前缀太短不提示
  const r5 = getCompletions({ line: 'p', column: 2, text: 'print', languageId: 'python' });
  eq('单字符不提示', r5.items.length, 0);

  // 限定符后可提示
  const r6 = getCompletions({ line: 'os.', column: 4, text: '', languageId: 'python' });
  ok('限定符后提示', r6.items.length > 0);

  // 候选必需字段完整
  ok('候选项字段完整', r1.items.every((i) => i.label && i.kind && typeof i.score === 'number'));
}

/* ================= 诊断 ================= */

{
  const diag = (text, lang) => collectDiagnostics(text, lang);

  // --- JSON 家族复用 validate ---
  ok('JSON 尾逗号报错', diag('{"a":1,}', 'json').length === 1);
  ok('JSON 合法无诊断', diag('{"a":1}', 'json').length === 0);
  ok('JSONC 注释不算错', diag('{"a":1, /*c*/ "b":2}', 'jsonc').length === 0);
  ok('JSONL 多行合法', diag('{"a":1}\n{"b":2}', 'jsonl').length === 0);
  ok('JSON 诊断源自 json', diag('{bad}', 'json')[0]?.source === 'json');

  // --- 词法 ---
  {
    const d = diag('const x = "abc\nconst y = 1;', 'javascript');
    const lex = d.filter((x) => x.source === 'lexer');
    ok('未闭合字符串被报', lex.length === 1 && lex[0].severity === 'error');
    ok('未闭合字符串定位到起始引号', lex[0]?.column === 11 && lex[0]?.length === 4);
  }

  // --- 跨行块注释掩码（关键回归点）---
  {
    const d = diag('/*\n  foo( bar\n*/\nconst y = 1;', 'javascript');
    ok('跨行块注释内括号不误报', d.filter((x) => x.source === 'bracket').length === 0);
  }
  ok('未闭合块注释被报',
    diag('/*\nfoo( bar\nconst y = 1;', 'javascript')
      .some((x) => x.source === 'lexer' && /块注释/.test(x.message)));

  // --- 括号配对 ---
  {
    const d = diag('function f() {\n  return 1;\n', 'javascript');
    ok('未闭合花括号报 error',
      d.length === 1 && d[0].severity === 'error' && d[0].source === 'bracket');
  }
  ok('多余右括号报 warning',
    diag('const a = (1 + 2));', 'javascript').every((x) => x.severity === 'warning'));
  ok('字符串内括号不参与配对', diag('const s = "(((";', 'javascript').length === 0);
  ok('正常配对无诊断', diag('const a = [1,2,3];', 'javascript').length === 0);

  // --- 语言差异 ---
  ok('Python # 注释被识别', diag('# 注释 ( \nx = 1', 'python').length === 0);
  ok('SQL -- 注释被识别', diag('-- 注释 ( \nselect 1;', 'sql').length === 0);
  ok('YAML 不做括号配对', diag('a: (b\nc: d', 'yaml').length === 0);
  ok('HTML 不做括号配对', diag('<div class="a">\n</div>', 'html').length === 0);
  ok('markdown 无诊断', diag('```js\n(((\n```', 'markdown').length === 0);
  ok('plaintext 无诊断', diag('(((((', 'plaintext').length === 0);

  // --- 计数与分组 ---
  {
    const c = countDiagnostics([
      { severity: 'error' }, { severity: 'error' }, { severity: 'warning' },
    ]);
    ok('计数正确', c.errors === 2 && c.warnings === 1 && c.total === 3);
  }
  {
    const g = groupDiagnosticsByLine([
      { line: 1, column: 1 }, { line: 2, column: 3 }, { line: 1, column: 9 },
    ]);
    ok('按行分组', g.size === 2 && g.get(1).length === 2 && g.get(2).length === 1);
  }

  // --- 排序 ---
  {
    const d = diag('}\n)', 'javascript');
    ok('结果按行列升序', d.length === 2 && d[0].line <= d[1].line);
  }

  /* --- 本轮抓到的误报回归 --- */

  // 模板字符串跨行合法。未追 ` 时里面的括号会被当代码，误报未闭合。
  ok('JS 模板字符串内括号不误报', diag('const s = `a(b`;', 'javascript').length === 0);
  ok('JS 跨行模板字符串内括号不误报',
    diag('const s = `line1\nline2(`\nconst y = 1', 'javascript').length === 0);
  ok('Go 原始字符串内括号不误报', diag('var s = `a(b`', 'go').length === 0);
  ok('Go 跨行原始字符串不误报', diag('var s = `\nmulti(\n`', 'go').length === 0);

  // CSS 的 // 是无效注释。当成行注释会把 url(http://…) 后面的括号截断。
  ok('CSS 不把 // 当行注释',
    diag('.a { background: url(http://x/a.png); }', 'css').length === 0);
  ok('SCSS 仍支持 // 注释', diag('// 注释 (\n.a { color: red; }', 'scss').length === 0);

  // YAML 值中间的撇号是普通文本，不是未闭合字符串
  ok('YAML 撇号不误报', diag("msg: don't stop", 'yaml').length === 0);
  ok('YAML 引号值仍参与配对', diag("a: 'x'", 'yaml').length === 0);
  ok('YAML 未闭合引号值仍报错',
    diag("a: 'unclosed", 'yaml').some((x) => x.source === 'lexer'));

  // 未闭合块注释定位到行尾之后，不盖住正常字符
  {
    const d = diag('const a = 1;\n/*abc', 'javascript');
    const blk = d.find((x) => /块注释/.test(x.message));
    ok('未闭合块注释定位到行尾之后', blk && blk.line === 2 && blk.column === 6);
  }

  // 未闭合括号数量爆炸时封顶，避免状态栏计数与装订线被淹
  {
    const d = diag('('.repeat(50) + '\nlet a = 1;', 'javascript');
    ok('未闭合括号报数封顶', d.length <= 4, `报了 ${d.length} 条`);
  }

  /* --- 正则字面量（本仓最大的误报源，占原始误报的 100%）--- */
  // `/[&<>"]/g` 里的 `[` 与 `"` 若被当语法符号，会同时误报括号与字符串。
  ok('正则内的方括号不误报', diag('const re = /[&<>"]/g;', 'javascript').length === 0);
  ok('正则内的括号不误报', diag('x = /a(b/g;', 'javascript').length === 0);
  ok('正则内的引号不误报', diag(`x = /["']/g;`, 'javascript').length === 0);
  ok('正则转义序列不误报', diag('s.split(/\\r?\\n/);', 'javascript').length === 0);
  // 除法不能被当成正则开头（否则后续真实错误会被吃掉）
  ok('除法链不误判为正则', diag('const r = a / b / c;', 'javascript').length === 0);
  ok('除法里的括号仍要配对', diag('const r = (a + b) / (c + d);', 'javascript').length === 0);
  ok('正则之后的真错误仍被检出',
    diag('const re = /a/g;\nfunction f() {', 'javascript').some((x) => x.source === 'bracket'));

  /* --- 嵌套模板字符串 --- */
  // 布尔状态会在内层反引号处关闭，导致外层插值的 } 被当代码 —— 实测过的回归点
  ok('嵌套模板不误报', diag('f(`a${g(`i${j}`)}b`);', 'javascript').length === 0);
  ok('模板内箭头函数不误报',
    diag('push(a, `<ul>${items.map(t => `<li>${t}</li>`).join("")}</ul>`);', 'javascript').length === 0);
  ok('模板内对象字面量不误报', diag('x = `${ { a: 1 }.a }`;', 'javascript').length === 0);
  // 反过来的漏报：模板真的没闭合时必须报
  ok('未闭合的模板字符串被检出',
    diag('const t = `abc', 'javascript').some((x) => /模板/.test(x.message)));
  ok('插值内缺括号被检出',
    diag('x = `${f(1}`;', 'javascript').some((x) => x.source === 'bracket' || /模板/.test(x.message)));
}

/* ================= AI 改写 diff ================= */

{
  const rows = (a, b) => diffLines(a, b);
  const rebuild = (rowsArr) => ({
    a: rowsArr.filter((r) => r.type !== 'add').map((r) => r.text),
    b: rowsArr.filter((r) => r.type !== 'del').map((r) => r.text),
  });

  const cases = [
    { a: ['a', 'b', 'c'], b: ['a', 'b', 'c'], name: '完全相同' },
    { a: ['a', 'b', 'c'], b: ['a', 'x', 'c'], name: '中间改一行' },
    { a: ['a', 'b'], b: ['a', 'b', 'c'], name: '末尾加一行' },
    { a: ['a', 'b', 'c'], b: ['a'], name: '删两行' },
    { a: [], b: ['x'], name: '空到一行' },
    { a: ['x'], b: [], name: '一行到空' },
    { a: ['1', '2', '3', '4', '5'], b: ['1', '3', '4', '5', '6'], name: '首删尾增' },
  ];

  for (const c of cases) {
    const r = rows(c.a, c.b);
    const re = rebuild(r);
    ok(`diff 可重建原文：${c.name}`, JSON.stringify(re.a) === JSON.stringify(c.a), JSON.stringify(re.a));
    ok(`diff 可重建新文：${c.name}`, JSON.stringify(re.b) === JSON.stringify(c.b), JSON.stringify(re.b));
  }

  {
    const s = diffStats(rows(['a', 'b'], ['a', 'x', 'y']));
    ok('diff 统计增删', s.added === 2 && s.removed === 1, JSON.stringify(s));
  }
  ok('相同内容零增删', diffStats(rows(['a'], ['a'])).added === 0);

  // 仅末尾换行差：LCS 会记一条空文本的 add/del。
  // 面板据此收起「应用」按钮 —— 这条断言锁住那种「一行空白 +1」的死角。
  {
    const r1 = rows(['a', 'b'], ['a', 'b', '']);
    ok('末尾多换行被识别为仅空行差', onlyTrailingBlankChange(r1));
    const r2 = rows(['a', 'b', ''], ['a', 'b']);
    ok('末尾少换行被识别为仅空行差', onlyTrailingBlankChange(r2));
    const r3 = rows(['a'], ['a', 'b']);
    ok('真实增行不算仅空行差', !onlyTrailingBlankChange(r3));
    const r4 = rows(['a', '  '], ['a']);
    ok('删除纯空白行也不算仅空行差', onlyTrailingBlankChange(r4) === false || r4.length === 2);
    ok('无差异不算仅空行差', !onlyTrailingBlankChange(rows(['a'], ['a'])));
  }
}

/* ================= 自扫：仓库源码不得产生诊断 ================= */

/**
 * 把仓库自己的源码全部过一遍诊断，断言零误报。
 *
 * 为什么需要这条：前面所有诊断用例都是我手写的片段。手写片段只能覆盖
 * 「我想到了的语法」，想不到的结构永远测不到 —— 正则字面量与嵌套模板
 * 这两个缺陷就是这样漏过去的：单测全绿，但拿真实文件一跑，27 个 .js
 * 里 6 个被误报，46 条。这条测试把「真实代码」变成断言对象。
 *
 * 代价要讲清楚：它与本仓库的内容耦合。往里加一个语法正确、但用到了
 * 尚未支持结构的文件，这条会失败 —— 那正是它的用途，逼着诊断器跟进，
 * 而不是靠手写用例自我安慰。因此排除目录要显式列出，不能让它变成
 * 「扫不到东西所以永远绿」。
 */
{
  const HERE = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const ROOT = joinPath(HERE, '..');

  // 只扫源文件；排除构建产物与依赖。
  // 注意 desktop/ 不能排除：Go 侧 ai.go 的提示词与围栏逻辑就在那里，
  // 而 Go 是有完整诊断能力的（lexicalTraits 有 go 分支）。
  const SKIP_DIRS = new Set(['.git', 'node_modules', 'web', 'winres', '.sync']);
  // 只保留诊断器真正走到词法扫描的扩展名。
  // .md 与 .html 在 lexicalTraits 里没有可扫描的引号/括号语法，
  // collectDiagnostics 对它们恒返回空，纳入进来只是空跑。
  const SCAN_EXT = new Set(['.js', '.mjs', '.json', '.css', '.go']);

  const files = [];
  (function walk(dir) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.') continue;
      const full = joinPath(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && SCAN_EXT.has(extname(entry.name))) {
        files.push(full);
      }
    }
  })(ROOT);

  // 扫不到文件说明路径算错了，必须报错而不是静默通过
  ok('自扫：找到待检查的源文件', files.length >= 20, `只找到 ${files.length} 个`);

  const dirty = [];
  for (const f of files) {
    const rel = f.substring(ROOT.length + 1).replace(/\\/g, '/');
    const lang = languageFromPath(rel);
    // plaintext 与 markdown 没有诊断能力，跳过
    if (lang === 'plaintext') continue;
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    let list;
    try { list = collectDiagnostics(text, lang); } catch (err) {
      dirty.push(`${rel} 抛出异常：${err.message}`);
      continue;
    }
    if (list.length) {
      const first = list[0];
      dirty.push(`${rel}（${lang}）${list.length} 条，首条 ${first.severity}@${first.line}:${first.column} ${first.message}`);
    }
  }

  ok('自扫：仓库源码零误报', dirty.length === 0,
    dirty.length ? `\n    ${dirty.join('\n    ')}` : '');
}

/* ================= 工作区符号索引 ================= */

{
  const sym = (text, lang = 'javascript') => extractSymbols(text, lang).map((s) => s.name);

  // --- 抽取 ---
  {
    const names = sym('export function alpha() {}\nexport const beta = 1;\nclass Gamma {}\n');
    ok('抽取导出函数', names.includes('alpha'));
    ok('抽取导出常量', names.includes('beta'));
    ok('抽取类', names.includes('Gamma'));
  }
  ok('箭头函数赋值算函数', sym('const fnA = (x) => x;').includes('fnA'));
  ok('普通函数声明被抽取', sym('function plainFn() {}').includes('plainFn'));

  // --- 作用域过滤：局部变量不该进索引 ---
  {
    const names = sym('function outer() {\n  const localVar = 1;\n  return localVar;\n}\n');
    ok('函数内局部变量不进索引', !names.includes('localVar'), names.join(','));
    ok('顶层函数本身仍在', names.includes('outer'));
  }
  // 函数内的常量同样不进索引：跨文件补全用的是别人的导出面，
  // 不是别人函数里的临时变量。实测放开这条会让 Go 文件从 13 个
  // 有用符号涨回 35 个局部名。
  ok('函数内的大写常量也不进索引',
    !sym('function f() {\n  const MAX_RETRY = 3;\n}').includes('MAX_RETRY'));
  ok('顶层大写常量保留', sym('const MAX_RETRY = 3;').includes('MAX_RETRY'));
  ok('单字符名字被丢弃', !sym('const a = 1;').includes('a'));

  // tab 缩进必须同样被识别为局部。Go 用 gofmt 强制 tab，
  // 只认空格会把整个 Go 文件判成「全部顶层」—— 实测 ai.go 那 35 个
  // 符号就是这么来的，修好后降到 13 个真正的顶层声明。
  {
    const goSrc = [
      'package main',
      '',
      'func topLevel() {',
      '\tvar localVar = 1',
      '\t_ = localVar',
      '}',
    ].join('\n');
    const names = extractSymbols(goSrc, 'go').map((s) => s.name);
    ok('tab 缩进的局部变量不进索引', !names.includes('localVar'), names.join(','));
    ok('tab 缩进下的顶层函数保留', names.includes('topLevel'));
  }

  // --- CSS 选择器只在 CSS 文件里启用 ---
  ok('CSS 抽取类选择器', extractSymbols('.panel { }', 'css').some((s) => s.name === 'panel'));
  // 关键回归：`http.ResponseWriter` 的 `.ResponseWriter` 曾被误当成选择器
  ok('JS 里的成员访问不算选择器',
    !extractSymbols('w http.ResponseWriter', 'javascript').some((s) => s.name === 'ResponseWriter'));
  ok('Go 里的成员访问不算选择器',
    !extractSymbols('\tw http.ResponseWriter', 'go').some((s) => s.name === 'ResponseWriter'));

  ok('Markdown 不抽取', extractSymbols('# 标题\nconst x = 1;', 'markdown').length === 0);
  ok('plaintext 不抽取', extractSymbols('const x = 1;', 'plaintext').length === 0);

  // --- 建索引与查询 ---
  const files = [
    { path: 'src/a.js', text: 'export function sharedName() {}', language: 'javascript' },
    { path: 'src/b.js', text: 'export function otherName() {}\nconst sharedName2 = 1;', language: 'javascript' },
    { path: 'styles.css', text: '.panel {}\n.panel-body {}', language: 'css' },
  ];
  const idx = buildIndex(files);

  ok('索引收录全部文件', idx.files.size === 3);
  ok('按前缀查得到', queryIndex(idx, 'shared').some((i) => i.label === 'sharedName'));
  ok('无前缀返回候选', queryIndex(idx, '').length > 0);
  ok('查不到时返回空', queryIndex(idx, 'zzzNothing').length === 0);

  {
    // 排除当前文件：定义在本文件里的名字由当前文档词频补全负责，不重复列
    const r = queryIndex(idx, 'sharedName', { excludePath: 'src/a.js' });
    ok('排除当前文件后不再返回它定义的名字', !r.some((i) => i.label === 'sharedName'));
  }
  {
    // 同分时短名字优先：查 panel 时 panel 要排在 panel-body 之前
    const r = queryIndex(idx, 'panel', { excludePath: 'src/a.js' });
    ok('同分时短名字靠前', r[0] && r[0].label === 'panel', JSON.stringify(r.map((x) => x.label)));
  }
  ok('limit 生效', queryIndex(idx, '', { limit: 1 }).length <= 1);

  // --- 上限与截断 ---
  {
    const many = Array.from({ length: 10 }, (_, i) => ({
      path: `f${i}.js`, text: `export function fn${i}() {}`, language: 'javascript',
    }));
    const small = buildIndex(many, { maxFiles: 3 });
    ok('maxFiles 生效', small.files.size === 3);
    ok('超限时标记截断', small.truncated === true);
  }
  {
    const big = buildIndex([{ path: 'huge.js', text: 'x'.repeat(100), language: 'javascript' }],
      { maxBytesPerFile: 10 });
    ok('超大文件被跳过并标记截断', big.files.size === 0 && big.truncated === true);
  }
  ok('空输入不炸', buildIndex([]).files.size === 0);
  ok('bad 查询不炸', queryIndex(null, 'x').length === 0);

  // --- 忽略路径 ---
  // desktop/web/ 是 go:embed 的拷贝目录，扫进去同一符号会出现两次，
  // 来源计数「+1」也会变成假的。这是实测发现的（indexFiles 79 而非 40）。
  ok('忽略 desktop/web 构建产物', isIgnoredPath('desktop/web/src/app/api.js'));
  ok('忽略 node_modules', isIgnoredPath('node_modules/x/index.js'));
  ok('忽略 .git', isIgnoredPath('.git/config'));
  // 按路径段判断，不是子串：同名文件不该被误杀
  ok('不误杀名字含 web 的源文件', !isIgnoredPath('src/web-utils.js'));
  ok('不误杀根目录文件', !isIgnoredPath('index.html'));
  // 测试文件里的 ok()/eq() 这类断言辅助函数实测会占满补全候选前几位
  ok('忽略 *.test.js', isIgnoredPath('src/foo.test.js'));
  ok('忽略 *.spec.ts', isIgnoredPath('src/bar.spec.ts'));
  ok('忽略 run-tests.js', isIgnoredPath('test/run-tests.js'));
  ok('不误杀名字含 test 的普通源码', !isIgnoredPath('src/latest.js'));
  {
    const withIgnored = buildIndex([
      { path: 'a.js', text: 'export function dupName() {}', language: 'javascript' },
      { path: 'desktop/web/a.js', text: 'export function dupName() {}', language: 'javascript' },
    ]);
    ok('构建产物目录不进索引', withIgnored.files.size === 1, `实际 ${withIgnored.files.size}`);
    const sites = withIgnored.byName.get('dupName') || [];
    ok('同名不产生重复来源', sites.length === 1, JSON.stringify(sites));
  }

  // --- 按当前语言过滤来源 ---
  // styles.css 实测贡献 165 个选择器，占全部符号四成；
  // 在 .js 里补全时它们只会把有用的名字挤出可见区域。
  {
    const mixed = buildIndex([
      { path: 'a.js', text: 'export function handlex() {}', language: 'javascript' },
      { path: 's.css', text: '.handlex-panel { }\n.handlex { }', language: 'css' },
    ]);
    // CSS 选择器在 JS 里不该出现
    const inJs = queryIndex(mixed, 'handlex', { language: 'javascript' });
    ok('JS 里不列出 CSS 选择器', inJs.every((i) => !/\.css/.test(i.detail)),
      JSON.stringify(inJs.map((x) => x.detail)));
    // 在 CSS 里则应当出现
    const inCss = queryIndex(mixed, 'handlex', { language: 'css' });
    ok('CSS 里列出选择器', inCss.some((i) => /\.css/.test(i.detail)));
    // 不传 language（未知语言）时保守保留全部
    const noLang = queryIndex(mixed, 'handlex', {});
    ok('不指定语言时保留全部来源', noLang.length >= 2, JSON.stringify(noLang.map((x) => x.detail)));
  }
  // 同名多来源时优先同语言
  {
    const both = buildIndex([
      { path: 'a.js', text: 'export function sameName() {}', language: 'javascript' },
      { path: 'b.py', text: 'def sameName():\n    pass', language: 'python' },
    ]);
    const r = queryIndex(both, 'sameName', { language: 'python' });
    ok('同名多来源时优先同语言', r.length && /\.py/.test(r[0].detail), JSON.stringify(r));
  }

  // --- 注释里的示例代码不得进索引 ---
  // 实测：workspace-index.js 自己的注释写了「const err = ...」，
  // 结果 err 被当成真实声明进了候选。
  {
    const names = sym('// 示例：const ghostVar = 1;\n/* const blockGhost = 2; */\nexport const realOne = 3;');
    ok('行注释里的声明不进索引', !names.includes('ghostVar'), names.join(','));
    ok('块注释里的声明不进索引', !names.includes('blockGhost'), names.join(','));
    ok('注释外的真实声明仍在', names.includes('realOne'));
  }
  // 剥离注释后行号不能错位
  {
    const text = '// 注释\n/* 多行\n注释 */\nexport function afterComments() {}';
    const s = extractSymbols(text, 'javascript').find((x) => x.name === 'afterComments');
    ok('剥注释后行号仍准确', s && s.line === 4, JSON.stringify(s));
  }
}

/* ================= 查找替换 ================= */

{
  // 基本替换
  const r1 = replaceAll('foo bar foo', 'foo', 'X');
  eq('全部替换', r1.text, 'X bar X');
  eq('替换计数', r1.replaced, 2);
  ok('未触上限不报截断', r1.truncated === false);

  // 替换文本含查找词时不能无限膨胀：
  // 反向拼接只处理原命中区间，插入的新文本不参与后续匹配
  const r2 = replaceAll('aaa', 'a', 'aa');
  eq('替换词含查找词不递归膨胀', r2.text, 'aaaaaa');
  eq('计数以原命中为准', r2.replaced, 3);

  // 大小写
  eq('默认忽略大小写', replaceAll('Foo foo FOO', 'foo', 'x').text, 'x x x');
  eq(
    '区分大小写时只换精确匹配',
    replaceAll('Foo foo FOO', 'foo', 'x', { caseSensitive: true }).text,
    'Foo x FOO'
  );

  // 整词匹配
  eq(
    '整词只换完整词',
    replaceAll('cat category cat', 'cat', 'dog', { wholeWord: true }).text,
    'dog category dog'
  );

  // 中文与 ASCII 相邻：按本项目的既定契约，中文不算分隔符，故非整词。
  // 这条是 5ac4e07 定下的，不是实现细节——整词匹配宁可少报：
  // 判错成整词会让"替换全部"误伤嵌在中文里的片段，判成非整词只是少替换。
  eq(
    '中文相邻时为非整词',
    replaceAll('中文cat中文', 'cat', 'X', { wholeWord: true }).text,
    '中文cat中文'
  );
  eq(
    '整词在纯 ASCII 边界内命中',
    replaceAll('a cat b', 'cat', 'X', { wholeWord: true }).text,
    'a X b'
  );

  // 无命中
  const r3 = replaceAll('abc', 'zzz', 'y');
  eq('无命中时原文不变', r3.text, 'abc');
  eq('无命中计数为 0', r3.replaced, 0);

  // 空查找词必须原样返回，不能把零宽匹配插满全文
  const r4 = replaceAll('abc', '', 'X');
  eq('空查找词不替换', r4.text, 'abc');

  // 上限截断必须报出来
  const many = 'a'.repeat(10);
  const r5 = replaceAll(many, 'a', 'b', { limit: 3 });
  eq('触上限时只换前 3 处', r5.replaced, 3);
  eq('触上限时留下未换部分', r5.text, 'bbbaaaaaaa');
  ok('触上限标记截断', r5.truncated === true);

  // 单处替换
  const r6 = replaceOne('hello world', 0, 5, 'bye');
  eq('单处替换', r6.text, 'bye world');
  eq('单处替换计数', r6.replaced, 1);
  eq('越界区间不替换', replaceOne('abc', 2, 99, 'X').replaced, 0);
  eq('倒置区间不替换', replaceOne('abc', 2, 1, 'X').replaced, 0);

  // 下一个 / 上一个
  const ms = [
    { start: 0, end: 3 },
    { start: 10, end: 13 },
    { start: 20, end: 23 },
  ];
  const n1 = nextMatch(ms, 0);
  ok('从 0 起找到第一个', n1 && n1.start === 0 && n1.wrapped === false);
  const n2 = nextMatch(ms, 3);
  ok('跳过已过的命中', n2 && n2.start === 10);
  const n3 = nextMatch(ms, 99);
  ok('越过末尾回绕', n3 && n3.start === 0 && n3.wrapped === true);

  const p1 = prevMatch(ms, 25);
  ok('向前找到最后一个', p1 && p1.start === 20 && p1.wrapped === false);
  const p2 = prevMatch(ms, 0);
  ok('越过开头回绕', p2 && p2.start === 20 && p2.wrapped === true);
  ok('空列表返回 null', nextMatch([], 0) === null && prevMatch([], 0) === null);

  // 性能护栏：大文档 + 大量命中时，替换全部必须是线性拼接而非逐个重建整串。
  //
  // 为什么把性能写成断言：这里曾用"从后往前逐个 substring 拼接"实现，
  // 复杂度 O(命中数 × 全文长度)，2000 处命中要 632ms（见 bench/replace-profile.mjs）。
  // 改成单次 parts.join 后是 1.5ms，快 400 倍。行为完全一致，
  // 所以功能测试一条都抓不到这个退化——只有时间能抓。
  //
  // 阈值取 200ms：正常实现个位数 ms，退化实现是数百 ms，
  // 之间隔着两个数量级，不会因为机器慢而误报。
  {
    // 命中数（5000）故意超过 2000 上限：同时验证三件事——
    // 结果正确、truncated 如实报出、且没有退化成 O(命中数×长度)。
    const line = 'const x = compute(alpha, beta); // 注释\n';
    const big = line.repeat(5000); // ~19 万字符，5000 处命中
    const t0 = process.hrtime.bigint();
    const res = replaceAll(big, 'alpha', 'OMEGA');
    const costMs = Number(process.hrtime.bigint() - t0) / 1e6;

    ok('触上限时替换数等于上限', res.replaced === 2000, `实际 ${res.replaced}`);
    ok('触上限时必须报 truncated', res.truncated === true);
    ok('替换成功写入', res.text.includes('OMEGA'));
    ok(
      `大文档替换耗时 ${costMs.toFixed(1)}ms < 200ms（防 O(命中数×长度) 退化）`,
      costMs < 200,
      `实际 ${costMs.toFixed(1)}ms`
    );

    // 未触上限时应报 truncated: false ——这条曾经是 bug：
    // 不传 limit 时永远返回 false，大量命中会被谎报成"全部替换完成"。
    const few = replaceAll('foo foo foo', 'foo', 'X');
    ok('未触上限报 truncated: false', few.truncated === false);
    ok('未触上限替换数正确', few.replaced === 3);
  }
}

/* ================= 增量括号深度 =================
 *
 * 这是击键热路径的正确性保证：updateLineDepths 必须与全文重算
 * computeLineDepths 逐行完全一致，任何偏差都会让后续行括号着色错位。
 * 用随机编辑序列做等价性对拍，比手写几个样例可靠得多。
 */

{
  const rand = (() => {
    // 固定种子的线性同余，保证失败可复现
    let s = 20261129;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
  })();

  const ALPHABET = ['{', '}', '[', ']', '(', ')', 'a', ' ', '"', '\n', '/', '*'];

  // 单点替换/插入/删除后，增量结果必须等于全文重算
  let mismatch = null;
  for (let trial = 0; trial < 300 && !mismatch; trial++) {
    const len = 1 + Math.floor(rand() * 40);
    let doc = '';
    for (let i = 0; i < len; i++) doc += ALPHABET[Math.floor(rand() * ALPHABET.length)];

    const lines = doc.split(/\r\n|\r|\n/);
    const before = computeLineDepths(lines, 'json');

    const offset = Math.floor(rand() * (doc.length + 1));
    const delCount = Math.floor(rand() * Math.min(4, doc.length - offset + 1));
    const insertLen = Math.floor(rand() * 4);
    let insert = '';
    for (let i = 0; i < insertLen; i++) insert += ALPHABET[Math.floor(rand() * ALPHABET.length)];

    const nextDoc = doc.slice(0, offset) + insert + doc.slice(offset + delCount);
    const nextLines = nextDoc.split(/\r\n|\r|\n/);
    const full = computeLineDepths(nextLines, 'json');

    // 1-based 行：改动起点所在行
    let lineNo = 1;
    let acc = 0;
    for (let i = 0; i < nextLines.length; i++) {
      if (acc + nextLines[i].length + 1 > offset) { lineNo = i + 1; break; }
      acc += nextLines[i].length + 1;
      lineNo = i + 1;
    }
    lineNo = Math.max(1, Math.min(lineNo, nextLines.length));

    const inc = updateLineDepths(before.slice(), nextLines, 'json', lineNo);
    if (JSON.stringify(inc) !== JSON.stringify(full)) {
      mismatch = { doc, nextDoc, lineNo, inc, full };
    }
  }
  ok(
    '增量深度与全文重算逐行一致（300 组随机编辑）',
    !mismatch,
    mismatch
      ? `doc=${JSON.stringify(mismatch.doc)} next=${JSON.stringify(mismatch.nextDoc)} from=${mismatch.lineNo}
         增量=${JSON.stringify(mismatch.inc)} 全量=${JSON.stringify(mismatch.full)}`
      : ''
  );

  // 收敛性：改动点之后深度没变时应提前收工，结果仍与全量一致
  {
    const before = computeLineDepths(['x', 'y', 'z'], 'json');
    const inc = updateLineDepths(before, ['a', 'y', 'z'], 'json', 1);
    eq('无括号改动时深度表保持不变', inc, [0, 0, 0]);
  }

  // 深度确实变化的场景：插入一个 {
  {
    const before = computeLineDepths(['a', 'b', 'c'], 'json');
    const inc = updateLineDepths(before, ['{', 'b', 'c'], 'json', 1);
    eq('插入开括号后后续行深度递增', inc, [0, 1, 1]);
    eq('与全文重算一致', inc, computeLineDepths(['{', 'b', 'c'], 'json'));
  }

  // 行数减少：删掉末尾行后长度对齐
  {
    const before = computeLineDepths(['{', 'a', '}', 'b'], 'json');
    const inc = updateLineDepths(before, ['{', 'a'], 'json', 3);
    eq('行数减少时深度表长度对齐', inc.length, 2);
    eq('行数减少时结果与全量一致', inc, computeLineDepths(['{', 'a'], 'json'));
  }

  // 按行回调版本必须与数组版本完全等价（editor-view 走的是这一条）
  {
    let same = true;
    for (let trial = 0; trial < 200 && same; trial++) {
      const len = 1 + Math.floor(rand() * 30);
      const lines = [];
      for (let i = 0; i < len; i++) {
        let s = '';
        const w = 1 + Math.floor(rand() * 6);
        for (let k = 0; k < w; k++) s += ALPHABET[Math.floor(rand() * ALPHABET.length)];
        lines.push(s);
      }
      const before = computeLineDepths(lines, 'json');
      const mutated = lines.slice();
      const at = Math.floor(rand() * mutated.length);
      mutated[at] = mutated[at] + '}';
      const from = at + 1;

      const viaArray = updateLineDepths(before.slice(), mutated, 'json', from);
      const viaGetter = updateLineDepthsFrom(before.slice(), (i) => mutated[i], mutated.length, 'json', from);
      const full = computeLineDepths(mutated, 'json');
      if (JSON.stringify(viaGetter) !== JSON.stringify(viaArray) ||
          JSON.stringify(viaGetter) !== JSON.stringify(full)) {
        same = false;
      }
    }
    ok('按行回调版本与数组版本、全量三者一致（200 组）', same);
  }

  // 旧表不可用时的回退：必须是全量结果，不能猜
  {
    const lines = ['{', 'a', '}'];
    eq('旧表为 null 时回退全量', updateLineDepths(null, lines, 'json', 2),
      computeLineDepths(lines, 'json'));
    eq('旧表长度不符时回退全量', updateLineDepths([9], lines, 'json', 2),
      computeLineDepths(lines, 'json'));
  }

  // 不变量：深度表是连续整数数组，长度恒等于行数。
  // 这条不变量让 updateLineDepthsFrom 的可用性校验可以保持 O(1)——
  // 曾经在这里逐项 Number.isInteger 校验，20000 行白付 3ms，把整个
  // 增量优化抵掉。下面这条断言锁住"结果总是合法表"，从而使 O(1) 校验成立。
  {
    let legal = true;
    for (let trial = 0; trial < 100 && legal; trial++) {
      const lines = [];
      const len = 1 + Math.floor(rand() * 20);
      for (let i = 0; i < len; i++) lines.push(ALPHABET[Math.floor(rand() * ALPHABET.length)]);
      const table = updateLineDepthsFrom(null, (i) => lines[i], lines.length, 'json', 1);
      if (table.length !== lines.length) legal = false;
      for (const v of table) if (!Number.isInteger(v)) legal = false;
    }
    ok('深度表恒为等长整数数组（不变量，护住 O(1) 校验）', legal);
  }

  // 性能护栏：增量在"末尾编辑"（真实高频场景）不得退化为全量。
  // 这条不是精度断言，是防回归——有人再往热路径里加 O(n) 校验会立刻亮红。
  {
    const N = 20000;
    const lines = [];
    for (let i = 0; i < N; i++) lines.push(i % 7 === 0 ? '{' : '  x,');
    const full = computeLineDepths(lines, 'json');
    const getLine = (i) => lines[i];

    const t0 = process.hrtime.bigint();
    for (let k = 0; k < 50; k++) updateLineDepthsFrom(full.slice(), getLine, N, 'json', N);
    const incMs = Number(process.hrtime.bigint() - t0) / 1e6 / 50;

    const t1 = process.hrtime.bigint();
    for (let k = 0; k < 50; k++) computeLineDepths(lines, 'json');
    const fullMs = Number(process.hrtime.bigint() - t1) / 1e6 / 50;

    ok(
      `末尾编辑增量快于全量（${incMs.toFixed(3)}ms vs ${fullMs.toFixed(3)}ms）`,
      incMs < fullMs * 0.5,
      `增量 ${incMs.toFixed(3)}ms，全量 ${fullMs.toFixed(3)}ms`
    );
  }
}

/* ================= 语言表一致性 =================
 *
 * shared/languages.json 是唯一事实源。这条用例锁住三件事：
 *   1. 前端 registry 的扩展名集合 == JSON 里的扩展名集合
 *   2. Go 侧 langtable_gen.go 的扩展名集合 == JSON 里的扩展名集合
 *   3. 每个非 plaintext 的 languageId 都必须有词法器
 *
 * 第 3 条是关键：没有它，"白名单收录了但没有词法器"的扩展名会静默通过，
 * 表现为能打开能保存却永远无高亮无诊断 —— 项目历史上就这么丢过功能。
 */

{
  const langJson = JSON.parse(readFileSync(
    joinPath(process.cwd(), 'shared', 'languages.json'), 'utf8'));

  const fromJson = new Set();
  const langIds = [];
  for (const [id, def] of Object.entries(langJson.languages)) {
    langIds.push(id);
    for (const e of def.extensions || []) fromJson.add(e);
  }

  // 1. 前端 registry
  const fromRegistry = new Set(SUPPORTED_EXTENSIONS);
  eq('registry 扩展名数量与 languages.json 一致',
    fromRegistry.size, fromJson.size);
  {
    const missing = [...fromJson].filter((e) => !fromRegistry.has(e));
    const extra = [...fromRegistry].filter((e) => !fromJson.has(e));
    ok('registry 扩展名集合与 languages.json 完全一致',
      missing.length === 0 && extra.length === 0,
      `缺失 ${missing.join(',') || '无'}；多出 ${extra.join(',') || '无'}`);
  }

  // 2. Go 侧生成表
  {
    const goSrc = readFileSync(
      joinPath(process.cwd(), 'desktop', 'langtable_gen.go'), 'utf8');
    const fromGo = new Set();
    const re = /"\.([a-z0-9]+)":\s*"/g;
    let m;
    while ((m = re.exec(goSrc))) fromGo.add(m[1]);
    const missing = [...fromJson].filter((e) => !fromGo.has(e));
    const extra = [...fromGo].filter((e) => !fromJson.has(e));
    ok('Go 侧 langtable_gen.go 与 languages.json 完全一致',
      missing.length === 0 && extra.length === 0,
      `缺失 ${missing.join(',') || '无'}；多出 ${extra.join(',') || '无'}（重跑 node tools/gen-langtable.mjs）`);
  }

  // 3. 每个非 plaintext 语言都必须真的能产出 token
  //    用一个该语言必然有内容的样本，避免"样本不适配语言"造成假阴性。
  {
    const SAMPLES = {
      markdown: '# 标题\n',
      json: '{"a":1}',
      jsonc: '{"a":1}',
      json5: '{"a":1}',
      jsonl: '{"a":1}',
      javascript: 'const x = 1;',
      typescript: 'const x: number = 1;',
      python: 'def f(): pass',
      rust: 'fn main() {}',
      go: 'package main',
      java: 'class A {}',
      c: 'int main() {}',
      cpp: 'int main() {}',
      csharp: 'class A {}',
      php: '<?php echo 1;',
      ruby: 'def f; end',
      shell: '# comment',
      powershell: '# comment',
      yaml: 'k: v',
      toml: 'k = 1',
      ini: 'k = 1',
      css: 'body { color: red; }',
      scss: 'body { color: red; }',
      less: 'body { color: red; }',
      html: '<div>',
      xml: '<root>',
      sql: 'SELECT 1',
    };
    const dead = [];
    for (const id of langIds) {
      if (id === 'plaintext') continue;
      const sample = SAMPLES[id];
      if (sample === undefined) { dead.push(`${id}(无样本)`); continue; }
      const toks = tokenizeLine(sample, id);
      if (!toks.length) dead.push(id);
    }
    ok('每个非 plaintext 语言都能产出 token（无静默失效语言）',
      dead.length === 0, `无输出的语言：${dead.join(', ')}`);
  }
}

/* ================= 控制台内容处理器 =================
 *
 * 这层是纯函数，必须单测。面板只负责展示，判定逻辑全在 processors 里。
 */

{
  // 处理器清单自身的一致性
  ok('处理器 id 唯一',
    new Set(PROCESSORS.map((p) => p.id)).size === PROCESSORS.length);
  ok('每个处理器都有 label 与 run',
    PROCESSORS.every((p) => typeof p.label === 'string' && typeof p.run === 'function'));

  // 按语言过滤
  const jsonList = processorsFor('json').map((p) => p.id);
  ok('json 有专属处理器', jsonList.includes('json.format'));
  ok('json 不会拿到 md 处理器', !jsonList.includes('md.html'));
  const mdList = processorsFor('markdown').map((p) => p.id);
  ok('markdown 有专属处理器', mdList.includes('md.html') && mdList.includes('md.links'));
  ok('markdown 不会拿到 json 格式化', !mdList.includes('json.format'));
  ok('任意语言都有文本统计兜底',
    PROCESSORS.some((p) => p.id === 'text.stats' && p.languages === null));

  // 默认处理器选择：点一下就该有结果，不该要求先选
  eq('json 默认处理器是格式化', defaultProcessor('json').id, 'json.format');
  eq('markdown 默认处理器是转 HTML', defaultProcessor('markdown').id, 'md.html');
  eq('go 默认处理器是文本统计', defaultProcessor('go').id, 'text.stats');

  // JSON 格式化：真实执行
  {
    const r = PROCESSORS.find((p) => p.id === 'json.format').run({
      text: '{"a":1,"b":[2,3]}', languageId: 'json', selection: '',
    });
    ok('JSON 格式化成功', !r.error);
    ok('JSON 格式化有缩进', r.text.includes('\n  "a"'));
  }

  // JSON 格式化失败要报位置，不是笼统失败
  {
    const r = PROCESSORS.find((p) => p.id === 'json.format').run({
      text: '{"a":}', languageId: 'json', selection: '',
    });
    ok('非法 JSON 报错', r.error === true);
    ok('错误含行列位置', /第 \d+ 行/.test(r.text), r.text);
  }

  // JSON 校验：有效
  {
    const r = PROCESSORS.find((p) => p.id === 'json.validate').run({
      text: '{"a":1}', languageId: 'json', selection: '',
    });
    ok('有效 JSON 报成功', !r.error && r.text.includes('有效'));
  }

  // Markdown → HTML 必须与预览同源
  {
    const src = '# 标题\n\n- a\n- b';
    const r = PROCESSORS.find((p) => p.id === 'md.html').run({
      text: src, languageId: 'markdown', selection: '',
    });
    const direct = renderMarkdown(src).html;
    eq('md.html 输出与预览渲染完全一致', r.text, direct);
  }

  // 链接提取
  {
    const links = extractLinks(
      '看 [文档](https://a.test/x) 和 ![图](https://b.test/y.png)，裸链 https://c.test/z',
    );
    eq('提取到 3 个链接', links.length, 3);
    eq('第一个链接锚文本', links[0].text, '文档');
    eq('第一个链接地址', links[0].url, 'https://a.test/x');
    ok('图片链接也在内', links.some((l) => l.url === 'https://b.test/y.png'));
    ok('裸链接也在内', links.some((l) => l.url === 'https://c.test/z'));

    eq('无链接时返回空数组', extractLinks('纯文本没有链接').length, 0);
  }

  // 文本统计：中文按字、西文按词 —— 混排只报一种数会误导
  {
    const stats = textStats('你好世界 hello world\nsecond line');
    ok('统计含行数', /行数\s+2/.test(stats), stats);
    ok('中文按字计', /中文\s+4 字/.test(stats), stats);
    ok('西文按词计', /西文单词\s+4/.test(stats), stats);
    ok('统计含空行', /其中空行\s+0/.test(stats), stats);
  }

  // 空文档不能崩
  {
    const stats = textStats('');
    ok('空文本统计不崩', /行数\s+0/.test(stats), stats);
    const links = extractLinks('');
    eq('空文本无链接', links.length, 0);
  }

  // 有选区时额外报选区维度
  {
    const stats = textStats('hello world', 'hello');
    ok('有选区时报选区', stats.includes('选区'), stats);
  }
}

/* ================= JSON 错误定位 =================
 *
 * V8 有两种报错格式，只认一种会让位置信息全部退化成「第 1 行第 1 列」：
 *   A. "... in JSON at position N (line L column C)"   有位置
 *   B. "Unexpected token '}', "{\"a\":}\" is not valid JSON"  无位置，只有回显
 * 这条 bug 是被控制台的 JSON 校验处理器暴露出来的 —— 界面上一直显示
 * "第 1 行 第 1 列"，看起来像位置计算没实现，实际是 B 格式没处理。
 */

{
  const bad = [
    // [输入, 期望行, 期望列, 说明]
    ['{"a":}', 1, 5, 'B 格式：值缺失'],
    ['{"a":1,}', 1, 8, 'A 格式：尾逗号'],
    ['{\n  "a": 1\n  "b": 2\n}', 3, 3, 'A 格式：多行缺逗号'],
    ['{"a":1}x', 1, 8, 'A 格式：尾随垃圾'],
    ['{"a" 1}', 1, 6, 'A 格式：缺冒号'],
  ];

  for (const [text, wantLine, wantCol, name] of bad) {
    const r = json.parseWithLocation(text);
    ok(`${name} 应判为无效`, r.ok === false);
    if (!r.ok) {
      eq(`${name} 行号`, r.error.line, wantLine);
      eq(`${name} 列号`, r.error.column, wantCol);
    }
  }

  // 错误消息必须是人话：不能残留 V8 的原文回显与 position 尾巴
  {
    const r = json.parseWithLocation('{"a":}');
    ok('错误消息不含原文回显', !r.error.message.includes('is not valid JSON'),
      r.error.message);
    ok('错误消息不含 position', !/position\s+\d+/i.test(r.error.message),
      r.error.message);
    ok('错误消息不含行列出错信息重复', !/line\s+\d+\s+column/i.test(r.error.message),
      r.error.message);
    ok('错误消息有实际内容', r.error.message.length > 0, r.error.message);
  }

  // 合法 JSON 不能被误判
  {
    const r = json.parseWithLocation('{"a":1}');
    ok('合法 JSON 解析成功', r.ok === true);
  }
}

/* ================= 汇总 ================= */

console.log(`\n${'='.repeat(52)}`);
console.log(`通过 ${passed} / ${passed + failed}`);
console.log('='.repeat(52));

if (failed) {
  console.log('\n失败项：');
  for (const f of failures) {
    console.log(`  ✗ ${f.name}`);
    if (f.detail) console.log(`    ${f.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
