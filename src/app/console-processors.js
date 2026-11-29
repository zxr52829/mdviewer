/**
 * 控制台的内容处理器：把当前文档变成可读的处理结果。
 *
 * 为什么是纯函数：这一层要能被 test/run-tests.js 直接测，不依赖 DOM。
 * 面板只负责展示，判定逻辑全在这里。
 *
 * 与既有模块的关系：
 *   - JSON 走 json-service（已有真解析器），不重复造
 *   - Markdown 转 HTML 复用 preview/markdown-renderer，保证「预览看到的」
 *     和「复制出去的 HTML」是同一份渲染结果 —— 两套实现必然漂移
 *   - 统计与提取链接是本文件独有的能力
 */

import * as jsonService from '../lang/json-service.js';
import { renderMarkdown } from '../preview/markdown-renderer.js';

/**
 * 处理器清单。每一项：
 *   id      稳定标识（测试与设置引用）
 *   label   按钮/标题显示名
 *   hint    一句话说明
 *   languages 适用 languageId（null 表示全部适用）
 *   run(ctx) 执行，返回 { text, label?, error? }
 *
 * ctx: { text, languageId, selection }
 */
export const PROCESSORS = [
  {
    id: 'json.format',
    label: 'JSON 格式化',
    hint: '解析并按 2 空格缩进重排',
    languages: ['json', 'jsonc', 'json5'],
    run(ctx) {
      const res = jsonService.format(ctx.text, { languageId: ctx.languageId });
      if (!res.ok) {
        return {
          text: `第 ${res.error.line} 行 ${res.error.column} 列：${res.error.message}`,
          label: 'JSON 格式化',
          error: true,
        };
      }
      return { text: res.text, label: 'JSON 格式化' };
    },
  },
  {
    id: 'json.validate',
    label: 'JSON 校验',
    hint: '报告语法错误位置或确认有效',
    languages: ['json', 'jsonc', 'json5', 'jsonl'],
    run(ctx) {
      const res = jsonService.validate(ctx.text, ctx.languageId);
      if (res.valid) {
        const out = jsonService.outline(ctx.text, ctx.languageId);
        return {
          text: `✓ 有效\n顶层节点：${out.length} 个\n字符数：${ctx.text.length}`,
          label: 'JSON 校验',
        };
      }
      const lines = res.errors.map(
        (e) => `第 ${e.line} 行 第 ${e.column} 列：${e.message}`,
      );
      return {
        text: `✗ 发现 ${res.errors.length} 处错误\n\n${lines.join('\n')}`,
        label: 'JSON 校验',
        error: true,
      };
    },
  },
  {
    id: 'md.html',
    label: 'Markdown → HTML',
    hint: '输出预览所用的同一份 HTML',
    languages: ['markdown'],
    run(ctx) {
      const { html } = renderMarkdown(ctx.text);
      return { text: html, label: 'Markdown → HTML' };
    },
  },
  {
    id: 'md.links',
    label: '提取链接',
    hint: '列出文档里的链接与锚文本',
    languages: ['markdown'],
    run(ctx) {
      const links = extractLinks(ctx.text);
      if (!links.length) {
        return { text: '', label: '提取链接' };
      }
      const rows = links.map((l, i) => `${String(i + 1).padStart(3)}. ${l.text || '(无锚文本)'}\n     ${l.url}`);
      return {
        text: `${links.length} 个链接：\n\n${rows.join('\n')}`,
        label: '提取链接',
      };
    },
  },
  {
    id: 'text.stats',
    label: '文本统计',
    hint: '行数/字符/词数/中文数',
    languages: null,
    run(ctx) {
      return { text: textStats(ctx.text, ctx.selection), label: '文本统计' };
    },
  },
  {
    id: 'text.selection',
    label: '选区内容',
    hint: '原样输出当前选区',
    languages: null,
    run(ctx) {
      if (!ctx.selection) {
        return { text: '（没有选区。先选中一段文本再点输出）', label: '选区内容' };
      }
      return { text: ctx.selection, label: '选区内容' };
    },
  },
];

/** 按 languageId 过滤出可用处理器 */
export function processorsFor(languageId) {
  return PROCESSORS.filter((p) => !p.languages || p.languages.includes(languageId));
}

/**
 * 默认处理器：语言有专属的就用专属的第一项，否则用文本统计。
 * 「点一下按钮就该有结果」，不该要求用户先选。
 */
export function defaultProcessor(languageId) {
  const list = processorsFor(languageId);
  const dedicated = list.find((p) => p.languages && p.languages.includes(languageId));
  return dedicated || list.find((p) => p.id === 'text.stats') || list[0];
}

/* ================= 具体实现 ================= */

/**
 * 提取 Markdown 链接。
 *
 * 与 markdown-renderer 的正则保持同一形态，但这里是**提取**不是渲染：
 * 渲染要处理占位符与转义，提取只需要原始文本，两者目的不同。
 * 同时收集裸 URL（`https://...` 不在 []() 里的）。
 */
export function extractLinks(source) {
  const out = [];
  const seen = new Set();

  // [text](url) 与 ![alt](url)
  const mdRe = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = mdRe.exec(source))) {
    const key = `${m[1]}|${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: m[1], url: m[2] });
  }

  // 裸 URL：排掉已被上面捕获的（用前缀判断即可，不追求完美去重）
  const bareRe = /\bhttps?:\/\/[^\s)>\]]+/g;
  while ((m = bareRe.exec(source))) {
    const url = m[0];
    if (out.some((l) => l.url.startsWith(url) || url.startsWith(l.url))) continue;
    if (seen.has(`|${url}`)) continue;
    seen.add(`|${url}`);
    out.push({ text: '', url });
  }

  return out;
}

/**
 * 文本统计。
 *
 * 中文按字计、西文按词计 —— 混排文档里只报一种数字会误导人
 * （一篇 3000 字中文的技术文，"词数"报 300 等于没意义）。
 *
 * @param {string} text
 * @param {string} [selection] 有选区时额外报选区维度
 */
export function textStats(text, selection = '') {
  const lines = text.length ? text.split(/\r\n|\r|\n/).length : 0;
  const chars = text.length;
  const charsNoSpace = text.replace(/\s/g, '').length;

  // CJK 统一表意文字（含扩展 A）+ 兼容表意 + 中文标点范围
  const cjkMatches = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f]/g);
  const cjk = cjkMatches ? cjkMatches.length : 0;

  // 西文词：连续字母数字，且不含 CJK
  const latinWords = text.match(/[A-Za-z0-9_'-]+/g);
  const words = latinWords ? latinWords.length : 0;

  const blankLines = text.split(/\r\n|\r|\n/).filter((l) => !l.trim()).length;
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim()).length;

  const rows = [
    `行数        ${lines}`,
    `  其中空行  ${blankLines}`,
    `段落        ${paragraphs}`,
    `字符        ${chars}`,
    `  不含空白  ${charsNoSpace}`,
    `中文        ${cjk} 字`,
    `西文单词    ${words}`,
    `字节(UTF-8) ${new TextEncoder().encode(text).length}`,
  ];

  if (selection) {
    rows.push('', `—— 选区 ——`, `字符        ${selection.length}`);
    const selCjk = selection.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g);
    const selWords = selection.match(/[A-Za-z0-9_'-]+/g);
    rows.push(`中文        ${selCjk ? selCjk.length : 0} 字`);
    rows.push(`西文单词    ${selWords ? selWords.length : 0}`);
  }

  return rows.join('\n');
}
