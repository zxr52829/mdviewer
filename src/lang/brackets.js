/**
 * 括号配对：深度着色 + 配对查找 + 折叠范围。
 *
 * 对应 Trae / VS Code 的三件事：
 *   - bracketPairColorization：按嵌套深度给括号上不同颜色，颜色取自
 *     editorBracketHighlight.foreground1..3（默认金/紫/蓝，第 4 层起透明）
 *   - 括号配对定位：光标贴在某括号上时高亮它的伙伴
 *   - foldingRanges：可折叠区间（JSON 对象/数组、注释块）
 *
 * 关键约束：扫描必须识别字符串与注释，否则 `"{"` 里的花括号会污染深度，
 * 后续所有括号颜色全错。这一点和 json-service 的 foldRanges 同源。
 */

/** 官方前三层配色（dark 主题值） */
export const BRACKET_COLORS = ['#FFD700', '#DA70D6', '#179FFF'];

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };

/**
 * 扫描一行，产出每个括号的深度与配对信息。
 *
 * @param {string} line
 * @param {string} languageId
 * @param {number} startDepth 该行起始的嵌套深度（跨行传递）
 * @returns {{brackets:Array<{col:number,depth:number,ch:string,isOpen:boolean,partnerCol:number}>, endDepth:number}}
 */
export function scanLineBrackets(line, languageId, startDepth = 0) {
  const brackets = [];
  const stack = []; // 只存本行未闭合的括号：{ch, col, depth}
  let depth = startDepth;

  // 该语言是否支持注释
  const lineComment = languageId === 'json' || languageId === 'jsonc' ||
    languageId === 'json5' || languageId === 'javascript' || languageId === 'typescript' ||
    languageId === 'css' || languageId === 'scss' || languageId === 'less' ||
    languageId === 'go' || languageId === 'rust' || languageId === 'java' ||
    languageId === 'c' || languageId === 'cpp' || languageId === 'csharp';
  const blockComment = lineComment;

  let inString = false;
  let quote = '';
  let inBlock = false;

  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const n = line[i + 1];

    if (inBlock) {
      if (c === '*' && n === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) inString = false;
      continue;
    }

    if (blockComment && c === '/' && n === '*') {
      inBlock = true;
      i++;
      continue;
    }
    if (lineComment && c === '/' && n === '/') break; // 行注释到此结束

    if (c === '"' || c === "'" || c === '`') {
      inString = true;
      quote = c;
      continue;
    }

    if (OPEN[c]) {
      brackets.push({ col: i + 1, depth, ch: c, isOpen: true, partnerCol: -1 });
      stack.push({ ch: c, col: i + 1, depth, idx: brackets.length - 1 });
      depth++;
      continue;
    }
    if (CLOSE[c]) {
      // 就近匹配同类开括号；类型不符则忽略（容错优先，不报错）
      let hitIdx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].ch === CLOSE[c]) {
          hitIdx = k;
          break;
        }
      }
      if (hitIdx >= 0) {
        const openEntry = stack[hitIdx];
        stack.length = hitIdx;
        depth = openEntry.depth;
        brackets.push({ col: i + 1, depth: openEntry.depth, ch: c, isOpen: false, partnerCol: openEntry.col });
        brackets[openEntry.idx].partnerCol = i + 1;
      } else {
        // 孤立的闭括号：按当前深度着色，不改变层级
        brackets.push({ col: i + 1, depth: Math.max(0, depth - 1), ch: c, isOpen: false, partnerCol: -1 });
      }
    }
  }

  return { brackets, endDepth: depth };
}

/**
 * 把一行内所有括号的深度算出来，返回 col → depth 映射。
 * 用于渲染时给括号套色。
 *
 * @param {string} line
 * @param {string} languageId
 * @param {number} startDepth
 * @returns {{map:Map<number,{depth:number,ch:string}>, endDepth:number}}
 */
export function lineBracketDepths(line, languageId, startDepth) {
  const { brackets, endDepth } = scanLineBrackets(line, languageId, startDepth);
  const map = new Map();
  for (const b of brackets) map.set(b.col, { depth: b.depth, ch: b.ch });
  return { map, endDepth };
}

/**
 * 全书统计每行起始深度。JSON 这类有嵌套的语言需要逐行传递。
 *
 * @param {string[]} lines
 * @param {string} languageId
 * @returns {number[]} 每行起始深度
 */
export function computeLineDepths(lines, languageId) {
  const out = new Array(lines.length);
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    out[i] = depth;
    const res = scanLineBrackets(lines[i], languageId, depth);
    depth = res.endDepth;
  }
  return out;
}

/**
 * 增量重算每行起始深度（接受整行数组的便利形式）。
 *
 * 为什么必须有这个：全文重算在每次击键时都要 split 全文再扫 N 行，
 * 20000 行文件里单这一项就吃掉一帧预算。但括号深度是**前缀传递**的
 * —— 只改第 100 行，1..99 行的起始深度一个都没变，只有从 100 行往后
 * 可能变，且一旦某一行的起始深度回到旧值（深度重新收敛），后面全部不用动。
 *
 * 这不是"近似优化"：收敛判定用的就是旧表里的真值，结果与 computeLineDepths 完全一致
 * （由 test/run-tests.js 的 300 组随机编辑对拍锁定）。
 *
 * 本函数只是 updateLineDepthsFrom 的数组适配层，不含独立逻辑 ——
 * 两份实现会漂移，而这里的正确性依赖"只有一套收敛判定"。
 *
 * @param {number[]} prevDepths 上一次的深度表（会被原地改写并返回）
 * @param {string[]} lines 当前全文行
 * @param {string} languageId
 * @param {number} fromLine 1-based，第一个可能变化的行
 * @returns {number[]} 与 lines 等长的新深度表
 */
