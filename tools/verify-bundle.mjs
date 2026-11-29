/**
 * 构建产物完整性自检。
 *
 * 为什么需要这个：desktop/web 是 embed 的输入目录，`xcopy` 只负责搬运，
 * 不负责校验。曾经出现过这样的场景 —— src 里新增了 find-panel.js /
 * cursor-memory.js，但 desktop/web 停在旧的中间态，go build 依然成功
 * （embed 只要求目录存在），最终 exe 里根本没有查找面板，而 349 条测试
 * 全绿。测试跑的是 src/，exe 跑的是 desktop/web/，两者不是同一份代码。
 *
 * 校验三件事：
 *   1. 入口文件存在（index.html / styles.css）
 *   2. web/src 与 src 的文件集合完全一致（多一个少一个都是漂移）
 *   3. web/src 下每个相对 import 都能解析到真实文件
 *
 * 用法：node tools/verify-bundle.mjs [--root <目录>]
 * 退出码非 0 表示不可发布。
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, dirname, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = normalize(join(HERE, '..'));

/** 递归列出目录下所有文件（相对路径，POSIX 分隔） */
function walk(dir, base = dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, base, acc);
    else acc.push(relative(base, abs).split(sep).join('/'));
  }
  return acc;
}

/** 从 JS 源码里抽相对 import / export-from 的说明符 */
function relativeSpecifiers(code) {
  const out = [];
  // import ... from '...' / export ... from '...' / import('...')
  const re = /(?:^|[\s;}])(?:import|export)\s[^'"()]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(code))) {
    const spec = m[1] || m[2];
    if (spec && (spec.startsWith('./') || spec.startsWith('../'))) out.push(spec);
  }
  return out;
}

const problems = [];
const notes = [];

const args = process.argv.slice(2);
const rootArgIdx = args.indexOf('--root');
const WEB = rootArgIdx >= 0
  ? normalize(join(PROJECT, args[rootArgIdx + 1]))
  : normalize(join(PROJECT, 'desktop', 'web'));
const SRC = normalize(join(PROJECT, 'src'));

if (!existsSync(WEB)) {
  console.error(`✗ 构建目录不存在：${WEB}`);
  console.error('  先跑 desktop/build.bat，或确认 --root 参数。');
  process.exit(1);
}

// 1. 入口文件
for (const f of ['index.html', 'styles.css']) {
  if (!existsSync(join(WEB, f))) problems.push(`入口缺失：${f}`);
}

// 1b. shared/ 必须一起进 embed（registry.js 用 ../../shared/languages.js 引用它）。
//     漏掉时 go build 照样成功，运行时页面白屏 —— 这条曾真的漏过。
{
  const SHARED = normalize(join(PROJECT, 'shared'));
  if (!existsSync(SHARED)) {
    problems.push('项目根缺少 shared/ 目录（语言表单一事实源）');
  } else {
    for (const f of walk(SHARED)) {
      if (!existsSync(join(WEB, 'shared', f))) {
        problems.push(`web/shared 缺少：${f}（build.bat 需同步 shared/ 目录）`);
      }
    }
  }
}

// 2. 文件集合一致性
const srcFiles = walk(SRC).sort();
const webSrcRoot = join(WEB, 'src');
const webFiles = existsSync(webSrcRoot) ? walk(webSrcRoot).sort() : [];

const srcSet = new Set(srcFiles);
const webSet = new Set(webFiles);

for (const f of srcFiles) {
  if (!webSet.has(f)) problems.push(`web/src 缺少：${f}（src 里有，构建产物没有）`);
}
for (const f of webFiles) {
  if (!srcSet.has(f)) problems.push(`web/src 多出：${f}（src 里没有，是陈旧残留）`);
}

// 3. import 可解析性（针对构建产物，这才是 exe 真正执行的代码）
for (const f of webFiles) {
  if (!f.endsWith('.js') && !f.endsWith('.mjs')) continue;
  const abs = join(webSrcRoot, f);
  let code;
  try {
    code = readFileSync(abs, 'utf8');
  } catch {
    problems.push(`读取失败：web/src/${f}`);
    continue;
  }
  for (const spec of relativeSpecifiers(code)) {
    const target = normalize(join(dirname(abs), spec));
    if (!existsSync(target)) problems.push(`web/src/${f} 引用了不存在的模块：${spec}`);
  }
}

// 汇总
const total = webFiles.length;
if (problems.length) {
  console.error(`\n✗ 构建产物自检未通过（${problems.length} 项问题，已检查 ${total} 个文件）\n`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error('\n修复：删掉 desktop/web 后重新跑 desktop/build.bat');
  process.exit(1);
}

notes.push(`入口文件齐全`);
notes.push(`web/src 与 src 文件集合一致（${total} 个）`);
notes.push(`所有相对 import 均可解析`);
console.log(`✓ 构建产物自检通过：${total} 个文件`);
for (const n of notes) console.log(`  · ${n}`);
