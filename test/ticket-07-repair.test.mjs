// 票 07 修复：效果未知的提交、丢弃归因与跨重启证据。
// 唯一宿主接缝与票 07 相同：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
// 故障注入只在外部改 appendFile 的行为：真正落盘之后再抛 EIO，等价于「字节写进去了、调用方看到失败」。
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import module from 'node:module'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'

// ---- 故障注入：先真落盘，再抛 EIO -------------------------------------------------
const fault = { match: '', left: 0 }
const arm = (match, left = 1) => { fault.match = match; fault.left = left }
const disarm = () => { fault.match = ''; fault.left = 0 }
// 第二个开关：核对用的 open('r') 也失败，等价于「写完之后连读都读不回来」。
// skip 是「先放过的读次数」：提交前的尾字节检查要照常通过，卡住的必须是失败之后那次核对。
const blind = { left: 0, skip: 0 }
const originalOpen = fsp.open
fsp.open = async function (file, flags, mode) {
  if (blind.left > 0 && String(flags) === 'r') {
    if (blind.skip > 0) blind.skip -= 1
    else {
      blind.left -= 1
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
    }
  }
  return originalOpen.call(fsp, file, flags, mode)
}
const originalAppend = fsp.appendFile
fsp.appendFile = async function (file, data, encoding) {
  const result = await originalAppend.call(fsp, file, data, encoding)
  if (fault.left > 0 && fault.match && String(data).includes(fault.match)) {
    fault.left -= 1
    throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' })
  }
  return result
}
module.syncBuiltinESMExports()
const { apply: pluginApply } = await import('../lib/index.mjs')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const results = []
let failures = 0

async function check(label, fn) {
  try {
    disarm()
    blind.left = 0
    blind.skip = 0
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.message) || error).split('\n').join('\n       '))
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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

// 注入的 appendFile 读的是同一个实现：失败前后都要能独立重启一次，所以时钟与等待都真实。
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-07r-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const A = '/cards/a.json'
const B = '/cards/b.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const historyPath = dir => path.join(dir, 'history')

/** 故障注入：历史目录变成普通文件，之后每次追加都必然失败（外部替身，不动被测代码）。 */
async function breakDisk(dir) {
  await rm(historyPath(dir), { recursive: true, force: true })
  await writeFile(historyPath(dir), 'not a directory', 'utf8')
}
async function repairDisk(dir) {
  await rm(historyPath(dir), { force: true })
}

/** 磁盘上真实存在的行（解析失败的残行单独数出来）。 */
async function shardRows(dir) {
  const rows = []
  let bad = 0
  let folders = []
  try { folders = (await readdir(historyPath(dir), { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name) } catch { return { rows, bad } }
  for (const name of folders) {
    const text = await readFile(path.join(historyPath(dir), name, 'log.jsonl'), 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { rows.push({ ...JSON.parse(line), shard: name }) } catch { bad += 1 }
    }
  }
  return { rows, bad }
}

const seqsOf = list => list.filter(row => row.type === 'entry').map(row => row.seq)
const perCard = list => Object.fromEntries((list || []).map(item => [item.card, item.count]))

// ---------------------------------------------- 1（效果未知：字节已落盘、调用抛错）

await check('追加字节已落盘但调用抛 EIO：核对后按已提交推进一次，不重复 seq、不谎报待写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)

  await host.setField(A, '/data/description', 'D2')
  await wait(200)
  assert.deepEqual(seqsOf((await shardRows(dir)).rows), [1], '先有一条正常记录')

  arm('"type":"entry"')                     // 这一次：字节真落盘，然后报 EIO
  await host.setField(A, '/data/description', 'D3')
  await wait(300)

  const disk = await shardRows(dir)
  assert.deepEqual(seqsOf(disk.rows), [1, 2], '磁盘上这次提交只有一条：' + JSON.stringify(seqsOf(disk.rows)))
  assert.equal(disk.bad, 0, '正常提交不得留下坏行：' + disk.bad)

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.health.pending.count, 0,
    '核对确认已整行落盘，就不许再把它排进待写（否则补写会重复一条）：' + JSON.stringify(overview.health.pending))
  assert.equal(overview.lastError, '', '核对确认已提交就不是失败，不许留错误：' + overview.lastError)
  const live = await host.call('card-diff:timeline', { card: A })
  assert.deepEqual(live.entries.map(entry => entry.seq), [1, 2],
    '活进程内存也要推进到那一版（只推进一次）：' + JSON.stringify(live.entries.map(entry => entry.seq)))
  assert.equal(live.entries[1].changes[0].to.value, 'D3', '提交进去的就是这次观察的内容')

  // 后续追加必须接着 #2 走，不能因为「内存没推进」再用一次 #2。
  await host.setField(A, '/data/description', 'D4')
  await wait(300)
  const after = await shardRows(dir)
  assert.deepEqual(seqsOf(after.rows), [1, 2, 3], '磁盘上每条序号只出现一次：' + JSON.stringify(seqsOf(after.rows)))

  // 重启：历史是提交依据，重复版本不许冒出来。
  const snapshot = host.snapshot(A)
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(A, snapshot)
  const ctx2 = await startPlugin(restarted)
  await wait(300)
  const timeline = await restarted.call('card-diff:timeline', { card: A })
  assert.deepEqual(timeline.entries.map(entry => entry.seq), [1, 2, 3],
    '重启后不得出现重复 seq：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  assert.equal(timeline.badLines, 0, '正常提交不得留下坏行：' + timeline.badLines)
  ctx2.disposeAll()
}))

