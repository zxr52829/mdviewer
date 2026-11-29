/**
 * 性能基准总入口。
 *
 * 用法：npm run bench
 *
 * 三个独立脚本各自回答一个具体问题，不合并成一个：
 *   core-bench          核心路径基线（改任何 core / find 代码后对比）
 *   replace-profile     替换全部的瓶颈定位（已验证并修掉，留作回归）
 *   truncation-probe    阈值探测的代价（结论：不值得优化，留作证据）
 *
 * 保留"不值得优化"的测量同样是价值——它能挡住下一个想当然的改动。
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const scripts = ['core-bench.mjs', 'replace-profile.mjs', 'truncation-probe.mjs'];

for (const s of scripts) {
  console.log(`\n${'#'.repeat(52)}`);
  console.log(`# ${s}`);
  console.log('#'.repeat(52));
  const res = spawnSync(process.execPath, [join(here, s)], { stdio: 'inherit' });
  if (res.status !== 0) process.exitCode = res.status ?? 1;
}
