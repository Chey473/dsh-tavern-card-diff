// 无参数只校验本地副本。同步时显式指定工坊完整提交，始终从 Git 对象读取。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const lock = new URL('scripts/history-source.json', root)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const original = readFileSync(new URL('scripts/history-handoff.json', root))
assert.equal(digest(original), 'a7a0309eeed25382c2bfbc76b59ecc5f1211edf16b1f85195d458a0178058afe', '原始 M1a 清单已变动')
const pin = JSON.parse(original)
const coreFiles = Object.keys(pin.sha256)
const files = [...coreFiles, 'lib/observation-cache.mjs']
const source = 'dsh-tavern-charcard-workshop'
const sourcePath = 'src/host/history/'
const sourceNames = Object.fromEntries([
  ...coreFiles.map(file => [file, basename(file)]),
  ['lib/observation-cache.mjs', 'observation-cache.mjs'],
])
const sha = /^[0-9a-f]{40}$/
const [commit] = process.argv.slice(2)
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && sha.test(commit)), '同步需要工坊完整提交号')

if (commit) {
  const cwd = fileURLToPath(new URL('../' + source + '/', root))
  const git = (...args) => execFileSync('git', args, { cwd })
  const dir = sourcePath
  const entries = git('ls-tree', '--name-only', commit + ':' + dir.slice(0, -1)).toString().trim().split('\n')
  assert.deepEqual(entries.sort(), Object.values(sourceNames).sort(), '工坊核心清单变化，请先审查映射')
  const blobs = files.map(file => git('cat-file', 'blob', commit + ':' + dir + sourceNames[file]))
  const sha256 = Object.fromEntries(files.map((file, i) => [file, digest(blobs[i])]))
  assert.equal(sha256.LICENSE, pin.sha256.LICENSE, 'MIT 原件已变更')
  const dirty = execFileSync('git', ['status', '--porcelain', '--', ...files, 'scripts/history-source.json'], { cwd: root })
  assert.equal(dirty.length, 0, '请先保留本地核心或清单改动')
  files.forEach((file, i) => writeFileSync(new URL(file, root), blobs[i]))
  writeFileSync(lock, JSON.stringify({ source, sourcePath, commit, sha256 }, null, 2) + '\n')
}

const current = JSON.parse(readFileSync(lock))
assert.equal(current.source, source)
assert.equal(current.sourcePath, sourcePath)
assert.match(current.commit, sha)
assert.deepEqual(Object.keys(current.sha256).sort(), [...files].sort())
assert.equal(current.sha256.LICENSE, pin.sha256.LICENSE)
const pending = current.pendingSync
if (pending) {
  assert.equal(pending.baseCommit, current.commit, '待同步核心的基线提交不一致')
  assert.deepEqual(Object.keys(pending.sha256).sort(), pending.files.slice().sort(), '待同步核心清单不一致')
  assert.ok(pending.files.every(file => files.includes(file)), '待同步核心不得超出共享清单')
}
for (const file of files) {
  const expected = pending?.sha256[file] || current.sha256[file]
  assert.equal(digest(readFileSync(new URL(file, root))), expected, file)
}
if (pending) console.log('共享核心存在待同步变更：' + pending.files.join(', '))
const { HISTORY_PROTOCOL_VERSION, planHistoryRestore } = await import('../lib/history-core.mjs')
const { SCHEMA_VERSION } = await import('../lib/store.mjs')
const { applyChanges } = await import('../lib/pointer.mjs')
assert.equal(HISTORY_PROTOCOL_VERSION, pin.protocolVersion)
assert.equal(SCHEMA_VERSION, pin.schemaVersion)
const { baseline, changes, current: saved } = pin.replay
assert.deepEqual(applyChanges(baseline, changes), saved)
const plan = planHistoryRestore({ target: pin.restore.target, historySnapshot: saved,
  targetSnapshot: baseline, reviewedSnapshot: saved, currentSnapshot: saved })
assert.equal(plan.status, 'ready')
assert.deepEqual(plan.operations, pin.restore.operations)
console.log(source, current.commit, files.length, 'files OK')