// ------------------------------------- 2（重新锚定写后 reject：丢弃不重复、不归错卡）

await check('重新锚定写后抛 EIO：丢弃只累计一次、不归错卡，重启后每张卡各 5 条', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡A', description: 'A1' }))
  host.addCard(B, wrap({ name: '卡B', description: 'B1' }))
  let ctx = await startPlugin(host)

  await breakDisk(dir)
  for (let round = 0; round < 30; round += 1) {
    await host.setField(A, '/data/description', 'A' + (round + 2))
    await wait(70)
    await host.setField(B, '/data/description', 'B' + (round + 2))
    await wait(70)
  }
  const overflow = await host.call('card-diff:overview')
  assert.equal(overflow.health.discarded.total, 10, '先有 10 条淘汰：' + JSON.stringify(overflow.health.discarded))
  assert.deepEqual(perCard(overflow.health.discarded.cards), { [A]: 5, [B]: 5 })

  await repairDisk(dir)
  arm('"discard":')                        // 重新锚定那一行：真落盘，然后报 EIO
  await host.call('card-diff:timeline', { card: A })   // 只补 A
  await wait(400)

  const afterA = await host.call('card-diff:overview')
  assert.equal(afterA.health.discarded.total, 10,
    '丢弃总数不因这次补写而翻倍：' + JSON.stringify(afterA.health.discarded))
  assert.deepEqual(perCard(afterA.health.discarded.cards), { [A]: 5, [B]: 5 },
    '丢弃必须留在各自的卡上，不许全算给 A：' + JSON.stringify(afterA.health.discarded.cards))

  const shards = await shardRows(dir)
  const discardLines = shards.rows.filter(row => Number(row.discard) > 0)
  assert.equal(discardLines.length, 1,
    '带丢弃数的重新锚定行只许写一次：' + JSON.stringify(discardLines.map(row => row.type + ':' + row.seq + '(d' + row.discard + ')')))
  assert.equal(Number(discardLines[0].discard), 5, '这一行承载的就是 A 自己的 5 条：' + discardLines[0].discard)

  const timelineA = await host.call('card-diff:timeline', { card: A })
  assert.equal(timelineA.discarded, 5, 'A 自己查到 5 条：' + timelineA.discarded)
  assert.equal(timelineA.gaps.filter(gap => gap.reason === 'discard').length, 1,
    'A 只留一处丢弃缺口：' + JSON.stringify(timelineA.gaps))

  // 重启：B 从没补写过，它的丢弃数不能跟着内存一起蒸发。
  const snaps = { a: host.snapshot(A), b: host.snapshot(B) }
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(A, snaps.a)
  restarted.addCard(B, snaps.b)
  const ctx2 = await startPlugin(restarted)
  await wait(400)
  const rebooted = await restarted.call('card-diff:overview')
  assert.equal(rebooted.health.discarded.total, 10, '重启后丢弃证据仍在：' + JSON.stringify(rebooted.health.discarded))
  assert.deepEqual(perCard(rebooted.health.discarded.cards), { [A]: 5, [B]: 5 },
    '重启后每张卡的丢弃数各归各：' + JSON.stringify(rebooted.health.discarded.cards))
  const rebootA = await restarted.call('card-diff:timeline', { card: A })
  assert.equal(rebootA.discarded, 5, '重启后 A 仍是 5 条：' + rebootA.discarded)
  assert.equal(rebootA.gaps.filter(gap => gap.reason === 'discard').length, 1,
    '重启不许把同一处丢弃算两次：' + JSON.stringify(rebootA.gaps))
  const rebootB = await restarted.call('card-diff:timeline', { card: B })
  assert.equal(rebootB.discarded, 5, '重启后 B 的丢弃数不许归零：' + rebootB.discarded)
  assert.ok(rebootB.gaps.some(gap => gap.reason === 'discard'), 'B 的缺口也要可见：' + JSON.stringify(rebootB.gaps))
  ctx2.disposeAll()
}))

