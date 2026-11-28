/**
 * 高亮器：按语言把一行切成带类型的 token。
 *
 * Trae 用两套机制：
 *   - 原生层：vscode-textmate + oniguruma.wasm 跑 tmLanguage 语法
 *   - webview 层：Monarch / highlight.js 之类做轻量 tokenize
 *
 * 这里取第三种：手写小状态机。理由不是"更简单"，而是 tmLanguage 的本质
 * 就是状态机 —— begin/end 配对、captures 分层。用一张平铺的正则表做
 * 同样的工作会踩两类坑，本项目都实际踩过：
 *   1. 宽匹配抢占窄匹配（`[^"\]+` 把整段吞成字符串）
 *   2. 前后文依赖无法表达（引号要区分"键名的引号"与"值的引号"）
 * 状态机天然解决这两点。
 *
 * 输出的 token type 命名对齐 tmLanguage scope，保证着色语义与原版一致：
 *   support.type.property-name.json → key
 *   string.quoted.double.json       → string
 *   punctuation.definition.string   → punct
 *   constant.character.escape.json  → escape
 *   markup.bold.markdown            → bold
 *   punctuation.definition.bold     → markup-sign
 *   ……
 *
 * 关键设计：区分「标记符」与「内容」。`**bold**` 里的 `**` 是标点、
 * `bold` 是内容，两者不同色 —— 这是原版看起来层次分明的真正原因。
 */

/** token 类型 → CSS class 后缀（tk-<type>） */
const T = {
  KEYWORD: 'keyword',
  STRING: 'string',
  NUMBER: 'number',
  COMMENT: 'comment',
  PROPERTY: 'property',
  TAG: 'tag',
  ATTR: 'attr',
  HEADING: 'heading',
  BOLD: 'bold',
  ITALIC: 'italic',
  CODE: 'code',
  LINK: 'link',
  PUNCT: 'punct',
  BOOL: 'bool',
  KEY: 'key',
  MARKUP_SIGN: 'markup-sign',
  LINK_TEXT: 'link-text',
  LINK_URL: 'link-url',
  CODE_LANG: 'code-lang',
  ESCAPE: 'escape',
  OPERATOR: 'operator',
};

/* ================= JSON ================= */

/** JSON 行扫描：字符级状态机，逐字符推进 */
function tokenizeJson(line) {
  const out = [];
  let i = 0;
  const n = line.length;

  const push = (start, end, type) => {
    if (end > start) out.push({ start, end, type });
  };

  while (i < n) {
    const c = line[i];

    // 空白跳过（不着色）
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }

    // 行注释
    if (c === '/' && line[i + 1] === '/') {
      push(i, n, T.COMMENT);
      break;
    }

    // 块注释（单行内）
    if (c === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      push(i, stop, T.COMMENT);
      i = stop;
      continue;
    }

    // 字符串：判断是键名还是值
    if (c === '"') {
      const start = i;
      i++;
      // 扫描到未转义的闭合引号
      while (i < n) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      const end = i;

      // 向后看第一个非空白字符：是冒号则为键名
      let k = end;
      while (k < n && (line[k] === ' ' || line[k] === '\t')) k++;
      const isKey = line[k] === ':';

      // 引号单独作标点，内容按键名/值着色，转义再细分
      push(start, start + 1, T.PUNCT);
      tokenizeStringBody(line, start + 1, end - 1, isKey ? T.KEY : T.STRING, out);
      push(end - 1, end, T.PUNCT);
      continue;
    }

    // 数字
    if (c === '-' || (c >= '0' && c <= '9')) {
      const start = i;
      if (line[i] === '-') i++;
      while (i < n && line[i] >= '0' && line[i] <= '9') i++;
      if (line[i] === '.') {
        i++;
        while (i < n && line[i] >= '0' && line[i] <= '9') i++;
      }
      if (line[i] === 'e' || line[i] === 'E') {
        i++;
        if (line[i] === '+' || line[i] === '-') i++;
        while (i < n && line[i] >= '0' && line[i] <= '9') i++;
      }
      push(start, i, T.NUMBER);
      continue;
    }

    // true / false / null
    if (line.startsWith('true', i) || line.startsWith('null', i)) {
      const len = line.startsWith('true', i) ? 4 : 4;
      push(i, i + len, T.BOOL);
      i += len;
      continue;
    }
    if (line.startsWith('false', i)) {
      push(i, i + 5, T.BOOL);
      i += 5;
      continue;
    }

    // 结构标点
    if (c === '{' || c === '}' || c === '[' || c === ']') {
      push(i, i + 1, T.PUNCT);
      i++;
      continue;
    }
    if (c === ',' || c === ':') {
      push(i, i + 1, T.OPERATOR);
      i++;
      continue;
    }

    i++;
  }

  return out;
}

