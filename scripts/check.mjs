// 快速确定性门禁：检查空白/尾空行、打包清单一致性、主题令牌约束与双端标签对齐。
// 用法：npm run check（也可作为 .git/hooks/pre-commit 钩子）
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RUNTIME_FILES } from './pack.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function runStep(title, cmd, args) {
  process.stdout.write(`[check] ${title} ... `)
  try {
    execFileSync(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    console.log('OK')
  } catch (err) {
    console.log('FAIL')
    if (err.stdout) process.stderr.write(err.stdout)
    if (err.stderr) process.stderr.write(err.stderr)
    process.exit(err.status || 1)
  }
}

// 1. 检查工作区未提交改动的空白与冲突标记
runStep('git diff --check', 'git', ['diff', '--check'])

// 2. 静态检查 lib/、scripts/、test/ 下代码文件无末尾多余空行
process.stdout.write('[check] 源码与测试尾空行检查 ... ')
const eofErrors = []
for (const dir of ['lib', 'scripts', 'test']) {
  for (const name of readdirSync(path.join(root, dir))) {
    if (!/\.(m?js|cjs|json)$/.test(name)) continue
    const rel = `${dir}/${name}`
    const content = readFileSync(path.join(root, dir, name), 'utf8')
    if (/\r?\n[ \t]*\r?\n$/.test(content)) eofErrors.push(rel)
  }
}
if (eofErrors.length) {
  console.log('FAIL')
  console.error('以下文件末尾存在多余空行：' + eofErrors.join(', '))
  process.exit(1)
}
console.log('OK')

// 3. 静态核对 scripts/pack.mjs RUNTIME_FILES 与 lib/ 实际模块 100% 对齐
process.stdout.write('[check] RUNTIME_FILES 与 lib/ 一致性 ... ')
const libFiles = readdirSync(path.join(root, 'lib'))
  .filter(name => /\.(m?js)$/.test(name))
  .map(name => `lib/${name}`)
  .sort()
const packedLibs = RUNTIME_FILES.filter(item => item.startsWith('lib/')).slice().sort()
if (JSON.stringify(libFiles) !== JSON.stringify(packedLibs)) {
  console.log('FAIL')
  console.error('lib/ 模块清单与 scripts/pack.mjs 的 RUNTIME_FILES 不一致：')
  console.error('  lib/ 实际:', libFiles)
  console.error('  RUNTIME_FILES:', packedLibs)
  process.exit(1)
}
console.log('OK')

// 4. 快速确定性回归子集（兼容守卫 + 打包清单 + 主题令牌 + 双端标签一致性）
runStep('共享历史来源、摘要与回放恢复', process.execPath, ['scripts/history-sync.mjs'])
runStep('兼容性守卫', process.execPath, ['test/compatibility.test.mjs'])
runStep('打包/主题/双端标签确定性回归', process.execPath, [
  '--test',
  'test/working-compare-ui-theme.test.mjs',
  'test/review-repair-11-13.test.mjs',
  'test/review-repair-14-16.test.mjs',
])

console.log('[check] 全部门禁检查通过')