// -------------------------------------------- 3（干净路径：没被补写的卡也别丢证据）

await check('干净路径只补一张卡：另一张没补写的丢弃数重启后仍在，且不重复', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡A', description: 'A1' }))
  host.addCard(B, wrap({ name: '卡B', description: 'B1' }))
  let ctx = await startPlugin(host)

  await breakDisk(dir)
  for (let round = 0; round < 30; round += 1) {
    await host.setField(A, '/data/description', 'A' + (round + 2))
    await wait(70)
    await host.setField(B, '/data/description', 'B' + (round + 2))
    await wait(70)
  }
  await repairDisk(dir)
  await host.call('card-diff:timeline', { card: A })   // 只补 A，B 一次都没被读
  await wait(400)
  const live = await host.call('card-diff:overview')
  assert.deepEqual(perCard(live.health.discarded.cards), { [A]: 5, [B]: 5 },
    '补写 A 不影响 B 的记账：' + JSON.stringify(live.health.discarded.cards))

  const snaps = { a: host.snapshot(A), b: host.snapshot(B) }
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(A, snaps.a)
  restarted.addCard(B, snaps.b)
  ctx = await startPlugin(restarted)
  await wait(400)
  const rebooted = await restarted.call('card-diff:overview')
  assert.equal(rebooted.health.discarded.total, 10,
    '没被补写过的那张卡的丢弃数也是事实，不许重启归零：' + JSON.stringify(rebooted.health.discarded))
  const timelineB = await restarted.call('card-diff:timeline', { card: B })
  assert.equal(timelineB.discarded, 5, 'B 自己查到 5 条：' + timelineB.discarded)
  assert.ok(timelineB.gaps.some(gap => gap.reason === 'discard'), 'B 的缺口要可见：' + JSON.stringify(timelineB.gaps))
  // 再重启一次：证据不能因为「第一次重启没补写」就第二次丢掉。
  const again = restarted.snapshot(B)
  ctx.disposeAll()
  const third = createFakeHost({ dir })
  third.addCard(A, restarted.snapshot(A))
  third.addCard(B, again)
  const ctx3 = await startPlugin(third)
  await wait(300)
  assert.equal((await third.call('card-diff:timeline', { card: B })).discarded, 5,
    '第二次重启后 B 仍是 5 条：' + (await third.call('card-diff:timeline', { card: B })).discarded)
  ctx3.disposeAll()
}))

// ------------------------------------------- 4（索引也写不进：明说这次没保存，不谎称可靠）

