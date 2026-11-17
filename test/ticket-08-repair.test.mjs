// 票 08 修复：卡库读取失败时不得执行不可逆过期清理。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。失败以非零退出码结束。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.stack) || error).split('\n').slice(0, 7).join('\n       '))
  }
}

function createCtx(host) {
  const disposers = []
  return {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : undefined),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const result = fn()
      disposers.push(typeof result === 'function' ? result : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, ...config })
  return ctx
}

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-08r-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = () => wrap({ name: '卡', description: 'D0', first_mes: '开场', extensions: { tag: 'T0' } })
const flush = host => host.call('card-diff:timeline', { card: CARD, maxBytes: 2000 })

/** 分片文件路径：只在历史目录里找，不依赖「卡还在库」。 */
async function shardFileOf(dir) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  for (const folder of folders) {
    const file = path.join(dir, 'history', folder.name, 'log.jsonl')
    const lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim())
    if (lines.some(line => { try { return JSON.parse(line).card === CARD } catch { return false } })) return file
  }
  throw new Error('找不到分片：' + CARD)
}

const foldersNow = async dir => {
  try { return (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name) }
  catch { return [] }
}

// ---------------- 1（跨重启：卡已重现，但这一次 listCards 抛错 → 不许按「已删除」清理）

await check('跨重启：卡删过又重现，这一次卡库读取失败 → 零清理、分片与索引原样、失败可见', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  const day0 = await host.call('card-diff:overview')
  assert.ok(day0.cards.find(item => item.card === CARD)?.orphan, '第 0 天要标成孤立：' + JSON.stringify(day0.cards))
  ctx.disposeAll()

  const file = await shardFileOf(dir)
  const folder = path.basename(path.dirname(file))

  clock += 32 * 86400000
  host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const shardBefore = await readFile(file, 'utf8')
  const indexBefore = await readFile(host.indexPath(), 'utf8')
  // 卡库读不出来：此刻「卡不在库里」只是没读到，不是事实。
  host.tavern.listCards = async () => { throw new Error('卡库读取失败：注入') }
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  const broken = await host.call('card-diff:overview')

  assert.deepEqual(broken.lifecycle?.removed || [], [], '读取失败时不许删任何历史：' + JSON.stringify(broken.lifecycle))
  assert.equal(broken.lifecycle?.skipped, 'library-unknown', '清理要被共享入口自己拒绝并说明原因：' + JSON.stringify(broken.lifecycle))
  assert.ok((broken.lifecycle?.kept || []).includes(CARD), '过期孤立要被留在原地：' + JSON.stringify(broken.lifecycle))
  assert.match(String(broken.lastError || ''), /卡库/, '读取失败本身要可见：' + JSON.stringify(broken.lastError))
  assert.equal(await readFile(file, 'utf8'), shardBefore, '分片证据必须原样保留')
  assert.equal(await readFile(host.indexPath(), 'utf8'), indexBefore, '索引证据必须原样保留')
  assert.ok((await foldersNow(dir)).includes(folder), '分片目录不许被删：' + JSON.stringify(await foldersNow(dir)))
  const row = broken.cards.find(item => item.card === CARD)
  assert.ok(row?.orphan, '孤立标记与倒计时照旧显示：' + JSON.stringify(broken.cards))
  ctx.disposeAll()
}))

// ---------------- 2（恢复读取：卡确实重现 → 撤销孤立，旧历史仍可查）

await check('随后成功读库且卡已重现：撤销孤立、旧历史照旧可查，索引落地', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  await host.call('card-diff:overview')
  ctx.disposeAll()

  clock += 32 * 86400000
  host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.tavern.listCards = async () => { throw new Error('卡库读取失败：注入') }
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.call('card-diff:overview')
  ctx.disposeAll()

  // 同一份磁盘、卡库这次能读：孤立必须撤销，而不是等下次过期把历史删掉。
  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '第1版', first_mes: '开场', extensions: { tag: 'T0' } }))
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  const back = await host.call('card-diff:overview')
  const row = back.cards.find(item => item.card === CARD)
  assert.equal(row?.orphan, null, '卡重现必须撤销孤立：' + JSON.stringify(row))
  assert.ok(Number(row?.entries) >= 1, '历史条数照旧：' + JSON.stringify(row))
  const index = JSON.parse(await readFile(host.indexPath(), 'utf8'))
  assert.equal(index.cards?.[CARD]?.orphan ?? null, null, '撤销后的孤立标记要落进索引：' + JSON.stringify(index.cards?.[CARD]))
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  const seqs = timeline.entries.map(entry => entry.seq)
  assert.ok(seqs.includes(1), '旧历史仍可查：' + JSON.stringify(seqs))
  const span = await host.call('card-diff:compare', { card: CARD, from: 0, to: 1 })
  assert.ok(Array.isArray(span.changes) && span.changes.length >= 1, '旧的改动仍能对比出来：' + JSON.stringify(span).slice(0, 300))
  ctx.disposeAll()
}))

