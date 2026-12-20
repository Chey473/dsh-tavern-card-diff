// 在干净的冻结提交上运行 node scripts/history-handoff.mjs，标准输出为同步清单。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { HISTORY_PROTOCOL_VERSION, planHistoryRestore } from '../lib/history-core.mjs'
import { applyChanges } from '../lib/pointer.mjs'
import { SCHEMA_VERSION } from '../lib/store.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
assert.equal(git('status', '--porcelain'), '', '请先提交或移开未冻结改动')
const commit = git('rev-parse', 'HEAD')
const files = ['LICENSE', ...['history-core', 'diff', 'entry-cards', 'pointer', 'text', 'working-compare',
  'store', 'history-migration', 'history-resources', 'history-runtime', 'history-session'].map(name => 'lib/' + name + '.mjs')]
const sha256 = Object.fromEntries(files.map(file => {
  const data = execFileSync('git', ['cat-file', 'blob', commit + ':' + file], { cwd: root })
  return [file, createHash('sha256').update(data).digest('hex')]
}))
const baseline = { name: '初稿' }
const changes = [{ path: '/name', from: { present: true, value: '初稿' }, to: { present: true, value: '定稿' } }]
const current = applyChanges(baseline, changes)
assert.deepEqual(current, { name: '定稿' })
const target = { kind: 'card', cardPath: 'cards/sample.json' }
const plan = planHistoryRestore({ target, historySnapshot: current, targetSnapshot: baseline, reviewedSnapshot: current, currentSnapshot: current })
assert.equal(plan.status, 'ready')
assert.equal(plan.operations[0].path, '/name')
assert.equal(plan.operations[0].value.value, '初稿')
console.log(JSON.stringify({
  source: 'dsh-tavern-card-diff', commit, protocolVersion: HISTORY_PROTOCOL_VERSION,
  schemaVersion: SCHEMA_VERSION, sha256,
  election: '同一进程按数据目录排队，协议高者优先，同版先到者优先。卸载时先结算再交接。',
  replay: { baseline, changes, current }, restore: { target, operations: plan.operations },
}, null, 2))
