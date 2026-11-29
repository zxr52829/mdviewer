/**
 * 语言注册表：把文件扩展名映射到 languageId。
 *
 * 对照 Trae 的机制：它靠每个扩展 package.json 里 contributes.languages
 * 声明的 extensions 数组 + vscode-languagedetection 做兜底。
 * 这里退化成一张静态表 —— 我们只服务于少量文本格式，不需要动态插件。
 *
 * **唯一事实源是 shared/languages.json。** 这里不再手写映射：
 *   - shared/languages.js 由 tools/gen-langtable.mjs 从该 JSON 生成（前端 import）
 *   - desktop/langtable_gen.go 由同一脚本生成（Go 侧 openTargets）
 *   - test/run-tests.js 校验 JSON / JS / Go 三者一致
 *
 * 为什么不让前端直接 import JSON：ES 模块的 JSON 导入需要 import assertion
 * （`with { type: 'json' }`），旧 WebView2 内核与部分静态服务器不认，
 * 生成 .js 模块是兼容性最稳的做法。
 *
 * 曾经的问题：白名单写在 desktop/main.go，语言映射写在这里，两处手写、
 * 靠一行注释维持同步。结果白名单里的扩展名未必真有词法器，文件
 * "能打开、能保存、永远无高亮无诊断"，用户只会觉得支持很差 ——
 * 没有任何地方报错。
 */

import LANGUAGE_TABLE from '../../shared/languages.js';

const TABLE = LANGUAGE_TABLE.languages;

/** 扩展名 → languageId（由 JSON 派生，不手写） */
const EXT_MAP = (() => {
  const map = Object.create(null);
  for (const [languageId, def] of Object.entries(TABLE)) {
    for (const ext of def.extensions || []) map[ext] = languageId;
  }
  return map;
})();

/** 这些语言默认挂 md 实时预览 */
export const PREVIEWABLE = new Set(
  Object.entries(TABLE).filter(([, d]) => d.previewable).map(([id]) => id),
);

/** 这些语言默认运行 JSON 结构校验 */
export const VALIDATABLE = new Set(
  Object.entries(TABLE).filter(([, d]) => d.validatable).map(([id]) => id),
);

/** 全部受支持的扩展名（供 Go 侧白名单派生与一致性测试使用） */
export const SUPPORTED_EXTENSIONS = Object.freeze(Object.keys(EXT_MAP));

export function languageFromPath(path) {
  if (!path) return 'plaintext';
  const clean = path.split('?')[0].split('#')[0];
  const base = clean.substring(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return 'plaintext';
  const ext = base.substring(dot + 1).toLowerCase();
  return EXT_MAP[ext] || 'plaintext';
}

export function basename(path) {
  const clean = path.split('?')[0].split('#')[0];
  return clean.substring(clean.lastIndexOf('/') + 1) || 'untitled';
}

/** 人类可读的语言名，用于状态栏 */
export const LANGUAGE_LABELS = Object.freeze(
  Object.fromEntries(Object.entries(TABLE).map(([id, d]) => [id, d.label])),
);