/** 字符串内部：把转义序列单独切出来，其余按 baseType 着色 */
function tokenizeStringBody(line, from, to, baseType, out) {
  let i = from;
  let plainStart = from;

  const flush = (end) => {
    if (end > plainStart) out.push({ start: plainStart, end, type: baseType });
  };

  while (i < to) {
    if (line[i] === '\\') {
      flush(i);
      const escEnd = Math.min(to, i + 2);
      out.push({ start: i, end: escEnd, type: T.ESCAPE });
      i = escEnd;
      plainStart = i;
      continue;
    }
    i++;
  }
  flush(to);
}

/* ================= Markdown ================= */

/** Markdown 行扫描：处理行首结构 + 行内标记 */
function tokenizeMarkdown(line) {
  const out = [];
  const n = line.length;
  const push = (start, end, type) => {
    if (end > start) out.push({ start, end, type });
  };

  let i = 0;

  // ---- 行首结构 ----
  const indent = /^ {0,3}/.exec(line)[0].length;

  // 标题
  const heading = /^(#{1,6})(?=[ \t])/.exec(line.slice(indent));
  if (heading) {
    push(indent, indent + heading[1].length, T.MARKUP_SIGN);
    push(indent + heading[1].length, n, T.HEADING);
    return out;
  }

  // 围栏代码块
  const fence = /^(```|~~~)([\w+#-]*)/.exec(line.slice(indent));
  if (fence) {
    push(indent, indent + 3, T.MARKUP_SIGN);
    if (fence[2]) push(indent + 3, indent + 3 + fence[2].length, T.CODE_LANG);
    const restStart = indent + 3 + fence[2].length;
    if (restStart < n) push(restStart, n, T.CODE);
    return out;
  }

  // 分隔线
  if (/^(?:-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line.slice(indent))) {
    push(indent, n, T.MARKUP_SIGN);
    return out;
  }

  // 引用
  if (line[indent] === '>') {
    push(indent, indent + 1, T.MARKUP_SIGN);
    push(indent + 1, n, T.COMMENT);
    return out;
  }

  // 列表标记
  const list = /^(?:[-*+]|\d+\.)(?=[ \t])/.exec(line.slice(indent));
  if (list) {
    push(indent, indent + list[0].length, T.MARKUP_SIGN);
    i = indent + list[0].length;
  } else {
    i = 0;
  }

  // ---- 行内标记 ----
  while (i < n) {
    const c = line[i];

    // 行内代码：反引号 / 内容 / 反引号
    if (c === '`') {
      const close = line.indexOf('`', i + 1);
      if (close > i) {
        push(i, i + 1, T.MARKUP_SIGN);
        push(i + 1, close, T.CODE);
        push(close, close + 1, T.MARKUP_SIGN);
        i = close + 1;
        continue;
      }
      push(i, i + 1, T.MARKUP_SIGN);
      i++;
      continue;
    }

    // 粗体 **...** 或 __...__
    if ((c === '*' || c === '_') && line[i + 1] === c) {
      const marker = c + c;
      const close = line.indexOf(marker, i + 2);
      if (close > i + 1) {
        push(i, i + 2, T.MARKUP_SIGN);
        push(i + 2, close, T.BOLD);
        push(close, close + 2, T.MARKUP_SIGN);
        i = close + 2;
        continue;
      }
    }

    // 斜体 *...* 或 _..._
    if (c === '*' || c === '_') {
      const close = line.indexOf(c, i + 1);
      if (close > i) {
        push(i, i + 1, T.MARKUP_SIGN);
        push(i + 1, close, T.ITALIC);
        push(close, close + 1, T.MARKUP_SIGN);
        i = close + 1;
        continue;
      }
      push(i, i + 1, T.MARKUP_SIGN);
      i++;
      continue;
    }

    // 删除线
    if (c === '~' && line[i + 1] === '~') {
      const close = line.indexOf('~~', i + 2);
      if (close > i + 1) {
        push(i, i + 2, T.MARKUP_SIGN);
        push(i + 2, close, T.ITALIC);
        push(close, close + 2, T.MARKUP_SIGN);
        i = close + 2;
        continue;
      }
    }

    // 链接 / 图片：[文字](地址)
    const isImage = c === '!' && line[i + 1] === '[';
    const isLink = c === '[';
    if (isImage || isLink) {
      const bracketStart = isImage ? i + 1 : i;
      const closeBracket = line.indexOf(']', bracketStart + 1);
      if (closeBracket > bracketStart && line[closeBracket + 1] === '(') {
        const closeParen = line.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket) {
          if (isImage) push(i, i + 1, T.MARKUP_SIGN);
          push(bracketStart, bracketStart + 1, T.MARKUP_SIGN);
          push(bracketStart + 1, closeBracket, T.LINK_TEXT);
          push(closeBracket, closeBracket + 1, T.MARKUP_SIGN);
          push(closeBracket + 1, closeBracket + 2, T.MARKUP_SIGN);
          push(closeBracket + 2, closeParen, T.LINK_URL);
          push(closeParen, closeParen + 1, T.MARKUP_SIGN);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 内联 HTML
    if (c === '<') {
      const close = line.indexOf('>', i + 1);
      if (close > i) {
        push(i, close + 1, T.TAG);
        i = close + 1;
        continue;
      }
    }

    i++;
  }

  return out;
}

/* ================= 其余语言的通用扫描 ================= */

/** 通用正则扫描（js/python/css 等，无需区分标记符） */
function makeRegexScanner(rules) {
  return (line) => {
    const out = [];
    let pos = 0;
    const len = line.length;

    while (pos < len) {
      let matched = false;
      for (const rule of rules) {
        rule.re.lastIndex = pos;
        const m = rule.re.exec(line);
        if (m && m.index === pos && m[0].length > 0) {
          if (rule.type) out.push({ start: pos, end: pos + m[0].length, type: rule.type });
          pos += m[0].length;
          matched = true;
          break;
        }
      }
      if (!matched) pos++;
    }
    return out;
  };
}

const jsRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /\/\*[\s\S]*?\*\//y, type: T.COMMENT },
  { re: /`(?:[^`\\]|\\.)*`/y, type: T.STRING },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  {
    re: /\b(?:const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|super|this|import|export|from|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|delete|void|yield|static|get|set)\b/y,
    type: T.KEYWORD,
  },
  { re: /\b(?:true|false|null|undefined|NaN|Infinity)\b/y, type: T.BOOL },
  { re: /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y, type: T.NUMBER },
];

const cssRules = [
  { re: /\/\*[\s\S]*?\*\//y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  { re: /#[0-9a-fA-F]{3,8}\b/y, type: T.NUMBER },
  { re: /\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg|fr)\b/y, type: T.NUMBER },
  { re: /--[A-Za-z0-9_-]+/y, type: T.PROPERTY },
  { re: /[A-Za-z-]+(?=\s*:)/y, type: T.KEY },
];

const shellRules = [
  { re: /#[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'[^']*'/y, type: T.STRING },
  {
    re: /\b(?:if|then|else|elif|fi|for|in|do|done|while|case|esac|function|return|export|local|echo|exit|source|set)\b/y,
    type: T.KEYWORD,
  },
  { re: /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/y, type: T.PROPERTY },
];

const yamlRules = [
  { re: /#[^\n]*/y, type: T.COMMENT },
  { re: /^[ \t-]*[A-Za-z0-9_.-]+(?=\s*:)/y, type: T.KEY },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'[^']*'/y, type: T.STRING },
  { re: /\b(?:true|false|null|yes|no|on|off)\b/y, type: T.BOOL },
  { re: /-?\b\d+(?:\.\d+)?\b/y, type: T.NUMBER },
];

const pythonRules = [
  { re: /#[^\n]*/y, type: T.COMMENT },
  { re: /"""[\s\S]*?"""/y, type: T.STRING },
  { re: /'''[\s\S]*?'''/y, type: T.STRING },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  {
    re: /\b(?:def|class|return|if|elif|else|for|while|import|from|as|with|try|except|finally|raise|pass|break|continue|lambda|yield|global|nonlocal|assert|del|is|not|and|or|async|await)\b/y,
    type: T.KEYWORD,
  },
  { re: /\b(?:True|False|None)\b/y, type: T.BOOL },
  { re: /\b\d+(?:\.\d+)?\b/y, type: T.NUMBER },
];

/* ================= 无词法器语言的规则表 =================
 *
 * 背景：registry.js 早就把 go / rust / java / c / cpp / csharp / php / ruby
 * 映射成了 languageId，但 SCANNERS 表里一直没有对应项，scannerFor 走
 * `|| (() => [])` 兜底返回空数组 —— 这些文件**从来没有过高亮**，
 * 整行当纯文本画。所以「主题再好看也单调」的根因在这，不在配色。
 *
 * 规则顺序有硬约束：注释 → 字符串 → 关键字 → 字面量 → 数字。
 * makeRegexScanner 是「以当前位点为起点逐个 rule 试」，先命中的类型优先，
 * 所以字符串里的关键字必须先被字符串规则吃掉。
 *
 * 已知边界（都是刻意取舍）：
 *   - 不做跨行字符串/块注释。makeRegexScanner 按行喂，`/* … *&#47;` 跨行
 *     会只在起始行着色。跨行要状态机，与现有架构不符，收益不抵改动面。
 *   - 不识别类型名、函数名。`Foo`、`DoThing` 一律保持默认前景色。
 *     要做就得维护词表，那是语言服务的工作，不是高亮器的。
 *   - Go 的 `:=`、`->` 之类多字符运算符统一走 operator 类型。
 */

const goRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  // 单行内闭合的块注释。跨行的做不到 —— makeRegexScanner 按行喂，
  // 没有跨行状态。`/* 多行` 会在起始行之后失效，这是已声明的边界。
  { re: /\/\*[\s\S]*?\*\//y, type: T.COMMENT },
  { re: /`[^`]*`/y, type: T.STRING },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  {
    re: /\b(?:package|import|func|var|const|type|struct|interface|map|chan|go|defer|select|case|default|switch|if|else|for|range|break|continue|return|fallthrough|goto)\b/y,
    type: T.KEYWORD,
  },
  // 内置类型与常用内建函数：Go 里它们没有专门语法，但不上色会显得整片发白
  {
    re: /\b(?:bool|byte|rune|string|int|int8|int16|int32|int64|uint|uint8|uint16|uint32|uint64|uintptr|float32|float64|complex64|complex128|error|any)\b/y,
    type: T.KEY,
  },
  {
    re: /\b(?:make|new|len|cap|append|copy|delete|panic|recover|print|println|close|real|imag|complex)\b/y,
    type: T.BOOL, // 借用 bool 的蓝色系，避免再开一个 token 变量
  },
  { re: /\b(?:true|false|nil|iota)\b/y, type: T.BOOL },
  // 函数调用名：`Foo(` 里 Foo 着色。实测一屏白色标识符太多会显得「没上色」，
  // 这条把调用点从白片里挑出来，观感提升最明显。
  // 追加 (?=\() 前瞻，所以不会把 `if (` 这类关键字误吃进来（关键字规则在前，先命中）。
  { re: /\b[A-Za-z_]\w*(?=\s*\()/y, type: T.PROPERTY },
  { re: /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y, type: T.NUMBER },
  { re: /:=|<-|\.\.\.|==|!=|<=|>=|&&|\|\||[+\-*/%&|^<>!]=?/y, type: T.OPERATOR },
];

const rustRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)'/y, type: T.STRING },
  {
    re: /\b(?:fn|let|mut|const|static|struct|enum|trait|impl|for|while|loop|if|else|match|return|break|continue|use|mod|pub|crate|super|self|Self|where|async|await|move|ref|dyn|unsafe|extern|as|in|type)\b/y,
    type: T.KEYWORD,
  },
  {
    re: /\b(?:i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64|bool|char|str|String|Vec|Option|Result|Box|Rc|Arc|HashMap|HashSet)\b/y,
    type: T.KEY,
  },
  { re: /\b(?:true|false|None|Some|Ok|Err)\b/y, type: T.BOOL },
  { re: /\b\d+(?:\.\d+)?(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))?\b/y, type: T.NUMBER },
  { re: /->|=>|::|==|!=|<=|>=|&&|\|\||[+\-*/%&|^<>!]=?/y, type: T.OPERATOR },
];

const javaRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)'/y, type: T.STRING },
  {
    re: /\b(?:package|import|public|private|protected|static|final|abstract|synchronized|volatile|transient|native|class|interface|enum|extends|implements|new|return|if|else|for|while|do|switch|case|default|break|continue|try|catch|finally|throw|throws|this|super|instanceof|record|sealed|permits|var)\b/y,
    type: T.KEYWORD,
  },
  {
    re: /\b(?:void|boolean|byte|char|short|int|long|float|double|String|Object|Integer|Long|Double|Boolean|List|Map|Set|ArrayList|HashMap)\b/y,
    type: T.KEY,
  },
  { re: /\b(?:true|false|null)\b/y, type: T.BOOL },
  { re: /\b\d+(?:\.\d+)?(?:[fFdDlL])?\b/y, type: T.NUMBER },
  { re: /->|::|==|!=|<=|>=|&&|\|\||[+\-*/%&|^<>!]=?/y, type: T.OPERATOR },
];

const cRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)'/y, type: T.STRING },
  {
    re: /\b(?:auto|break|case|const|continue|default|do|else|enum|extern|for|goto|if|inline|register|restrict|return|sizeof|static|struct|switch|typedef|union|volatile|while|class|namespace|template|public|private|protected|virtual|override|new|delete|try|catch|throw|using|constexpr|nullptr|operator|friend|explicit|noexcept|decltype|concept|requires|co_await|co_return|co_yield)\b/y,
    type: T.KEYWORD,
  },
  {
    re: /\b(?:void|bool|char|short|int|long|float|double|signed|unsigned|size_t|ssize_t|int8_t|int16_t|int32_t|int64_t|uint8_t|uint16_t|uint32_t|uint64_t|wchar_t|char8_t|char16_t|char32_t|std|string|vector|map|set|unique_ptr|shared_ptr)\b/y,
    type: T.KEY,
  },
  { re: /\b(?:true|false|nullptr|NULL)\b/y, type: T.BOOL },
  { re: /\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[uUlLfF]*\b/y, type: T.NUMBER },
  { re: /#\s*[a-z]+/y, type: T.OPERATOR }, // 预处理指令
  { re: /->|::|==|!=|<=|>=|&&|\|\||[+\-*/%&|^<>!]=?/y, type: T.OPERATOR },
];

const csharpRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)'/y, type: T.STRING },
  {
    re: /\b(?:using|namespace|class|interface|struct|enum|record|public|private|protected|internal|static|readonly|const|virtual|override|abstract|sealed|partial|async|await|new|return|if|else|for|foreach|while|do|switch|case|default|break|continue|try|catch|finally|throw|this|base|is|as|in|out|ref|params|where|yield|lock|unchecked|checked)\b/y,
    type: T.KEYWORD,
  },
  {
    re: /\b(?:void|bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|object|string|dynamic|var|Task|List|Dictionary|IEnumerable|Span|Memory)\b/y,
    type: T.KEY,
  },
  { re: /\b(?:true|false|null)\b/y, type: T.BOOL },
  { re: /\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[fFdDmMuUlL]*\b/y, type: T.NUMBER },
  { re: /=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.|[+\-*/%&|^<>!]=?|::/y, type: T.OPERATOR },
];

const phpRules = [
  { re: /\/\/[^\n]*/y, type: T.COMMENT },
  { re: /#[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  {
    re: /\b(?:abstract|and|array|as|break|callable|case|catch|class|clone|const|continue|declare|default|do|echo|else|elseif|empty|enddeclare|endfor|endforeach|endif|endswitch|endwhile|enum|extends|final|finally|fn|for|foreach|function|global|goto|if|implements|include|include_once|instanceof|insteadof|interface|isset|list|match|namespace|new|or|print|private|protected|public|readonly|require|require_once|return|static|switch|throw|trait|try|unset|use|var|while|xor|yield)\b/y,
    type: T.KEYWORD,
  },
  {
    re: /\b(?:bool|int|float|string|array|object|mixed|void|never|iterable|callable|self|parent|static)\b/y,
    type: T.KEY,
  },
  { re: /\b(?:true|false|null|TRUE|FALSE|NULL)\b/y, type: T.BOOL },
  { re: /\$[A-Za-z_][\w]*/y, type: T.PROPERTY }, // PHP 变量必须带 $，单独上色很直观
  { re: /\b\d+(?:\.\d+)?\b/y, type: T.NUMBER },
  { re: /->|=>|::|==|!=|===|!==|<=|>=|&&|\|\||\?\?|[+\-*/%.]=?/y, type: T.OPERATOR },
];

const rubyRules = [
  { re: /#[^\n]*/y, type: T.COMMENT },
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
  { re: /:[A-Za-z_]\w*[?!]?/y, type: T.PROPERTY }, // 符号 :foo
  {
    re: /\b(?:alias|and|begin|break|case|class|def|defined|do|else|elsif|end|ensure|false|for|if|in|module|next|nil|not|or|redo|rescue|retry|return|self|super|then|true|undef|unless|until|when|while|yield|require|require_relative|attr_accessor|attr_reader|attr_writer|private|protected|public|include|extend|lambda|proc)\b/y,
    type: T.KEYWORD,
  },
  { re: /\b(?:true|false|nil)\b/y, type: T.BOOL },
  { re: /\b\d+(?:\.\d+)?\b/y, type: T.NUMBER },
  { re: /==|!=|<=>|=~|!~|<=|>=|&&|\|\||\.\.\.|\.\.|=>|[+\-*/%]=?/y, type: T.OPERATOR },
];

/* SQL：大小写不敏感，规则全部带 i 标志。
 *
 * 与其他语言规则表的结构差异：SQL 的关键字、函数、类型三个词表
 * 必须按「长词优先」排列，否则 `ORDER` 会先被 `OR` 吃掉、
 * `INTERVAL` 被 `INT` 吃掉 —— 因为 makeRegexScanner 是正则前缀匹配，
 * 位置对了就停，不会去比较哪个匹配更长。
 * 这里的做法是：把可能互为前缀的词各写一条独立规则，长的在前。
 */
const sqlRules = [
  { re: /--[^\n]*/y, type: T.COMMENT },
  { re: /\/\*[\s\S]*?\*\//y, type: T.COMMENT },
  { re: /'(?:[^'\\]|\\.|'')*'/y, type: T.STRING },   // SQL 用 '' 转义单引号
  { re: /"(?:[^"\\]|\\.)*"/y, type: T.STRING },       // 标识符引用（MySQL 默认）
  { re: /`(?:[^`]|``)*`/y, type: T.STRING },          // MySQL 反引号标识符
  // 长前缀词先出，避免被短词截断
  {
    re: /\b(?:INTERVAL|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|CHARACTER|VARCHAR|NVARCHAR|DECIMAL|NUMERIC|SERIAL|BIGSERIAL|BOOLEAN|TIMESTAMP|DATETIME|SMALLINT|BIGINT|TINYINT|MEDIUMINT|UNSIGNED|DISTINCT|EXISTS|BETWEEN|UNION|ALL|CASE|WHEN|THEN|ELSE|END|IF|LOOP|RETURN|RETURNS)\b/y,
    type: T.KEY,
  },
  {
    re: /\b(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TRUNCATE|TABLE|VIEW|INDEX|DATABASE|SCHEMA|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|ON|USING|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|AS|AND|OR|NOT|NULL|IS|IN|LIKE|ILIKE|PRIMARY|KEY|FOREIGN|REFERENCES|CONSTRAINT|UNIQUE|DEFAULT|AUTO_INCREMENT|AUTOINCREMENT|CHECK|CASCADE|RESTRICT|BEGIN|COMMIT|ROLLBACK|TRANSACTION|GRANT|REVOKE|WITH|RECURSIVE|OVER|PARTITION|WINDOW|ASC|DESC|EXPLAIN|ANALYZE|VACUUM|IF|EXISTS|ADD|COLUMN|CONVERT|CAST|COALESCE|NULLIF|GREATEST|LEAST)\b/iy,
    type: T.KEYWORD,
  },
  { re: /\b(?:TRUE|FALSE|NULL)\b/iy, type: T.BOOL },
  { re: /\b(?:COUNT|SUM|AVG|MIN|MAX|ABS|ROUND|CEIL|FLOOR|LENGTH|SUBSTRING|TRIM|UPPER|LOWER|REPLACE|CONCAT|NOW|DATE|YEAR|MONTH|DAY|HOUR|MINUTE|SECOND|ROW_NUMBER|RANK|DENSE_RANK|LAG|LEAD|NTILE)\s*(?=\()/iy, type: T.PROPERTY },
  { re: /\b\d+(?:\.\d+)?\b/y, type: T.NUMBER },
  { re: /<>|!=|<=|>=|\|\||::|[=<>+\-*/%]/y, type: T.OPERATOR },
  { re: /@[A-Za-z_]\w*/y, type: T.PROPERTY },  // 变量（SQL Server / MySQL 会话变量）
];

const htmlRules = [
  { re: /<!--[\s\S]*?-->/y, type: T.COMMENT },
  { re: /<\/?[a-zA-Z][a-zA-Z0-9-]*/y, type: T.TAG },
  { re: /[a-zA-Z-]+(?==)/y, type: T.ATTR },
  { re: /'(?:[^'\\]|\\.)*'/y, type: T.STRING },
];

/* ================= 分发 ================= */

const SCANNERS = {
  markdown: tokenizeMarkdown,
  json: tokenizeJson,
  jsonc: tokenizeJson,
  json5: tokenizeJson,
  jsonl: tokenizeJson,
  javascript: makeRegexScanner(jsRules),
  typescript: makeRegexScanner(jsRules),
  css: makeRegexScanner(cssRules),
  scss: makeRegexScanner(cssRules),
  less: makeRegexScanner(cssRules),
  shell: makeRegexScanner(shellRules),
  powershell: makeRegexScanner(shellRules),
  yaml: makeRegexScanner(yamlRules),
  toml: makeRegexScanner(yamlRules),
  ini: makeRegexScanner(yamlRules),
  python: makeRegexScanner(pythonRules),
  html: makeRegexScanner(htmlRules),
  xml: makeRegexScanner(htmlRules),
  // 以下八种此前注册了 languageId 却没有词法器，scannerFor 兜底返回空数组，
  // 整行当纯文本渲染 —— 这是「Go 文件看着单调」的真正原因，不是配色问题。
  go: makeRegexScanner(goRules),
  rust: makeRegexScanner(rustRules),
  java: makeRegexScanner(javaRules),
  c: makeRegexScanner(cRules),
  cpp: makeRegexScanner(cRules),
  csharp: makeRegexScanner(csharpRules),
  php: makeRegexScanner(phpRules),
  ruby: makeRegexScanner(rubyRules),
  // 最后补的一种：registry 第 50 行把 .sql 映射成 'sql'，但一直没有词法器。
  sql: makeRegexScanner(sqlRules),
};

const scannerCache = new Map();

function scannerFor(languageId) {
  if (scannerCache.has(languageId)) return scannerCache.get(languageId);
  const fn = SCANNERS[languageId] || (() => []);
  scannerCache.set(languageId, fn);
  return fn;
}

/**
 * 高亮一行。
 * @param {string} line
 * @param {string} languageId
 * @returns {Array<{start:number,end:number,type:string}>}
 */
export function tokenizeLine(line, languageId) {
  if (!line) return [];
  return scannerFor(languageId)(line);
}

/* ================= HTML 渲染 ================= */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ESC[c]);
}

/**
 * 把 token、查找命中、括号深度三层标记合成 HTML。
 *
 * 三层各自独立：
 *   - token：语法着色，span.tk-*
 *   - match：查找命中底色，字符级
 *   - bracket：括号按嵌套深度着色，字符级，最多 3 层
 *
 * 做法：取所有边界点的并集切段，逐段判断自己属于哪个 token、是否命中、
 * 是不是括号，再拼出正确嵌套。三层边界不对齐时如果逐层包 span，
 * 会把彼此的着色切断或互相覆盖。
 *
 * @param {string} line
 * @param {string} languageId
 * @param {Uint8Array|null} mask 逐字符命中标记，1 = 命中
 * @param {Map<number,{depth:number,ch:string}>|null} bracketMap col(1-based) → 括号信息
 * @param {{matchCol:number,partnerCol:number}|null} bracketHighlight 当前高亮的括号对
 */
export function renderLineHtml(line, languageId, mask, bracketMap, bracketHighlight) {
  if (!line) return '';

  const hasBrackets = !!bracketMap && bracketMap.size > 0;
  const hasHighlight = !!bracketHighlight;

  // 三层都无标记时走快路径
  if (!mask && !hasBrackets && !hasHighlight) {
    const tokens0 = tokenizeLine(line, languageId);
    if (!tokens0.length) return esc(line);
    let html0 = '';
    let cur = 0;
    for (const tk of tokens0) {
      if (tk.start > cur) html0 += esc(line.substring(cur, tk.start));
      html0 += `<span class="tk-${tk.type}">${esc(line.substring(tk.start, tk.end))}</span>`;
      cur = tk.end;
    }
    if (cur < line.length) html0 += esc(line.substring(cur));
    return html0;
  }

  const tokens = tokenizeLine(line, languageId);

  const points = new Set([0, line.length]);
  for (const tk of tokens) {
    points.add(tk.start);
    points.add(tk.end);
  }
  if (mask) {
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] && (i === 0 || !mask[i - 1])) points.add(i);
      if (!mask[i] && i > 0 && mask[i - 1]) points.add(i);
    }
  }
  if (hasBrackets) {
    for (const col of bracketMap.keys()) {
      points.add(col - 1);
      points.add(col);
    }
  }

  const sorted = Array.from(points).filter((p) => p >= 0 && p <= line.length).sort((a, b) => a - b);

  let html = '';
  for (let i = 0; i < sorted.length - 1; i++) {
    const from = sorted[i];
    const to = sorted[i + 1];
    if (to <= from) continue;

    let tokenType = null;
    for (const tk of tokens) {
      if (from >= tk.start && from < tk.end) {
        tokenType = tk.type;
        break;
      }
    }

    let inner = esc(line.substring(from, to));

    // 括号深度着色：只在单字符段上生效（括号必然独占一段）
    if (hasBrackets && to - from === 1) {
      const info = bracketMap.get(from + 1);
      if (info) {
        const depthClass = Math.min(info.depth, 2);
        inner = `<span class="br br-${depthClass}">${inner}</span>`;
      }
    }

    if (tokenType) inner = `<span class="tk-${tokenType}">${inner}</span>`;
    if (mask && mask[from] === 1) inner = `<span class="hl-match">${inner}</span>`;

    // 配对高亮压最外层，用描边不用底色，避免与命中色冲突
    if (hasHighlight && to - from === 1 &&
        (from + 1 === bracketHighlight.matchCol || from + 1 === bracketHighlight.partnerCol)) {
      inner = `<span class="br-match">${inner}</span>`;
    }

    html += inner;
  }

  return html;
}
