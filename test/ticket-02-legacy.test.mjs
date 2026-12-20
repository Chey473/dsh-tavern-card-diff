// 旧格式兼容：历史行里已有的 truncated 语义（无 degraded、无 itemsTotal）仍能读、不虚报。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { createStore } from '../lib/store.mjs'

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(r => setTimeout(r, ms))
async function seedBaseline(dir) {
  const seedHost = createFakeHost({ dir })
  const store = createStore({ dir, host: {
    readIndex: () => seedHost.tavern.readPluginData(),
    saveIndex: data => seedHost.tavern.savePluginData({ data }),
  } })
  await store.load()
  await store.setBaseline(CARD, { body: { name: '卡', description: 'D1' }, revision: 0 }, 'first-capture')
}
let failures = 0
const results = []
async function check(label, fn) {
  try { await fn(); results.push('  ok   ' + label) } catch (e) { failures += 1; results.push('  FAIL ' + label + '\n       ' + String(e?.message || e)) }
}
function start(host) {
  const disposed = []
  const ctx = {
    tavern: host.tavern, get: n => (n === 'tavern' ? host.tavern : undefined),
    logger: {}, effect(fn) { const r = fn(); disposed.push(typeof r === 'function' ? r : () => {}) },
    disposeAll() { for (const f of disposed.reverse()) f() },
  }
  return pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999 }).then(() => ctx)
}

const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-legacy-'))
try {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await start(host)
  ctx.disposeAll()
  await seedBaseline(dir)

  // 手写一条旧格式降级行：内联 4000 条 + truncated 6000，没有 degraded、没有 checkpoint。
  const shard = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(i => i.isDirectory())[0]
  const file = path.join(dir, 'history', shard.name, 'log.jsonl')
  const changes = []
  for (let i = 0; i < 4000; i += 1) changes.push({ path: '/big/f' + i, kind: 'changed', group: 'other', from: { present: true, value: 'v' + i }, to: { present: true, value: 'w' + i } })
  await writeFile(file, (await readFile(file, 'utf8')) + JSON.stringify({
    type: 'entry', card: CARD, seq: 1, at: '2026-11-15T10:00:00.000Z', revision: 1, notifications: 1,
    unstable: false, origin: 'observe', truncated: 6000, changes,
  }) + '\n', 'utf8')

  const again = createFakeHost({ dir })
  again.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx2 = await start(again)
  await check('旧格式降级行仍可读：总数 = 内联 + truncated，不虚报也不崩', async () => {
    const timeline = await again.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 })
    const entry = timeline.entries.at(-1)
    assert.equal(entry.changes.length, 4000)
    assert.equal(entry.changesTotal, 10_000, '总数必须等于内联 4000 + truncated 6000：' + entry.changesTotal)
    assert.equal(entry.truncated, 6000)
    assert.equal(timeline.badLines, 0)
  })

  await check('旧格式条目没有可重算的完整正文时，逐条入口明确报错而不是伪造空页', async () => {
    const page = await again.call('card-diff:timeline', { card: CARD })
    const seq = page.entries.at(-1).seq
    let refused = ''
    try { await again.call('card-diff:changes', { card: CARD, seq, path: '', offset: 4000 }) } catch (e) { refused = String(e?.message || e) }
    assert.match(refused, /没有路径|不|未/, '旧格式没有完整前态，不得编造未内联的改动：' + JSON.stringify(refused))
    ctx2.disposeAll()
  })
} finally { await rm(dir, { recursive: true, force: true }) }

console.log('\n旧格式兼容回归')
for (const line of results) console.log(line)
if (failures) { console.log('\n失败 ' + failures + ' 项'); process.exit(1) }
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)