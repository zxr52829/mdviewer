/**
 * 从 shared/languages.json 派生两侧需要的表格。
 *
 * 为什么需要生成器而不是让两边各自解析 JSON：
 *   - 前端：ES 模块的 JSON 导入需要 import assertion（`with { type: 'json' }`），
 *     旧 WebView2 内核与部分静态服务器不认。生成 .js 模块最稳。
 *   - Go 侧：embed 之外读文件会破坏"单 exe 双击即用"，必须编译进二进制。
 *     生成一个 .go 文件即可。
 *
 * 产物（两个都提交进版本库，方便没装 Node 的环境直接 go build）：
 *   shared/languages.js     ← 前端 import
 *   desktop/langtable_gen.go ← Go 侧 openTargets
 *
 * 三者一致性由 test/run-tests.js 的「语言表一致性」用例锁定。
 *
 * 用法：node tools/gen-langtable.mjs
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = normalize(join(HERE, '..'));

const table = JSON.parse(readFileSync(join(PROJECT, 'shared', 'languages.json'), 'utf8'));

// ---- 前端模块 ----
const js = `/**
 * 自动生成，勿手改。源文件：shared/languages.json
 * 重新生成：node tools/gen-langtable.mjs
 */
export default ${JSON.stringify(table, null, 2)};
`;
writeFileSync(join(PROJECT, 'shared', 'languages.js'), js, 'utf8');

// ---- Go 表格 ----
const exts = [];
for (const [id, def] of Object.entries(table.languages)) {
  for (const e of def.extensions || []) exts.push({ ext: e, lang: id });
}
exts.sort((a, b) => a.ext.localeCompare(b.ext));

const goLines = exts
  .map(({ ext, lang }) => `\t".${ext}": "${lang}", // ${lang}`)
  .join('\n');

const go = `package main

// 自动生成，勿手改。源文件：shared/languages.json
// 重新生成：node tools/gen-langtable.mjs
//
// openTargets 是「打开文件」接口与目录列表允许的扩展名白名单。
// 语言判定在前端（registry.js），这里只决定"这个文件能不能出现"。
//
// 为什么必须与前端同源：白名单收录了但前端没有词法器的扩展名，会表现为
// 「能打开、能保存、永远无高亮无诊断」，用户只会觉得支持很差，没有任何
// 地方报错。单一事实源 + 一致性测试是唯一能长期维持同步的做法。

// generatedOpenTargets 是扩展名（含前导点）到 languageId 的映射。
var generatedOpenTargets = map[string]string{
${goLines}
}
`;
writeFileSync(join(PROJECT, 'desktop', 'langtable_gen.go'), go, 'utf8');

console.log(`✓ 生成完成：${exts.length} 个扩展名`);
console.log(`  shared/languages.js`);
console.log(`  desktop/langtable_gen.go`);