export function updateLineDepths(prevDepths, lines, languageId, fromLine) {
  return updateLineDepthsFrom(prevDepths, (i) => lines[i], lines.length, languageId, fromLine);
}

/**
 * 增量重算的通用内核：行内容按需取，不要求预先 split 全文。
 *
 * 为什么单独抽出来：编辑器里 getLines() 走的是全文 split，20000 行要
 * 2.3ms，比扫描本身还不可忽视。调用方（editor-view）最终走的是
 * PieceTree.getLineContent，按行取只碰改动点之后的少数行。
 *
 * @template {(i:number)=>string|undefined} GetLine
 * @param {number[]} prevDepths
 * @param {GetLine} getLine 0-based 行号 → 行文本
 * @param {number} lineCount
 * @param {string} languageId
 * @param {number} fromLine 1-based
 * @returns {number[]}
 */
export function updateLineDepthsFrom(prevDepths, getLine, lineCount, languageId, fromLine) {
  const n = lineCount;
  if (!n) return [];

  // 旧表可用性判定必须是 O(1)。
  //
  // 曾经在这里遍历全表做 Number.isInteger 逐个校验，结果这条校验本身就是
  // O(n)，把增量优化全部抵掉（20000 行白付 3ms）。正确做法是信任不变量：
  // 本函数是深度表唯一的写入方，写入的永远是整数；null/长度不符两种情况
  // 用 O(1) 判据覆盖即可，剩下的"表内空洞"只有外部代码直接篡改才会出现，
  // 而那不属于需要防御的范围。
  const usable = Array.isArray(prevDepths) && prevDepths.length === n;

  const out = usable ? prevDepths : new Array(n);
  if (!usable) {
    let d = 0;
    for (let i = 0; i < n; i++) {
      out[i] = d;
      d = scanLineBrackets(getLine(i) || '', languageId, d).endDepth;
    }
    return out;
  }

  const start = Math.max(1, Math.min(fromLine || 1, n));
  // 起点深度只由「上一行的重新扫描结果」决定。绝不能直接取 out[start-2]
  // 当已知值：它的行号没变，但内容可能已经不同。
  let depth = 0;
  if (start > 1) {
    const prevStart = start - 2;
    depth = scanLineBrackets(getLine(prevStart) || '', languageId, out[prevStart]).endDepth;
  }

  for (let i = start - 1; i < n; i++) {
    // 收敛判定：本行起始深度与旧值相同 → 从这里往后前缀完全一致，可以收工。
    // 比较必须在赋值之前。注意 out[i] 只用于比较，不能拿去当结果。
    if (i > start - 1 && out[i] === depth) return out;

    out[i] = depth;
    depth = scanLineBrackets(getLine(i) || '', languageId, depth).endDepth;
  }
  return out;
}

/**
 * 找某位置所属的括号及其配对。
 * 对应 VS Code 的 matchBracket 命令（Ctrl+Shift+\）。
 *
 * @param {string} text 全文
 * @param {number} offset 光标偏移
 * @param {string} languageId
 * @param {(offset:number)=>{line:number,column:number}} offsetToPosition
 * @returns {{open:{line,column}, close:{line,column}}|null}
 */
export function findMatchingBracket(text, offset, languageId, offsetToPosition) {
  // 先看光标处，其次看光标左侧（编辑器惯常行为）
  const candidates = [offset, offset - 1].filter((o) => o >= 0 && o < text.length);
  for (const off of candidates) {
    const ch = text[off];
    if (!OPEN[ch] && !CLOSE[ch]) continue;

    const isOpen = !!OPEN[ch];
    const wantClose = isOpen;
    const target = isOpen ? OPEN[ch] : CLOSE[ch];

    let depth = 0;
    let inString = false;
    let quote = '';

    // 向对应方向扫描，计数抵消
    const step = isOpen ? 1 : -1;
    for (let i = off; i >= 0 && i < text.length; i += step) {
      const c = text[i];
      // 字符串内的括号不参与配对（简化：逐字符判定，不处理跨行字符串）
      if (c === '"' || c === "'" || c === '`') {
        if (!inString) {
          inString = true;
          quote = c;
        } else if (c === quote && text[i - 1] !== '\\') {
          inString = false;
        }
        continue;
      }
      if (inString) continue;

      if (i === off) continue; // 跳过起点自身

      if (wantClose) {
        if (c === ch) depth++;
        else if (c === target) {
          if (depth === 0) {
            return {
              open: isOpen ? offsetToPosition(off) : offsetToPosition(i),
              close: isOpen ? offsetToPosition(i) : offsetToPosition(off),
            };
          }
          depth--;
        }
      } else {
        if (c === ch) depth++;
        else if (c === target) {
          if (depth === 0) {
            return {
              open: offsetToPosition(i),
              close: offsetToPosition(off),
            };
          }
          depth--;
        }
      }
    }
  }
  return null;
}