await check('索引也写不进时：丢弃数标为未保存，不谎称已经可靠落盘', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡A', description: 'A1' }))
  host.addCard(B, wrap({ name: '卡B', description: 'B1' }))
  const ctx = await startPlugin(host)

  host.failIndexSave = true
  await breakDisk(dir)
  for (let round = 0; round < 30; round += 1) {
    await host.setField(A, '/data/description', 'A' + (round + 2))
    await wait(70)
    await host.setField(B, '/data/description', 'B' + (round + 2))
    await wait(70)
  }

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.health.discarded.total, 10, '丢弃事实照常报：' + JSON.stringify(overview.health.discarded))
  assert.equal(Number(overview.health.discarded.unsaved), 10,
    '索引写不进就必须标明这 10 条没保存，不许当成可靠：' + JSON.stringify(overview.health.discarded))
  assert.match(String(overview.lastError || ''), /索引写入失败/, '索引失败本身要可见：' + overview.lastError)
  ctx.disposeAll()

  // 面板必须把「没写进索引」说出来，而不是只报总数。
  const { createReact, textOfTree } = await import('./fake-react.mjs')
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket07r=unsaved') } finally { delete globalThis.window }
  const fake = createReact()
  const client = loaded[0].factory(() => fake.React).__test
  const ui = {
    apiVersion: 8,
    async callHost(name) {
      if (name === 'card-diff:overview') return overview
      if (name === 'card-diff:timeline') return { card: A, baseline: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0, retainedFrom: null, readableFrom: null, baselineSeq: null, baselineReadable: false, replayable: false, pending: 0, discarded: 5 }
      throw new Error('未预期的处理器：' + name)
    },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel07r')
  const text = textOfTree(tree)
  assert.match(text, /已丢弃 10 条/, '总数照常显示：' + text.slice(0, 500))
  assert.match(text, /没写进索引|未写进索引|没保存/, '索引失败要说明这次没保存：' + text.slice(0, 700))
  fake.unmount()
}))

// ------------------------------------------ 5（核对也失败：不盲写，明说无法确认）

await check('写了之后连读都读不回来：不盲写第二遍，如实报无法确认，重启核对磁盘后才继续', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)
  await host.setField(A, '/data/description', 'D2')
  await wait(200)

  arm('"type":"entry"')          // 字节真落盘
  blind.skip = 1                 // 放过提交前的尾字节检查
  blind.left = 1                 // 卡住失败之后那次核对读 → 效果确实无法确认
  await host.setField(A, '/data/description', 'D3')
  await wait(300)

  const overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /记录失败/, '无法确认要如实报出来：' + overview.lastError)
  assert.equal(overview.health.pending.count, 1, '这次观察挂成待写（不是历史）：' + JSON.stringify(overview.health.pending))
  assert.deepEqual(overview.health.unverified, [A], '要标出这张卡的提交效果没核对上：' + JSON.stringify(overview.health.unverified))

  const disk = await shardRows(dir)
  assert.deepEqual(seqsOf(disk.rows), [1, 2], '磁盘上只有那一次提交：' + JSON.stringify(seqsOf(disk.rows)))

  // 再触发一次补写：不许因为「磁盘可能能写」就盲写第二遍。
  await host.call('card-diff:timeline', { card: A })
  await wait(300)
  const stillUnknown = await shardRows(dir)
  assert.deepEqual(seqsOf(stillUnknown.rows), [1, 2],
    '无法确认期间不许再追加（否则就是重复版本）：' + JSON.stringify(seqsOf(stillUnknown.rows)))
  const held = await host.call('card-diff:overview')
  assert.equal(held.health.pending.count, 1, '还挂着，没被悄悄丢掉：' + JSON.stringify(held.health.pending))
  assert.match(String(held.lastError || ''), /无法核对|无法确认/, '错误里要说明为什么不写：' + held.lastError)

  // 重启：重放磁盘给出真相——这条其实已经在链上，不许再补写一条。
  const snapshot = host.snapshot(A)
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(A, snapshot)
  const ctx2 = await startPlugin(restarted)
  await wait(300)
  const timeline = await restarted.call('card-diff:timeline', { card: A })
  assert.deepEqual(timeline.entries.map(entry => entry.seq), [1, 2],
    '重启后不重复 seq：#2 本来就在链上：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  const rebooted = await restarted.call('card-diff:overview')
  assert.equal(rebooted.health.pending.count, 0, '重启核对完就该收尾：' + JSON.stringify(rebooted.health.pending))
  assert.deepEqual(rebooted.health.unverified, [], '重启后不再标记未核对：' + JSON.stringify(rebooted.health.unverified))
  const finalRows = await shardRows(dir)
  assert.deepEqual(seqsOf(finalRows.rows), [1, 2], '磁盘上仍只有两条：' + JSON.stringify(seqsOf(finalRows.rows)))
  assert.equal(finalRows.bad, 0, '不得留下坏行：' + finalRows.bad)
  ctx2.disposeAll()
}))

console.log('\n票 07 修复：未知提交 / 丢弃归因 / 跨重启证据')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
