// 撕裂尾行后再追加：新记录必须自成一整行，残行保持坏行且不影响后续链。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(r => setTimeout(r, ms))
let failures = 0
const results = []
async function check(label, fn) {
  try { await fn(); results.push('  ok   ' + label) } catch (e) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String(e?.message || e))
  }
}
function start(host) {
  const disposed = []
  const ctx = {
    tavern: host.tavern, get: n => (n === 'tavern' ? host.tavern : undefined),
    logger: { warn() {}, info() {}, error() {} },
    effect(fn) { const r = fn(); disposed.push(typeof r === 'function' ? r : () => {}) },
    disposeAll() { for (const f of disposed.reverse()) f() },
  }
  return pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999 }).then(() => ctx)
}
const dirTask = async (body) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-torn-'))
  try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

await check('撕裂残行之后的新增记录自成一行，坏行数不增长，历史继续可读', async () => dirTask(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  let ctx = await start(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(300)
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  const shard = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(i => i.isDirectory())[0]
  const file = path.join(dir, 'history', shard.name, 'log.jsonl')
  // 没有结尾换行的撕裂残行（写一半就断）。
  await writeFile(file, (await readFile(file, 'utf8')) + '{"type":"entry","card":"' + CARD + '","seq":7,"ch', 'utf8')

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await start(host)
  await wait(300)
  const first = await host.call('card-diff:timeline', { card: CARD })
  const badAfterRecover = first.badLines

  await host.setField(CARD, '/data/description', 'D3')
  await wait(400)
  const second = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(second.badLines, badAfterRecover, '新记录不得与残行拼成坏行：' + badAfterRecover + ' → ' + second.badLines)
  const tail = second.entries.at(-1)
  assert.deepEqual(tail.changes.map(i => i.path), ['/description'], '恢复后只应有这一次真实改动：' + tail.changes.map(i => i.path).join(','))
  assert.equal(tail.changes[0].from.value, 'D2')
  assert.equal(tail.changes[0].to.value, 'D3')
  const text = await readFile(file, 'utf8')
  assert.ok(text.endsWith('\n'), '每次提交都以换行收尾')
  assert.equal(text.split('\n').filter(Boolean).length >= 3, true)
  ctx.disposeAll()
}))

console.log('\n撕裂残行追加回归')
for (const line of results) console.log(line)
if (failures) { console.log('\n失败 ' + failures + ' 项'); process.exit(1) }
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
