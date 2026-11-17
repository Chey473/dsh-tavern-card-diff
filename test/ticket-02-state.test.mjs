// 票 02 状态链回归（D1 顺序 / D2 恢复重复）。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。失败以非零退出码结束。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-02-state-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const entryOf = (uid, content) => ({ uid, keys: ['k' + uid], content })
const lastEntry = timeline => timeline.entries[timeline.entries.length - 1]

async function shardLog(dir) {
  const shard = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())[0]
  assert.ok(shard, '需要先有历史分片')
  return path.join(dir, 'history', shard.name, 'log.jsonl')
}

/** 按客户端真实顺序续页：从 offset（= 已内联条数）开始翻，逐页读完。 */
async function readPages(host, card, seq, pointer, offset0, page = 500) {
  const rows = []
  let offset = offset0
  let total = null
  for (let guard = 0; guard < 1000; guard += 1) {
    const reply = await host.call('card-diff:changes', { card, seq, path: pointer, offset, maxChanges: page })
    total = reply.total
    rows.push(...reply.changes)
    if (reply.next === null) return { rows, total }
    assert.ok(reply.next > offset, 'next 必须前进')
    offset = reply.next
  }
  throw new Error('分页没有收敛')
}

// ------------------------------------------------ D1：内联与续页同一稳定顺序
//
// 缺陷：append 落盘时把结构补丁提到最前（stableOrder 的一半），changesOf / changePage 却按
// diffBodies 自然序重算。客户端 offset 是「已内联条数」，落在自然序上就错位一格：
// 自然序里的 /many/f3999 永远读不到，而结构补丁在续页末尾再出现一次。

await check('D1 内联与续页同一顺序：从内联条数接着读，不缺 f3999、不重复结构补丁', scenario(async dir => {
  const many = {}
  for (let index = 0; index < 120_001; index += 1) many['f' + index] = 'v' + index
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', many, character_book: { name: '书', entries: [entryOf(1, 'c1'), entryOf(2, 'c2')] } }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    for (const key of Object.keys(json.data.many)) json.data.many[key] = 'w' + key
    json.data.character_book.entries.splice(1, 0, entryOf(9, 'c9'))
  })
  await wait(3000)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  assert.equal(entry.changes.length, 4000, '内联条数仍然有界：' + entry.changes.length)
  const inlinePaths = entry.changes.map(change => change.path)
  assert.equal(inlinePaths[0], '/character_book/entries', '结构补丁占内联首位：' + inlinePaths[0])

  const { rows, total } = await readPages(host, CARD, entry.seq, '', entry.changes.length)
  assert.equal(total, 120_002, '子树真实总数：' + total)
  assert.equal(rows[0].path, '/many/f3999', '续页必须紧接内联最后一条（漏的正是 f3999）：' + rows[0].path)
  assert.equal(rows.filter(row => row.path === '/character_book/entries').length, 0, '结构补丁不得在续页重复出现')
  const all = [...inlinePaths, ...rows.map(row => row.path)]
  assert.equal(all.length, 120_002, '内联 + 续页条数必须等于真实总数：' + all.length)
  assert.equal(new Set(all).size, 120_002, '内联 + 续页必须无重：' + (all.length - new Set(all).size))

  const hit = rows.find(row => row.path === '/many/f3999')
  assert.ok(hit, 'f3999 不能被跳过')
  assert.equal(hit.from.value, 'v3999')
  assert.equal(hit.to.value, 'wf3999')

  // 路径前缀过滤必须从同一顺序里取子集：内联的 /many 子序列之后接着读，仍然无漏无重。
  const inlineMany = inlinePaths.filter(item => item === '/many' || item.startsWith('/many/')).length
  const prefixed = await readPages(host, CARD, entry.seq, '/many', inlineMany)
  assert.equal(prefixed.total, 120_001, '前缀过滤的真实条数：' + prefixed.total)
  assert.equal(prefixed.rows[0].path, '/many/f3999', '前缀过滤的续页起点同样紧跟内联：' + prefixed.rows[0].path)
  const manyPaths = [...inlinePaths.filter(item => item.startsWith('/many/')), ...prefixed.rows.map(row => row.path)]
  assert.equal(manyPaths.length, 120_001, '前缀过滤内联 + 续页条数：' + manyPaths.length)
  assert.equal(new Set(manyPaths).size, 120_001, '前缀过滤内联 + 续页无重')
  assert.equal(manyPaths.at(-1), '/many/f120000', '前缀过滤读到最后一条：' + manyPaths.at(-1))
  ctx.disposeAll()
}))

// ------------------------------------------------------ D2：恢复后不重复 recover
//
// 缺陷：recover 把内存里的 damaged 置 false，但 timeline/summary 报的是
// damaged = state.damaged || badLines > 0，重放时坏行又把 damaged 置真。
// 结果是每次启动都补一条 recover checkpoint，日志无限增长，且「历史坏行证据」与
// 「当前链需不需要重锚」被混成同一个布尔。

await check('D2 坏行只锚定一次：恢复后再次启动不重复 recover、日志不增长，后续前态正确', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(300)
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  const file = await shardLog(dir)
  await writeFile(file, (await readFile(file, 'utf8'))
    + '{"type":"entry","card":"' + CARD + '","seq":9,"at":"2026-11-15T10:00:00.000Z","rev', 'utf8')
  const lines = async () => (await readFile(file, 'utf8')).split('\n').filter(Boolean)
  const recoveries = async () => (await lines())
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(item => item && item.type === 'checkpoint' && item.origin === 'recover').length
  const beforeLines = (await lines()).length

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host)
  await wait(400)

  assert.equal(await recoveries(), 1, '首次启动补且只补一条 recover 检查点')
  assert.equal((await lines()).length, beforeLines + 1, '日志只增长这一行：' + beforeLines + ' → ' + (await lines()).length)
  const first = await host.call('card-diff:timeline', { card: CARD })
  assert.ok(first.badLines >= 1, '坏行作为历史累计证据保留可见：' + first.badLines)
  assert.ok(first.gaps.some(gap => gap.reason === 'damaged'), '缺口保留可见：' + JSON.stringify(first.gaps))
  assert.equal(first.damaged, true, '历史坏行证据保留：damaged 仍为真')
  assert.equal(first.needsAnchor, false, '重新锚定后当前链不再待重锚')
  ctx.disposeAll()

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host)
  await wait(400)

  assert.equal(await recoveries(), 1, '再次启动不得重复 recover：' + (await recoveries()))
  assert.equal((await lines()).length, beforeLines + 1, '再次启动日志不得增长：' + (await lines()).length)
  const second = await host.call('card-diff:timeline', { card: CARD })
  assert.ok(second.badLines >= 1, '第二次启动坏行证据仍在：' + second.badLines)
  assert.ok(second.gaps.some(gap => gap.reason === 'damaged'), '第二次启动缺口仍在')
  assert.equal(second.needsAnchor, false, '第二次启动也不待重锚')
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.cards.find(item => item.card === CARD)?.needsAnchor, false, '面板首屏同样不标待重锚')

  await host.setField(CARD, '/data/description', 'D3')
  await wait(400)
  const change = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
    .changes.find(item => item.path === '/description')
  assert.ok(change, '后续改动必须被记录')
  assert.equal(change.from.value, 'D2', '前态必须是重新锚定的真实状态：' + JSON.stringify(change.from))
  assert.equal(change.to.value, 'D3')
  ctx.disposeAll()
}))

console.log('\n票 02 状态链回归（D1 顺序 / D2 恢复重复）')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