// ---------------- 3（守卫不许放宽容忍：确已删除且过期的，仍要惰性清理）

await check('确已删除且过期：卡库读成功、卡不在库 → 仍照常惰性清理', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  await host.call('card-diff:overview')
  ctx.disposeAll()

  clock += 31 * 86400000
  host = createFakeHost({ dir })
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  const gone = await host.call('card-diff:overview')
  assert.equal(gone.cards.some(item => item.card === CARD), false, '确已删除且过期就不再列：' + JSON.stringify(gone.cards))
  assert.deepEqual(gone.lifecycle.removed, [CARD], '该删的还是要删：' + JSON.stringify(gone.lifecycle))
  assert.deepEqual(await foldersNow(dir), [], '分片目录必须真的删掉')
  ctx.disposeAll()
}))

// ---------------- 4（形状：listCards 成功但不是数组 → 同样算读取失败，绝不批量标孤立）

const badShapes = [['null', () => null], ['undefined', () => undefined], ['对象', () => ({ cards: [] })], ['字符串', () => 'cards']]

await check('listCards 回 null/undefined/对象/字符串：按读取失败处理——零孤立、零清理、首屏不抛错、磁盘原样', scenario(async dir => {
  const clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  ctx.disposeAll()

  const file = await shardFileOf(dir)
  const shardBefore = await readFile(file, 'utf8')
  const indexBefore = await readFile(host.indexPath(), 'utf8')

  for (const [label, shape] of badShapes) {
    host = createFakeHost({ dir })
    host.addCard(CARD, baseCard())
    host.tavern.listCards = async () => shape()
    ctx = await startPlugin(host, { checkpointEvery: 999, now })
    // 首屏不许抛错：读到不是数组，就是没读到卡库。
    const panel = await host.call('card-diff:overview')
    assert.equal(panel.cards.some(item => item.orphan), false, label + '：形状不对不是「卡全被删了」，一条都不许标孤立：' + JSON.stringify(panel.cards))
    assert.equal(panel.lifecycle?.skipped, 'library-unknown', label + '：清理要被共享入口自己拒绝并说明原因：' + JSON.stringify(panel.lifecycle))
    assert.deepEqual(panel.lifecycle?.removed || [], [], label + '：一件都不许删：' + JSON.stringify(panel.lifecycle))
    assert.match(String(panel.lastError || ''), /卡库/, label + '：读取失败本身要可见：' + JSON.stringify(panel.lastError))
    assert.equal(await readFile(file, 'utf8'), shardBefore, label + '：分片不许改')
    assert.equal(await readFile(host.indexPath(), 'utf8'), indexBefore, label + '：索引不许改（标孤立会落盘）')
    assert.ok((await foldersNow(dir)).length >= 1, label + '：分片目录不许被删')
    ctx.disposeAll()
  }
}))

// ---------------- 5（形状恢复与真空数组：守卫不许放宽「确实不在库里」的判定）

await check('形状恢复真数组：卡在库 → 撤销孤立照旧；卡确实不在库（真空数组）→ 仍照常标孤立', scenario(async dir => {
  const clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  ctx.disposeAll()

  // 一次形状不对的面板刷新不许留下任何孤立痕迹。
  host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.tavern.listCards = async () => null
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.call('card-diff:overview')
  ctx.disposeAll()

  // 同一份磁盘、这次读到真的数组且卡在库：不是孤立，旧历史照旧可查。
  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '第1版', first_mes: '开场', extensions: { tag: 'T0' } }))
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  const back = await host.call('card-diff:overview')
  const alive = back.cards.find(item => item.card === CARD)
  assert.equal(alive?.orphan ?? null, null, '卡在库就必须不是孤立（形状失败不许留下孤立标记）：' + JSON.stringify(alive))
  assert.ok(Number(alive?.entries) >= 1, '历史条数照旧：' + JSON.stringify(alive))

  // 卡确实不在库、这次读到的是真的空数组：孤立照常标（守卫没有放宽这一条）。
  host.removeCard(CARD)
  const gone = await host.call('card-diff:overview')
  const orphan = gone.cards.find(item => item.card === CARD)
  assert.ok(orphan?.orphan, '真空数组仍要照常标孤立：' + JSON.stringify(gone.cards))
  assert.equal(gone.lifecycle?.skipped ?? null, null, '真数组不许报「卡库未知」：' + JSON.stringify(gone.lifecycle))
  ctx.disposeAll()
}))

console.log('\n票 08 修复：卡库读取失败与不可逆清理')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
